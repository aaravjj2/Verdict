"""Public synthetic capabilities for the /agent/ closing desk.

The public page runs its agent in the visitor's browser on the visitor's own model key. Its
tools are ordinary GET requests to these routes. Reads go through the same domain services
the authorized workspace uses, but only for the synthetic demonstration tenant, only for
its seeded SYN- cases, and only for the six capabilities below. No write, approval, peer
contact or money movement is reachable here.

The bill routes import fees for review and check the visitor's figures. Submitted data stays in memory.
"""

from __future__ import annotations

import asyncio
import re
import subprocess
import threading
from collections import Counter
from datetime import date
from typing import Any, Callable

from fastapi import APIRouter, Header, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.requests import ClientDisconnect

from .. import gateway, showcase
from ..db import Database, Settings, all_rows
from ..demo_workspace import read_manifest
from ..errors import DomainError, Invalid
from ..policy.firewall import Principal
from ..services import audit, bill_check, bill_prefill, queries, sessions
from ..services.evaluations import get_evaluation
from ..services.loans import DEMO_DRAFT_RUN, Ctx, get_loan_row, page_rows

DEMO_TENANT = "tenant-demo"  # tools/serve_demo.py and the test suite
PUBLIC_READER_ID = "public-reader"
PUBLIC_CORRELATION = "public-read"
PUBLIC_HEADERS = {"Access-Control-Allow-Origin": "*", "Cache-Control": "no-store", "Vary": "Origin"}
_IMPORT_LOCK = threading.Lock()
# shortcut: per-process import slots, coordinate across processes if deployment needs a shared concurrency cap.
_IMPORT_CLIENTS: set[str] = set()
_IMPORT_MAX_CONCURRENT = 2
_UPLOAD_SECONDS = 10
UNITS = "Fields ending in _minor are whole US cents (USD); _pct are percent; _pp are percentage points."
READINESS_VALUES: dict[str, str] = {
    "COLLECTING": "The loan is still collecting documents and has not been checked yet.",
    "EVALUATING": "The loan's documents are being checked.",
    "HELD": "A blocking finding holds the loan until it is fixed or reviewed.",
    "REVIEW_READY": "Blocking findings are cleared and a person can review the loan.",
    "READY_FOR_EXTERNAL_REVIEW": "The loan is cleared for external review; nothing is released here.",
    "COMPARISON_ONLY": "This case compares two disclosures only and is never cleared for closing.",
}
PROPOSALS_SHOWN = 10  # newest first; a long-running demonstration renews its lapsed correction every hour
CASE_REF = re.compile(r"^SYN-[A-Z0-9]+-[0-9]{4,}$")
TOLERANCE_RULES = ("TRID_ZERO", "TRID_TEN", "TRID_CURE", "APR_REGULAR", "FINANCE_CHARGE")
_FLAGS = {"synthetic": True, "read_only": True, "release_allowed": False, "human_authorization_required": True}

Reader = Callable[[Database, Settings, dict[str, Any]], dict[str, Any]]


# Models read an empty list as "nothing is missing" and a null amount as "nothing is owed".
_NOT_CHECKED = ("This version of the case has not been checked yet, so what is owed is not known and more may be missing than "
                "is listed. Empty lists and null amounts do not mean that nothing is missing or owed.")


def is_public_path(path: str) -> bool:
    return path == "/v1/public" or path.startswith("/v1/public/")


def _json(body: dict[str, Any], status: int = 200) -> JSONResponse:
    return JSONResponse(body, status_code=status, headers=PUBLIC_HEADERS)


