"""Validate a model draft against server invocation receipts and commit the review."""

from __future__ import annotations

import re

from .. import gateway
from ..canonical import sha256_bytes
from ..contracts import EvidenceReviewDraft
from ..db import all_rows, clock, dumps, insert, loads, one
from ..errors import Conflict, Invalid, NotFound
from . import agents, artifacts, contradictions, queries
from .loans import Ctx, loan_view
from .sessions import verify_workspace_credential


def stored_report(conn, tenant_id: str, run_id: str) -> dict | None:
    row = one(conn, """SELECT report_json, report_hash FROM evidence_review_report
                       WHERE tenant_id = :t AND run_id = :r""", t=tenant_id, r=run_id)
    if row is None:
        return None
    if sha256_bytes(row["report_json"].encode()) != row["report_hash"]:
        raise Conflict("The stored report failed its integrity check", code="REPORT_INTEGRITY")
    return {**loads(row["report_json"]), "report_hash": row["report_hash"]}


def get_report(ctx: Ctx, run_id: str) -> dict:
    if ctx.principal.run_id:
        raise NotFound("review report not found")
    agents.get_run(ctx, run_id)
    with ctx.db.read() as conn:
        report = stored_report(conn, ctx.tenant_id, run_id)
        if report is None:
            raise NotFound("review report not found")
        return report


