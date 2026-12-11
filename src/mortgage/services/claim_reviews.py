"""Advisory claim-level support review stored beside an immutable evidence report.

An annotation records what a human reviewer concluded about one claim's support. It never changes
the report, its hash, the deterministic findings or any approval state.
"""

from __future__ import annotations

from typing import Any

from ..db import all_rows, clock, insert, new_id
from ..errors import Conflict, Invalid, NotFound
from ..policy.firewall import authorize
from . import agents, audit, events
from .evidence_review import stored_report
from .loans import Ctx, lock_loan
from .sessions import verify_workspace_credential

CLASSIFICATIONS = ("DIRECTLY_SUPPORTED", "PARTIALLY_SUPPORTED", "UNSUPPORTED", "CONTRADICTED", "UNABLE_TO_VERIFY")
GROUPS = ("observations", "conflicts")


def claim_type_of(claim: dict[str, Any]) -> str:
    """Historical reports predate claim_type; infer the same default the client renders."""
    if claim.get("claim_type"):
        return claim["claim_type"]
    return "FINANCIAL" if claim.get("finding_id") and not claim.get("field_ids") else "SOURCE"


def validate_origin(conn, tenant_id: str, loan_id: str, origin: dict[str, Any]) -> dict[str, Any]:
    """Resolve one report claim for an evidence request; the task stores only validated provenance."""
    report = stored_report(conn, tenant_id, origin["run_id"])
    if report is None or report["loan_id"] != loan_id:
        raise Invalid("The originating review is not available on this case", code="ORIGIN_INVALID")
    if origin["report_hash"] != report["report_hash"]:
        raise Invalid("The originating report has a different hash", code="ORIGIN_REPORT_CHANGED")
    claims = report["model_review"].get(origin["claim_group"]) or []
    if origin["claim_index"] >= len(claims):
        raise Invalid("The originating claim is not in that report", code="ORIGIN_INVALID")
    claim = claims[origin["claim_index"]]
    cited = set(claim.get("field_ids") or [])
    if not set(origin["field_ids"]).issubset(cited):
        raise Invalid("The origin cites a field outside that claim", code="ORIGIN_INVALID")
    return {"run_id": origin["run_id"], "report_hash": report["report_hash"],
            "claim_group": origin["claim_group"], "claim_type": claim_type_of(claim),
            "claim_index": origin["claim_index"], "field_ids": sorted(set(origin["field_ids"]))}


def _view(row: dict[str, Any]) -> dict[str, Any]:
    return {key: row[key] for key in ("claim_review_id", "run_id", "report_hash", "loan_id", "claim_group",
                                      "claim_index", "claim_type", "classification", "note",
                                      "reviewer_principal_id", "created_at")}


def list_reviews(ctx: Ctx, run_id: str) -> dict[str, Any]:
    agents.get_run(ctx, run_id)
    with ctx.db.read() as conn:
        report = stored_report(conn, ctx.tenant_id, run_id)
        if report is None:
            raise NotFound("review report not found")
        rows = [_view(row) for row in all_rows(conn, """
            SELECT * FROM claim_review WHERE tenant_id = :t AND run_id = :r
            ORDER BY created_at, claim_review_id""", t=ctx.tenant_id, r=run_id)]
    latest: dict[tuple[str, int], dict[str, Any]] = {}
    for row in rows:
        latest[(row["claim_group"], row["claim_index"])] = row
    counts = {name: 0 for name in CLASSIFICATIONS}
    for row in latest.values():
        counts[row["classification"]] += 1
    claims = (report["model_review"].get("observations") or []) + (report["model_review"].get("conflicts") or [])
    return {"run_id": run_id, "report_hash": report["report_hash"], "items": rows,
            "summary": {**counts, "reviewed": len(latest), "claims": len(claims)}}


def annotate(ctx: Ctx, run_id: str, body: dict[str, Any]) -> dict[str, Any]:
    authorize(ctx.principal, "review.annotate")
    run = agents.get_run(ctx, run_id)
    with ctx.db.tx() as conn:
        # The agent-run prefix is excluded from the write-fencing database, so re-verify here.
        if not ctx.settings.demo_mode:
            verify_workspace_credential(conn, ctx.principal, lock=True)
        report = stored_report(conn, ctx.tenant_id, run_id)
        if report is None:
            raise NotFound("review report not found")
        if body["report_hash"] != report["report_hash"]:
            raise Conflict("The report hash changed before this review was saved", code="REPORT_REVISION_CHANGED")
        claims = report["model_review"].get(body["claim_group"]) or []
        if body["claim_index"] >= len(claims):
            raise Invalid("That claim is not part of this report", code="CLAIM_NOT_FOUND")
        claim = claims[body["claim_index"]]
        claim_type = claim_type_of(claim)
        loan_id = report["loan_id"]
        loan = lock_loan(conn, ctx.db, ctx.tenant_id, loan_id)
        row = {"tenant_id": ctx.tenant_id, "claim_review_id": new_id("crev"), "run_id": run_id,
               "report_hash": report["report_hash"], "loan_id": loan_id, "claim_group": body["claim_group"],
               "claim_index": body["claim_index"], "claim_type": claim_type,
               "classification": body["classification"], "note": body["note"],
               "reviewer_principal_id": ctx.principal.principal_id, "created_at": clock.iso()}
        insert(conn, "claim_review", row)
        envelope = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id,
                                event_type="evidence.claim_reviewed", actor_ref=ctx.principal.ref(),
                                correlation_id=ctx.correlation_id,
                                details={"run_id": run_id, "report_hash": report["report_hash"],
                                         "claim_review_id": row["claim_review_id"],
                                         "claim_group": body["claim_group"], "claim_index": body["claim_index"],
                                         "claim_type": claim_type, "classification": body["classification"],
                                         "note_present": bool(body["note"])})
        events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="evidence.claim_reviewed",
                    loan_version=loan["current_version"], actor_ref=ctx.principal.ref(),
                    correlation_id=ctx.correlation_id, causation_id=envelope["event_id"],
                    payload={"run_id": run_id, "classification": body["classification"]})
        return {**_view(row), "audit_event_id": envelope["event_id"]}