def _cases(conn, settings: Settings) -> list[dict[str, Any]]:
    """The seeded synthetic cases, or none when no demo data is configured.

    `serve.py --demo` lists them in the synthetic demo manifest; `serve_demo.py` and the tests use
    demo_mode, which records a different run for a case a person created. The hosted showcase prepares one
    shared set that nobody can enter. Visitors' own workspaces, ordinary tenants and cases created by a signed-in person are never public.
    """
    columns = "SELECT tenant_id, loan_id, external_ref, current_version, readiness, latest_evaluation_id FROM loan"
    if settings.showcase_mode or settings.synthetic_demo_manifest is not None:
        manifest = (showcase.public_manifest(conn, settings) if settings.showcase_mode
                    else read_manifest(settings.synthetic_demo_manifest)) or {}
        rows = page_rows(conn, f"{columns} WHERE tenant_id = :t AND loan_id IN :ids ORDER BY external_ref",
                         manifest.get("tenant_id"), [case["loan_id"] for case in manifest.get("cases", [])])
    elif settings.demo_mode:
        rows = all_rows(conn, f"{columns} WHERE tenant_id = :t AND run_id != :draft ORDER BY external_ref",
                        t=DEMO_TENANT, draft=DEMO_DRAFT_RUN)
    else:
        rows = []
    return [r for r in rows if CASE_REF.match(r["external_ref"] or "")]


def _ctx(db: Database, settings: Settings, loan: dict[str, Any]) -> Ctx:
    # A fixed unauthenticated reader scoped to this single synthetic loan. The role supplies the
    # read permissions the shared services check; no write handler is called from this module.
    principal = Principal(PUBLIC_READER_ID, loan["tenant_id"], "closer", "org-public-reader",
                          (loan["loan_id"],), "Public read-only reader", demo_mode=True)
    return Ctx(db, settings, principal, PUBLIC_CORRELATION)


def _case_status(db: Database, settings: Settings, loan: dict[str, Any]) -> dict[str, Any]:
    c = _ctx(db, settings, loan)
    s = gateway.get_loan_summary(c, gateway.LoanArgs(loan_id=loan["loan_id"]))
    return {
        "case_ref": s["external_ref"], "version": s["version"], "readiness": s["readiness"],
        "readiness_reason": s["readiness_reason"], "latest_evaluation_id": s["latest_evaluation_id"],
        "closing_date": s["closing_date"], "terms": s["terms"], "cure_credit_minor": s["cure_credit_minor"],
        "blocking_reasons": [{k: b.get(k) for k in ("code", "rule_id", "message")} for b in s["blocking_reasons"]],
        "pending_proposal_count": len(s["pending_proposals"]),
        **_FLAGS,
        "note": ("Synthetic case. Status and blockers come from Verdict's deterministic control plane. "
                 "release_allowed is always false: this surface is read-only and a human must authorize any closing."
                 + ("" if s["latest_evaluation_id"] else f" {_NOT_CHECKED}")),
    }


def _evidence_findings(db: Database, settings: Settings, loan: dict[str, Any]) -> dict[str, Any]:
    c = _ctx(db, settings, loan)
    x = gateway.list_open_findings(c, gateway.LoanArgs(loan_id=loan["loan_id"]))
    out = {
        "case_ref": loan["external_ref"], "version": x["version"], "readiness": x.get("readiness", loan["readiness"]),
        "evaluation_id": x.get("evaluation_id"), "evaluation_status": x.get("status"),
        "rule_pack_id": x.get("rule_pack_id"), "amounts": x.get("amounts"), "apr": x.get("apr"),
        "findings": x.get("findings") or [],
        **_FLAGS,
        "note": ("Findings are the deterministic arbiter's stored results for the latest evaluation, scoped to "
                 "this synthetic case. Evidence references are ids only; no document text is returned."),
    }
    if x.get("evaluation_id") is None:
        out.update(evaluation_status=None, rule_pack_id=None, amounts=None, apr=None,
                   note=_NOT_CHECKED)
    return out


