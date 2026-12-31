"""Evaluation: pin an immutable snapshot, run the pure arbiter, persist findings."""

from __future__ import annotations

from typing import Any

from sqlalchemy import Connection

from ..arbiter.engine import evaluate
from ..db import all_rows, clock, dumps, execute, insert, insert_many, loads, new_id, one
from ..errors import Conflict, NotFound
from ..policy import rule_pack as packs
from . import audit, events
from .loans import Ctx, DISCLOSURE_HOLD, get_version, lock_loan, require_closing, stale_pending_proposals, unresolved_disclosure


def run_evaluation(conn: Connection, ctx: Ctx, loan_id: str, expected_version: int, rule_pack_id: str | None = None) -> dict[str, Any]:
    loan = lock_loan(conn, ctx.db, ctx.tenant_id, loan_id)
    require_closing(loan)
    if loan["current_version"] != expected_version:
        raise Conflict("expected_version is stale", code="STALE_VERSION",
                       details={"expected_version": expected_version, "current_version": loan["current_version"]})
    if unresolved_disclosure(conn, ctx.tenant_id, loan_id):
        raise Conflict("the latest closing disclosure has not been accepted", code=DISCLOSURE_HOLD)
    ver = get_version(conn, ctx.tenant_id, loan_id, expected_version)
    pack = packs.select_pack(conn, loan["product_type"], loan["closing_date"], rule_pack_id)
    as_of = clock.now().date().isoformat()
    out = evaluate(ver["snapshot"], pack, as_of)
    inputs_hash = out["inputs_hash"] or f"non-canonical:{out['result_hash']}"
    existing = one(conn, "SELECT evaluation_id FROM evaluation WHERE tenant_id = :t AND loan_id = :l AND loan_version = :v AND inputs_hash = :h",
                   t=ctx.tenant_id, l=loan_id, v=expected_version, h=inputs_hash)
    if existing and existing["evaluation_id"] == loan["latest_evaluation_id"]:
        return get_evaluation(conn, ctx.tenant_id, existing["evaluation_id"])

    eval_id = existing["evaluation_id"] if existing else new_id("eval")
    now = clock.iso()
    result = out["result"]
    if not existing:
        insert(conn, "evaluation", {
            "tenant_id": ctx.tenant_id, "evaluation_id": eval_id, "loan_id": loan_id, "loan_version": expected_version,
            "rule_pack_id": pack["rule_pack_id"] if pack else None, "as_of": as_of,
            "inputs_hash": inputs_hash, "result_hash": out["result_hash"],
            "status": result["status"], "result_json": dumps(result), "created_by": ctx.principal.ref(), "created_at": now,
        })

    # Lifecycle of earlier findings for this loan: resolved if now passing, else superseded.
    new_status = {f["rule_id"]: f["status"] for f in result["findings"]}
    for old in all_rows(conn, """SELECT finding_id, rule_id FROM finding WHERE tenant_id = :t AND loan_id = :l
                                 AND evaluation_id != :e AND state IN ('OPEN', 'EVIDENCE_REQUESTED', 'DISPUTED')""",
                        t=ctx.tenant_id, l=loan_id, e=eval_id):
        state = "RESOLVED" if new_status.get(old["rule_id"]) in ("PASS", "NOT_APPLICABLE") else "SUPERSEDED"
        execute(conn, "UPDATE finding SET state = :s, updated_at = :n WHERE tenant_id = :t AND finding_id = :f",
                s=state, n=now, t=ctx.tenant_id, f=old["finding_id"])

    if existing:
        execute(conn, """UPDATE finding SET state = CASE WHEN status IN ('FAIL', 'UNKNOWN') THEN 'OPEN' ELSE 'CLOSED' END,
            updated_at = :n WHERE tenant_id = :t AND evaluation_id = :e""", n=now, t=ctx.tenant_id, e=eval_id)
    else:
        insert_many(conn, "finding", [{
            "tenant_id": ctx.tenant_id, "finding_id": new_id("fnd"), "evaluation_id": eval_id, "loan_id": loan_id,
            "rule_id": f["rule_id"], "rule_version": f["rule_version"], "status": f["status"], "severity": f["severity"],
            "blocking": 1 if f["blocking"] else 0, "amount_minor": f["amount_minor"], "evidence_refs_json": dumps(f["evidence_refs"]),
            "state": "OPEN" if f["status"] in ("FAIL", "UNKNOWN") else "CLOSED", "updated_at": now,
        } for f in result["findings"]])

    readiness = result["status"]  # HELD | REVIEW_READY
    reason = result.get("held_reason")
    # An approval of this version outlives a re-check that still passes (a new version already resets readiness).
    was_ready = loan["readiness"] == "READY_FOR_EXTERNAL_REVIEW"
    if was_ready and readiness == "REVIEW_READY":
        readiness = loan["readiness"]
    execute(conn, """UPDATE loan SET readiness = :r, readiness_reason = :rr, latest_evaluation_id = :e, updated_at = :n
                     WHERE tenant_id = :t AND loan_id = :l""", r=readiness, rr=reason, e=eval_id, n=now, t=ctx.tenant_id, l=loan_id)
    stale_pending_proposals(conn, ctx, loan_id, expected_version, "loan was re-evaluated")
    env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="evaluation.completed",
                       actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                       policy_pack_id=pack["rule_pack_id"] if pack else None,
                       input_hashes=[ver["snapshot_hash"], inputs_hash], result_hash=out["result_hash"],
                       details={"evaluation_id": eval_id, "loan_version": expected_version, "status": result["status"],
                                "reused": bool(existing), **({"withdrew_readiness": True} if was_ready and readiness == "HELD" else {}),
                                "failing_rules": [f["rule_id"] for f in result["findings"] if f["status"] in ("FAIL", "UNKNOWN")]})
    events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="evaluation.completed", loan_version=expected_version,
                actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, causation_id=env["event_id"],
                payload={"evaluation_id": eval_id, "status": result["status"]})
    blocking = [f["rule_id"] for f in result["findings"] if f["blocking"]]
    if blocking:
        events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="finding.created", loan_version=expected_version,
                    actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, causation_id=env["event_id"],
                    payload={"evaluation_id": eval_id, "blocking_rules": blocking})
    events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="readiness.changed", loan_version=expected_version,
                actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, causation_id=env["event_id"],
                payload={"readiness": readiness})
    return get_evaluation(conn, ctx.tenant_id, eval_id)