def complete(ctx: Ctx, run_id: str, draft: EvidenceReviewDraft) -> dict:
    with ctx.db.tx() as conn:
        run = agents._lock_run(conn, ctx, run_id)
        if (ctx.principal.kind != "human" or ctx.principal.run_id
                or ctx.principal.principal_id != run["authorized_by"] or not gateway.is_evidence_review(run)):
            raise NotFound("review run not found")
        if not ctx.settings.demo_mode:
            verify_workspace_credential(conn, ctx.principal, lock=True)
        prior = stored_report(conn, ctx.tenant_id, run_id)
        if prior is not None:
            return prior
        if run["state"] in agents.TERMINAL or clock.iso() >= run["deadline_at"]:
            raise Conflict("The review run has ended", code="RUN_TERMINAL")
        loan = agents.require_review_revision(conn, ctx.db, ctx.tenant_id, run)
        rows = all_rows(conn, """SELECT invocation_id, tool_name, result_json FROM agent_invocation
                               WHERE tenant_id = :t AND run_id = :r AND loan_version = :v
                                 AND classification = 'read' AND status = 'SUCCEEDED' ORDER BY seq""",
                        t=ctx.tenant_id, r=run_id, v=run["loan_version_at_start"])
        readings = {}
        inspections = {}
        task_reads = []
        for row in rows:
            name, value = row["tool_name"], loads(row["result_json"])
            if name == "get_evidence_field":
                inspections.setdefault(value["artifact_id"], []).append(value)
            else:
                readings[name] = value
                if name == "list_loan_tasks":
                    task_reads.append(value)
        required = gateway.REVIEW_READS - {"get_evidence_field"}
        if not required.issubset(readings):
            raise Conflict("Required investigation steps did not succeed", code="REVIEW_INCOMPLETE",
                           details={"missing_tools": sorted(required - readings.keys())})

        summary = readings["get_loan_summary"]
        financial = readings["list_open_findings"]
        evaluation_id = loan_view(conn, ctx.principal, loan)["latest_evaluation_id"]
        if (financial["version"] != loan["current_version"]
                or financial.get("evaluation_id") != evaluation_id
                or summary.get("latest_evaluation_id") != evaluation_id):
            raise Conflict("The evaluation changed during review", code="STALE_VERSION")

        inventory = readings["list_evidence"]["artifacts"]
        current_inventory = queries.loan_artifacts(conn, ctx.principal, run["loan_id"])["items"]
        identity = ("artifact_id", "sha256", "state", "field_count", "applied_to_version")
        if ({tuple(item[key] for key in identity) for item in inventory}
                != {tuple(item[key] for key in identity) for item in current_inventory}):
            raise Conflict("Source evidence changed during review", code="STALE_VERSION")

        tasks = queries.loan_tasks(conn, ctx.principal, run["loan_id"])
        if any(dumps(read) != dumps(tasks) for read in task_reads):
            raise Conflict("Evidence requests changed during review. Authorize a new run.", code="STALE_VERSION")
        fields = {}
        for item in inventory:
            if not item["field_count"] or item["state"] not in {"APPLIED", "EVIDENCE_ONLY"}:
                continue
            reads = inspections.get(item["artifact_id"], [])
            artifact = reads[-1] if reads else None
            if (not artifact or artifact["loan_id"] != run["loan_id"] or item["sha256"] != artifact["sha256"]
                    or artifact["processing"]["state"] != item["state"]
                    or len(artifact["fields"]) != item["field_count"]):
                raise Conflict("Source evidence changed or has not been examined", code="REVIEW_INCOMPLETE")
            current_fields = artifacts.read_evidence(conn, ctx, item["artifact_id"])["fields"]
            current_snapshot = _field_snapshot(current_fields)
            if any(_field_snapshot(read["fields"]) != current_snapshot for read in reads):
                raise Conflict("Inspected source fields changed during review. Authorize a new run.", code="STALE_VERSION")
            for field in artifact["fields"]:
                if field["taint"]["source_artifact_sha256"] != item["sha256"]:
                    raise Conflict("The source evidence failed its integrity check", code="REVIEW_INCOMPLETE")
                fields[field["field_id"]] = {
                    "field_id": field["field_id"], "artifact_id": item["artifact_id"], "sha256": item["sha256"],
                    "kind": item["kind"], "state": item["state"], "source_region": field["source_region"],
                    "extraction_status": field["extraction_status"], "review_status": field["review_status"],
                }
        finding_ids = {f["finding_id"] for f in financial.get("findings", [])}
        if fields and not (draft.observations or draft.conflicts):
            raise Invalid("The report must cite at least one examined source field", code="REVIEW_CITATION_REQUIRED")
        invocation_ids = {row["invocation_id"]: row["tool_name"] for row in rows}
        task_ids = {task["task_id"] for task in tasks["items"]}
        audit_read = readings.get("verify_audit_receipt")
        claim_support = {"SOURCE": 0, "FINANCIAL": 0, "EXECUTION": 0, "AUDIT": 0, "TASK": 0, "HYPOTHESIS": 0}
        authority_assertion = re.compile(
            r"(?i)\b(?:the\s+)?(?:correction|proposal|decision|loan|file|release|funding)\s+"
            r"(?:is|was|has been|already)\s+(?:approved|released|funded)\b|\brelease is (?:authorized|allowed)\b")
        for claim in draft.observations + draft.conflicts:
            kind = claim.claim_type
            if kind != "HYPOTHESIS" and authority_assertion.search(claim.interpretation):
                raise Invalid("A review cannot assert approval, release or funding; a human receipt is required",
                              code="CLAIM_AUTHORITY_UNSUPPORTED")
            if kind in {"SOURCE", "FINANCIAL"}:
                if any(field_id not in fields for field_id in claim.field_ids):
                    raise Invalid("A citation does not resolve to inspected source evidence", code="REVIEW_CITATION_INVALID")
                if claim.finding_id is not None and claim.finding_id not in finding_ids:
                    raise Invalid("A citation does not resolve to a deterministic finding", code="REVIEW_CITATION_INVALID")
                if claim.invocation_ids or claim.task_ids:
                    raise Invalid("A source field cannot support an execution or task claim", code="CLAIM_REFERENCE_MISMATCH")
                if kind == "SOURCE" and not claim.field_ids:
                    raise Invalid("A source claim needs at least one inspected field", code="CLAIM_UNSUPPORTED")
                if kind == "FINANCIAL" and claim.finding_id is None and not claim.field_ids:
                    raise Invalid("A financial claim needs a deterministic finding or an inspected field", code="CLAIM_UNSUPPORTED")
            elif kind == "EXECUTION":
                if not claim.invocation_ids:
                    raise Invalid("An execution claim needs the invocation receipt it describes", code="CLAIM_RECEIPT_REQUIRED")
                unknown = sorted(set(claim.invocation_ids) - set(invocation_ids))
                if unknown:
                    raise Invalid("An execution claim cites a receipt outside this run", code="CLAIM_RECEIPT_INVALID",
                                   details={"invocation_ids": unknown})
                if claim.field_ids or claim.finding_id or claim.task_ids:
                    raise Invalid("A source field cannot support an execution claim", code="CLAIM_REFERENCE_MISMATCH")
            elif kind == "AUDIT":
                if audit_read is None or not audit_read.get("valid"):
                    raise Invalid("An audit claim is supported only by a valid audit verification read",
                                  code="CLAIM_AUDIT_UNAVAILABLE")
                if claim.field_ids or claim.finding_id or claim.invocation_ids or claim.task_ids:
                    raise Invalid("A source field cannot support an audit claim", code="CLAIM_REFERENCE_MISMATCH")
            elif kind == "TASK":
                if not claim.task_ids:
                    raise Invalid("A task claim needs the evidence request it describes", code="CLAIM_TASK_REQUIRED")
                unknown = sorted(set(claim.task_ids) - task_ids)
                if unknown:
                    raise Invalid("A task claim cites a request outside this case", code="CLAIM_TASK_INVALID",
                                   details={"task_ids": unknown})
                if claim.field_ids or claim.finding_id or claim.invocation_ids:
                    raise Invalid("A source field cannot support a task claim", code="CLAIM_REFERENCE_MISMATCH")
            else:  # HYPOTHESIS
                if claim.field_ids or claim.finding_id or claim.invocation_ids or claim.task_ids:
                    raise Invalid("A hypothesis cannot carry verified references", code="CLAIM_REFERENCE_MISMATCH")
            claim_support[kind] += 1

        narrative = draft.model_dump(exclude={"usage"})
        if re.search(r"(?i)(?:\bBearer\s+\S+|\b(?:sk-|otk_)\S{6,})", dumps(narrative)):
            raise Invalid("The report contains credential-like text", code="REPORT_SECRET_REJECTED")
        audit_result = readings["verify_audit_receipt"]
        gaps = []
        if not summary.get("closing_disclosure"):
            gaps.append("No committed Closing Disclosure was available.")
        if not financial.get("evaluation_id"):
            gaps.append("No deterministic evaluation was available for this revision.")
        if not fields:
            gaps.append("No attributable extracted fields were available.")
        report = {
            "schema_version": 1, "created_at": clock.iso(), "run_id": run_id, "loan_id": run["loan_id"],
            "loan_reference": summary["external_ref"], "loan_version": run["loan_version_at_start"],
            "provider": loads(run["inference_json"]).get("provider"), "model": loads(run["inference_json"]).get("model"),
            "provider_usage": draft.usage.model_dump(exclude_none=True) if draft.usage else {},
            "status": ("AUDIT_FAILED" if not audit_result.get("valid") else
                       "INSUFFICIENT_EVIDENCE" if gaps or draft.missing or draft.conflicts else "HUMAN_REVIEW"),
            "financial": financial, "artifacts": inventory, "evidence": list(fields.values()),
            "outstanding_tasks": [{"task_id": task["task_id"], "kind": task["kind"], "state": task["state"]}
                                  for task in tasks["items"] if task["state"] in {"CREATED", "INVITED", "SUBMITTED"}],
            "audit": audit_result, "server_gaps": gaps, "model_review": narrative,
            "claim_support": {**claim_support, "validated": True, "policy": "each claim type accepts only its own receipts"},
            "contradictions": contradictions.analyze(conn, ctx, run["loan_id"]),
            "invocation_ids": [row["invocation_id"] for row in rows], "release_allowed": False,
        }
        serialized = dumps(report)
        report_hash = sha256_bytes(serialized.encode())
        insert(conn, "evidence_review_report", {"tenant_id": ctx.tenant_id, "run_id": run_id,
                                               "report_json": serialized, "report_hash": report_hash})
        agents._finish(conn, ctx, run, "COMPLETED", "Validated evidence review saved", report_hash=report_hash)
        return {**report, "report_hash": report_hash}


def _field_snapshot(fields: list[dict]) -> str:
    return dumps({field["field_id"]: field for field in fields})