def _outstanding_requirements(db: Database, settings: Settings, loan: dict[str, Any]) -> dict[str, Any]:
    c = _ctx(db, settings, loan)
    with db.read() as conn:
        row = get_loan_row(conn, c.tenant_id, loan["loan_id"])
        task_items = queries.loan_tasks(conn, c.principal, loan["loan_id"])["items"]
        tasks = []
        for t in task_items:
            try:
                fields = sorted(queries.task_requirements(t["kind"])["fields"].keys())
            except DomainError:
                fields = []
            tasks.append({
                "task_id": t["task_id"], "kind": t["kind"], "state": t["state"],
                "assignee_name": t.get("assignee_name"), "expires_at": t["expires_at"],
                "requested_fields": fields, "submission_count": len(t.get("submissions") or []),
                "finding_id": t.get("finding_id"), "simulated_counterparty": True,
            })
        requirement_findings = []
        if row.get("latest_evaluation_id"):
            ev = get_evaluation(conn, c.tenant_id, row["latest_evaluation_id"])
            for f in ev["findings"]:
                kind = next((k for k, r in gateway.EVIDENCE_RULE.items() if r and r == f["rule_id"]), None)
                if kind and f["status"] in ("FAIL", "UNKNOWN", "MISSING"):
                    requirement_findings.append({
                        "kind": kind, "rule_id": f["rule_id"], "finding_id": f["finding_id"],
                        "finding_status": f["status"], "blocking": f.get("blocking"), "summary": f.get("summary"),
                    })
    open_tasks = [t for t in tasks if t["state"] in ("CREATED", "INVITED") and t["submission_count"] == 0]
    outstanding = [
        {"source": "task", "kind": t["kind"], "state": t["state"], "task_id": t["task_id"],
         "assignee_name": t.get("assignee_name"), "expires_at": t["expires_at"], "requested_fields": t["requested_fields"]}
        for t in open_tasks
    ] + [{"source": "finding", **r} for r in requirement_findings]
    return {
        "case_ref": loan["external_ref"], "version": loan["current_version"], "readiness": row["readiness"],
        "tasks": tasks, "evidence_requirement_findings": requirement_findings, "outstanding": outstanding,
        **_FLAGS,
        "note": ("Outstanding requirements come from stored task records and deterministic findings. "
                 "Nothing was requested, sent or changed by this read."
                 + ("" if row.get("latest_evaluation_id") else f" {_NOT_CHECKED}")),
    }


def _tolerance_findings(db: Database, settings: Settings, loan: dict[str, Any]) -> dict[str, Any]:
    c = _ctx(db, settings, loan)
    with db.read() as conn:
        get_loan_row(conn, c.tenant_id, loan["loan_id"])
        if not loan.get("latest_evaluation_id"):
            return {
                "case_ref": loan["external_ref"], "version": loan["current_version"], "evaluation_id": None,
                "evaluation_status": None, "evaluation_is_current": None, "rule_pack_id": None,
                "amounts": None, "apr": None, "computed": None, "findings": [], "cure_credit_minor": None,
                **_FLAGS, "note": _NOT_CHECKED,
            }
        ev = get_evaluation(conn, c.tenant_id, loan["latest_evaluation_id"])
    findings = [{k: f.get(k) for k in ("finding_id", "rule_id", "status", "severity", "blocking", "amount_minor", "summary")}
                for f in ev["findings"] if f["rule_id"] in TOLERANCE_RULES]
    return {
        "case_ref": loan["external_ref"], "version": ev["loan_version"], "evaluation_id": ev["evaluation_id"],
        "evaluation_status": ev["status"], "evaluation_is_current": ev["is_current"], "rule_pack_id": ev["rule_pack_id"],
        "amounts": ev["amounts"], "apr": ev["apr"], "computed": ev["computed"], "findings": findings,
        **_FLAGS,
        "note": ("Every amount and rate is the deterministic engine's stored result. amounts.trid_cure_minor is the "
                 "tolerance cure credit (fees that may not rise plus the amount over the 10% limit); amounts.finance_charge_understatement_minor is the finance-charge "
                 "understatement. They are separate amounts and must not be added or offset. Only the cure is owed to the buyer; "
                 "the understatement is a disclosed figure to correct, not money owed. Nothing here changes a disclosure."),
    }