def get_evaluation(conn: Connection, tenant_id: str, evaluation_id: str) -> dict[str, Any]:
    row = one(conn, """SELECT e.*, t.operation_mode FROM evaluation e
                      JOIN tenant t ON t.tenant_id = e.tenant_id WHERE e.tenant_id = :t AND e.evaluation_id = :e""",
              t=tenant_id, e=evaluation_id)
    if row is None:
        raise NotFound("evaluation not found")
    result = loads(row["result_json"])
    finding_rows = {r["rule_id"]: r for r in all_rows(conn, "SELECT * FROM finding WHERE tenant_id = :t AND evaluation_id = :e",
                                                         t=tenant_id, e=evaluation_id)}
    findings = []
    for f in result["findings"]:
        fr = finding_rows.get(f["rule_id"])
        findings.append({**f, "finding_id": fr["finding_id"] if fr else None, "state": fr["state"] if fr else None})
    loan = one(conn, "SELECT current_version, latest_evaluation_id FROM loan WHERE tenant_id = :t AND loan_id = :l",
               t=tenant_id, l=row["loan_id"])
    is_current = (loan is not None and loan["current_version"] == row["loan_version"]
                  and loan["latest_evaluation_id"] == evaluation_id
                  and not unresolved_disclosure(conn, tenant_id, row["loan_id"]))
    return {
        "evaluation_id": row["evaluation_id"],
        "loan_id": row["loan_id"],
        "loan_version": row["loan_version"],
        "is_current": is_current,
        "as_of": row["as_of"],
        "rule_pack_id": row["rule_pack_id"],
        "status": result["status"],
        "held_reason": result.get("held_reason"),
        "currency": "USD",
        "amounts": result["amounts"],
        "apr": result["apr"],
        "computed": result["computed"],
        "findings": findings,
        "allowed_actions": result["recommended_actions"] if is_current else [],
        "release_allowed": False,
        "demo_mode": row["operation_mode"] == "demo",
        "inputs_hash": row["inputs_hash"],
        "result_hash": row["result_hash"],
        "calc_receipt_id": calc_receipt_id(row["result_hash"]),
        "regulatory_accuracy": regulatory_accuracy(findings),
        "engine_version": result["engine_version"],
        "created_at": row["created_at"],
    }