def _audit_summary(db: Database, settings: Settings, loan: dict[str, Any]) -> dict[str, Any]:
    c = _ctx(db, settings, loan)
    with db.read() as conn:
        get_loan_row(conn, c.tenant_id, loan["loan_id"])
        chain = audit.load_chain(conn, c.tenant_id, loan["loan_id"])
        result = audit.verify_loan_chain(conn, c.tenant_id, loan["loan_id"])
    counts = Counter(str(e.get("event_type", "UNKNOWN")) for e in chain)
    return {
        "case_ref": loan["external_ref"], "valid": bool(result.get("valid")), "checked": result.get("checked"),
        "head_hash": result.get("head_hash"), "reason": result.get("reason"),
        "event_count": len(chain), "event_types": dict(sorted(counts.items())),
        "first_event_hash": chain[0].get("event_hash") if chain else None,
        "last_event_hash": chain[-1].get("event_hash") if chain else None,
        **_FLAGS,
        "note": ("Permitted audit summary only: hash-chain verification result plus event types and counts. "
                 "No actor identities or payloads are included. A valid hash chain is tamper evidence only; "
                 "it is not WORM storage and not legal authorization."),
    }


def _review_status(db: Database, settings: Settings, loan: dict[str, Any]) -> dict[str, Any]:
    c = _ctx(db, settings, loan)
    with db.read() as conn:
        row = get_loan_row(conn, c.tenant_id, loan["loan_id"])
        page = queries.approvals(conn, c.principal)
    proposals_out = []
    for v in page["items"]:
        if v["loan_id"] != loan["loan_id"]:
            continue
        dec = v.get("decision")
        proposals_out.append({
            "proposal_id": v["proposal_id"], "action_type": v["action_type"], "status": v["status"],
            "status_reason": v.get("status_reason"), "expected_version": v["expected_version"],
            "loan_current_version": v.get("loan_current_version"), "is_fresh": v.get("is_fresh"),
            "required_approver_role": "approver", "expires_at": v.get("expires_at"),
            "decision": None if not dec else {"disposition": dec.get("disposition"), "recorded_at": dec.get("created_at"),
                                              "resulting_version": dec.get("resulting_version")},
        })
    pending = [p for p in proposals_out if p["status"] == "PENDING_REVIEW"]
    return {
        "case_ref": loan["external_ref"], "version": row["current_version"], "readiness": row["readiness"],
        "proposals": proposals_out[:PROPOSALS_SHOWN], "pending_approval_count": len(pending),
        "pending_approval_proposal_ids": [p["proposal_id"] for p in pending],
        "decided_count": sum(1 for p in proposals_out if p["status"] in ("APPROVED", "REJECTED")),
        **_FLAGS,
        "note": ("Only a separate human approver can decide a proposal. No agent may approve, reject, commit or "
                 "release funds. A pending proposal has not changed any committed value."),
    }


# (name, reader, model-facing description). Order is the catalog's presentation order.
CAPABILITIES: tuple[tuple[str, Reader, str], ...] = (
    ("get_case_status", _case_status,
     "Read a synthetic closing case's current readiness, version, closing date, loan terms, cure_credit_minor "
     "(the credit recorded so far, not what is owed — call explain_tolerance_findings for what is owed), "
     "blocking reasons and pending proposal count. Call this first."),
    ("list_evidence_findings", _evidence_findings,
     "List the deterministic rule findings and stored amounts for the case's latest evaluation, scoped to this one synthetic case. Evidence references are ids only."),
    ("list_outstanding_evidence_requirements", _outstanding_requirements,
     "List stored counterparty tasks and open evidence findings so the caller can see what evidence is still outstanding for the synthetic case. Sends nothing."),
    ("explain_tolerance_findings", _tolerance_findings,
     "Explain the deterministic TRID tolerance, APR and finance-charge findings for the case with stored amounts, rates and computed values. Does not change the disclosure."),
    ("get_audit_summary", _audit_summary,
     "Verify the case's audit hash chain and return the verification result, event types, counts and chain hashes. No actor identities or payload details."),
    ("get_review_authorization_status", _review_status,
     "Show proposals awaiting independent human approval or already decided, with freshness, readiness and decision disposition. No agent can approve or release."),
)
BY_NAME = {name: reader for name, reader, _ in CAPABILITIES}


def _input_schema(case_refs: list[str]) -> dict[str, Any]:
    return {
        "type": "object",
        "properties": {
            "case_ref": {
                "type": "string",
                "description": "Synthetic public case reference, for example SYN-DEMO-0001.",
                "enum": case_refs,
            },
        },
        "required": ["case_ref"],
        "additionalProperties": False,
    }


class BillLine(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field("", max_length=80, description="The fee's name as printed.")
    kind: str = Field(max_length=20, description="What kind of fee it is. A title, settlement or other company taken from "
        "the lender's written list is listed, not lender or no_shop, unless the lender owns or is tied to it: then it is affiliate. If the kind is unclear, ask; do not guess. "
        + " ".join(f"{key}: {title} ({detail})." for key, (_, _, title, detail) in bill_check.KINDS.items()),
        json_schema_extra={"enum": list(bill_check.KINDS),
                                           "x-labels": [title for _, _, title, _ in bill_check.KINDS.values()],
                                           "x-details": [detail for *_, detail in bill_check.KINDS.values()]})
    estimate: str = Field("", max_length=24, description="Loan Estimate dollars before credits. Use unrounded figures if known. Leave blank if omitted.")
    final: str = Field("", max_length=24, description="Borrower's share only, paid at or before closing. Use 0 for work done at no cost to the borrower. Leave blank for work never done.")
    lender_paid: str = Field("", max_length=24, description="Dollars the lender paid for this fee under Paid by Others, often marked (L). Exclude payments by sellers or other parties.")


class BillRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    transaction_type: str = Field("closed_end", max_length=20,
        description="Only closed-end consumer loans secured by real property or a co-op unit qualify. Exclude reverse mortgages.",
        json_schema_extra={"enum": list(bill_check.TRANSACTIONS), "x-labels": list(bill_check.TRANSACTIONS.values())})
    lines: list[BillLine] = Field(default_factory=list, max_length=bill_check.MAX_LINES,
        description="Fees from the two forms. May be left out when only the lender credits are checked.")
    lender_credit_estimate: str = Field("", max_length=24, description="Total Lender Credits from Loan Estimate Section J, including credits for specific fees.")
    lender_credit_final: str = Field("", max_length=24, description="Full Lender Credits line from Closing Disclosure Section J, including any cure; 0 if it shows none. Ask for it when the estimate has a credit. Do not add lender_paid here.")
    cure_in_credit: str = Field("", max_length=24, description="Only the part of Section J explicitly credited for costs above the legal limit, as a positive amount.")
    already_refunded: str = Field("", max_length=24, description="Other refunds for excess charges. Exclude anything already counted in Section J or individual fees.")
    closing_date: str = Field("", max_length=10, description="Consummation date (when the loan became legally binding) as YYYY-MM-DD. "
                              "Only a date the person gave; never guess; otherwise leave blank.",
                              json_schema_extra={"format": "date"})


BILL_CHECK = (
    "check_closing_bill",
    "Check a person's OWN US home-closing fees for a possible refund and get a letter to the lender. "
    "Confirm the loan is covered and ask about unclear fee kinds. Pass exact dollar figures, including all fees "
    "in the 10% group and any fees the lender paid for the borrower. A lender credit alone is enough. Nothing is stored.",
)


def _bill_schema() -> dict[str, Any]:
    """The request schema with the line model written in place: tool schemas are read without $defs."""
    schema = BillRequest.model_json_schema()
    schema["properties"]["lines"]["items"] = schema.pop("$defs")["BillLine"]
    return schema


_FORM_PROBLEMS = {
    "password": "One form needs a password to open. Save a copy without the password, or type the figures.",
    "scan": "One form is a scan or a photo, with no text to read. Ask your lender for the original PDF, or type the figures.",
}


def _read_bill(body: bytearray, split: int) -> JSONResponse:
    try:
        credits: dict[str, str | None] = {}
        lines, payers_known = bill_prefill.prefill(bytes(body[:split]), bytes(body[split:]), credits)
        return _json({"lines": lines, "payers_known": payers_known, **credits, "stored": False})
    except subprocess.TimeoutExpired:
        return _json({"code": "TIMEOUT", "message": "Reading the PDFs took too long. Enter the fees manually."}, 504)
    except bill_prefill.Problem as exc:
        return _json({"code": "INVALID", "message": _FORM_PROBLEMS[str(exc)]}, 422)
    except (ValueError, Invalid):
        return _json({"code": "INVALID", "message": "Use a readable Loan Estimate and Closing Disclosure for the same loan."}, 422)
    except OSError:
        return _json({"code": "UNAVAILABLE", "message": "PDF reading is unavailable. Enter the fees manually."}, 503)


def build_router(db: Database, settings: Settings) -> APIRouter:
    api = APIRouter(prefix="/v1/public", tags=["public-agent"])

    def admit(client: str, scope: str, limit: int) -> None:
        sessions.admit_client(db, client, scope=scope, limit=limit, message="too many requests")

    @api.get("/cases")
    def list_cases() -> JSONResponse:
        with db.read() as conn:
            cases = _cases(conn, settings)
        return _json({
            "synthetic": True, "read_only": True,
            "items": [{"case_ref": c["external_ref"], "version": c["current_version"], "readiness": c["readiness"],
                       "release_allowed": False} for c in cases],
        })

    @api.get("/capabilities")
    def list_capabilities() -> JSONResponse:
        with db.read() as conn:
            cases = _cases(conn, settings)
        refs = [c["external_ref"] for c in cases]
        check = {"name": BILL_CHECK[0], "description": BILL_CHECK[1], "method": "POST", "effect": "read",
                 "path": "/v1/public/bill-check", "input_schema": _bill_schema()}
        if not refs:
            return _json({"synthetic": True, "read_only": True, "units": UNITS,
                          "readiness_values": READINESS_VALUES, "items": [check],
                          "reason": "No synthetic public demonstration cases are loaded on this server."})
        schema = _input_schema(refs)
        return _json({
            "synthetic": True, "read_only": True, "units": UNITS, "readiness_values": READINESS_VALUES,
            "items": [{"name": name, "description": description, "method": "GET", "effect": "read",
                       "path": f"/v1/public/cases/{{case_ref}}/{name}", "input_schema": schema}
                      for name, _, description in CAPABILITIES] + [check],
        })

    @api.post("/bill-prefill", openapi_extra={"requestBody": {"required": True, "content": {
        "application/octet-stream": {"schema": {"type": "string", "format": "binary"}}}}})
    async def prefill_bill(request: Request, estimate_bytes: str = Header(
        alias="X-Estimate-Bytes", pattern=r"^[1-9][0-9]{0,9}$", description="Byte length of the first PDF."
    )) -> JSONResponse:
        """Read a Loan Estimate followed by a Closing Disclosure (up to 4 MB each) for review.

        An empty amount means the fee was absent on that form. A null amount needs review.
        """
        headers = request.headers
        if (headers.get("content-type", "").partition(";")[0].strip().lower() != "application/octet-stream"
                or headers.get("content-encoding", "identity").lower() != "identity"):
            return _json({"code": "MEDIA_TYPE", "message": "Send the two PDFs as application/octet-stream."}, 415)
        split = int(estimate_bytes)
        length = headers.get("content-length")
        if (len(headers.getlist("x-estimate-bytes")) != 1 or len(headers.getlist("content-length")) > 1
                or length is not None and not re.fullmatch("[0-9]{1,10}", length)):
            return _json({"code": "INVALID", "message": "Invalid PDF lengths."}, 422)
        limit = split + bill_prefill.MAX_BYTES
        too_large = {"code": "TOO_LARGE", "message": "Each PDF must be 4 MB or smaller."}
        if split > bill_prefill.MAX_BYTES or length and int(length) > limit:
            return _json(too_large, 413)
        client = request.client.host if request.client else "unknown"
        await asyncio.to_thread(admit, client, "public:bill-prefill", 10)
        with _IMPORT_LOCK:
            if client in _IMPORT_CLIENTS or len(_IMPORT_CLIENTS) >= _IMPORT_MAX_CONCURRENT:
                return _json({"code": "BUSY", "message": "The PDF reader is busy. Try again shortly."}, 429)
            _IMPORT_CLIENTS.add(client)

        def release_slot() -> None:
            with _IMPORT_LOCK:
                _IMPORT_CLIENTS.remove(client)

        worker = None
        try:
            body = bytearray()
            async with asyncio.timeout(_UPLOAD_SECONDS):
                async for chunk in request.stream():
                    if len(body) + len(chunk) > limit:
                        return _json(too_large, 413)
                    body.extend(chunk)
            if len(body) <= split or length and len(body) != int(length):
                return _json({"code": "INVALID", "message": "Send two complete PDFs."}, 422)
            worker = asyncio.get_running_loop().run_in_executor(None, _read_bill, body, split)
            # A disconnected client cannot free the slot while its subprocess is still running.
            worker.add_done_callback(lambda _: release_slot())
            return await asyncio.shield(worker)
        except (TimeoutError, ClientDisconnect):
            return _json({"code": "TIMEOUT", "message": "The upload did not finish. Try again."}, 408)
        finally:
            if worker is None:
                release_slot()

    @api.post("/bill-check")
    def check_own_bill(body: BillRequest, request: Request) -> JSONResponse:
        admit(request.client.host if request.client else "unknown", "public:bill-check", 30)
        try:
            closed = date.fromisoformat(body.closing_date) if body.closing_date else None
            if closed and closed.isoformat() != body.closing_date:
                raise ValueError
        except ValueError:
            return _json({"code": "INVALID", "message": "closing date must be a date such as 2026-12-18"}, 422)
        try:
            result = bill_check.check_bill(
                [line.model_dump() for line in body.lines], credit_estimate=body.lender_credit_estimate,
                credit_final=body.lender_credit_final, cure_in_credit=body.cure_in_credit,
                already_refunded=body.already_refunded, closing_date=closed, transaction_type=body.transaction_type)
        except DomainError as exc:
            return _json({"code": exc.code, "message": exc.message}, exc.status)
        return _json(result)

    @api.get("/cases/{case_ref}/{capability}")
    def read_capability(case_ref: str, capability: str, request: Request) -> JSONResponse:
        reader = BY_NAME.get(capability)
        if reader is None:
            return _json({"code": "UNKNOWN_CAPABILITY",
                          "message": f"Unknown public read capability {capability!r}."}, 404)
        admit(request.client.host if request.client else "unknown", "public:case-read", 120)
        with db.read() as conn:
            cases = _cases(conn, settings)
        loan = next((c for c in cases if c["external_ref"] == case_ref), None)
        if loan is None:
            return _json({"code": "PUBLIC_CASE_NOT_FOUND",
                          "message": f"No synthetic public case named {case_ref!r} is available.",
                          "capability": capability,
                          "case_refs": [c["external_ref"] for c in cases]}, 404)
        try:
            data = reader(db, settings, loan)
        except DomainError as exc:
            status = int(getattr(exc, "status", getattr(exc, "status_code", 400)))
            return _json({"code": getattr(exc, "code", "PUBLIC_READ_FAILED"), "message": str(exc),
                          "case_ref": case_ref, "capability": capability}, status)
        return _json({"case_ref": case_ref, "capability": capability, "source": "verdict-fastapi-public",
                      "synthetic": True, "read_only": True, "human_authorization_required": True, "data": data})

    return api