def calc_receipt_id(result_hash: str) -> str:
    """Stable reference to one deterministic calculation: the evaluation result hash, as a receipt id."""
    return f"calc_{result_hash[:24]}"


def regulatory_accuracy(findings: list[dict[str, Any]]) -> dict[str, Any]:
    """Regulation Z accuracy tests, kept apart because they have different consequences.

    APR: inaccurate beyond the regular-transaction tolerance (1/8 point) and not accepted as following from a
    finance charge treated as accurate (12 CFR 1026.22(a)(4)-(5)) → a corrected disclosure and a new
    three-business-day waiting period before consummation. Finance charge: treated as accurate unless
    understated by more than the threshold ($100) → correction/cure required, but on its own no new waiting
    period. Derived only from the deterministic findings; it adds no arithmetic."""
    by_rule = {f["rule_id"]: f for f in findings}
    out: dict[str, Any] = {"synthetic_demo": True, "note": "Architecture illustration only; not legal advice."}
    apr = by_rule.get("APR_REGULAR")
    if apr is not None:
        i = apr.get("intermediates") or {}
        evaluable = apr["status"] in ("PASS", "FAIL")
        out["apr"] = {
            "rule_id": "APR_REGULAR", "status": apr["status"],
            "disclosed_pct": (apr.get("inputs") or {}).get("disclosed_apr_pct"), "computed_pct": i.get("computed_apr_pct"),
            "delta_pp": i.get("delta_pp"), "tolerance_pp": i.get("tolerance_pp"),
            "within_tolerance": apr["status"] == "PASS" if evaluable else None,
            "new_waiting_period_required": apr["status"] == "FAIL" if evaluable else None,
            "consequence": ("Within tolerance: no new three-business-day waiting period." if apr["status"] == "PASS"
                            else "Outside tolerance: corrected disclosure and a new three-business-day waiting period."
                            if apr["status"] == "FAIL" else "Not evaluable."),
            "citations": ["12 CFR 1026.22(a)(2)", "12 CFR 1026.19(f)(2)(ii)(A)"],
        }
    fc = by_rule.get("FINANCE_CHARGE")
    if fc is not None:
        i, inp = fc.get("intermediates") or {}, fc.get("inputs") or {}
        evaluable = fc["status"] in ("PASS", "FAIL")
        out["finance_charge"] = {
            "rule_id": "FINANCE_CHARGE", "status": fc["status"],
            "understatement_minor": fc.get("amount_minor"), "tolerance_minor": inp.get("threshold_minor"),
            "within_tolerance": fc["status"] == "PASS" if evaluable else None,
            "correction_required": fc["status"] == "FAIL" if evaluable else None,
            "consequence": ("Understatement within tolerance: treated as accurate." if fc["status"] == "PASS"
                            else ("Understated beyond tolerance" if (fc.get("amount_minor") or 0) > (inp.get("threshold_minor") or 0)
                             else "The amount financed is wrong") + ": correct the disclosure; this alone does not restart the waiting period."
                            if fc["status"] == "FAIL" else "Not evaluable."),
            "citations": ["12 CFR 1026.18(d)(1)", "12 CFR 1026.38(o)(2)"],
            "computed_minor": i.get("computed_finance_charge_minor"), "disclosed_minor": inp.get("disclosed_finance_charge_minor"),
        }
    return out
