"""evaluate(snapshot, rule_pack, as_of) -> evaluation dict (pure)."""

from __future__ import annotations

from typing import Any

from ..canonical import DOMAIN_EVAL_INPUT, DOMAIN_EVAL_RESULT, CanonicalizationError, canonical_json, domain_hash
from .apr import round_pct
from .rules import check_apr, check_dti_sensitivity, check_finance_charge, check_hazard_insurance, reconcile_trid
from .types import RuleResult, Status

ENGINE_VERSION = "arbiter-1.0.5"
CORRECTABLE = {"TRID_ZERO", "TRID_TEN", "TRID_CURE", "FINANCE_CHARGE", "APR_REGULAR"}
EVIDENCE_RULES = {"HAZARD_INSURANCE"}


def _held(reason: str) -> dict[str, Any]:
    return {"engine_version": ENGINE_VERSION, "status": "HELD", "held_reason": reason, "findings": [], "amounts": {},
            "apr": None, "computed": None, "recommended_actions": [], "release_allowed": False}


def evaluate(snapshot: dict[str, Any], rule_pack: dict[str, Any] | None, as_of: str) -> dict[str, Any]:
    try:
        canonical_json(snapshot)
    except CanonicalizationError as exc:
        # Floats or non-JSON types never reach financial logic.
        result = _held("INPUT_NOT_CANONICAL")
        result["error"] = str(exc)
        return {"inputs_hash": None, "result": result, "result_hash": domain_hash(DOMAIN_EVAL_RESULT, result)}
    inputs_hash = domain_hash(DOMAIN_EVAL_INPUT, {
        "snapshot": snapshot,
        "rule_pack_id": rule_pack["rule_pack_id"] if rule_pack else None,
        "rule_pack_hash": rule_pack.get("body_hash") if rule_pack else None,
        "as_of": as_of,
        "engine_version": ENGINE_VERSION,
    })
    if rule_pack is None:
        # No pack = no compliance decision. Fail closed.
        result = _held("POLICY_PACK_UNAVAILABLE")
        return {"inputs_hash": inputs_hash, "result": result, "result_hash": domain_hash(DOMAIN_EVAL_RESULT, result)}

    params = rule_pack["params"]
    enabled = set(rule_pack["rules"])
    results: list[RuleResult] = []
    trid = reconcile_trid(snapshot, params)
    apr_result, terms = check_apr(snapshot, params)
    fc = check_finance_charge(snapshot, params, terms)
    candidates = trid + [apr_result, fc, check_hazard_insurance(snapshot), check_dti_sensitivity(snapshot, params)]
    for r in candidates:
        if r.rule_id in enabled:
            results.append(r)

    by_id = {r.rule_id: r for r in results}
    blocking = [r for r in results if r.blocking]
    status = "HELD" if blocking else "REVIEW_READY"

    amounts: dict[str, int] = {}
    if "TRID_CURE" in by_id and by_id["TRID_CURE"].status is not Status.UNKNOWN:
        amounts["trid_cure_minor"] = by_id["TRID_CURE"].intermediates["required_cure_minor"]
        amounts["trid_cure_shortfall_minor"] = by_id["TRID_CURE"].intermediates["shortfall_minor"]
    if "FINANCE_CHARGE" in by_id and by_id["FINANCE_CHARGE"].status is not Status.UNKNOWN:
        amounts["finance_charge_understatement_minor"] = by_id["FINANCE_CHARGE"].amount_minor

    apr_block = None
    if "APR_REGULAR" in by_id and by_id["APR_REGULAR"].status is not Status.UNKNOWN:
        a = by_id["APR_REGULAR"]
        apr_block = {
            "original_pct": a.inputs["disclosed_apr_pct"],
            "computed_pct": a.intermediates["computed_apr_pct"],
            "delta_pp": a.intermediates["delta_pp"],
            "delta_pp_unrounded": a.intermediates["delta_pp_unrounded"],
            "regular_check": a.status.value,
        }

    # Values an eligible correction must match exactly (policy uses these; the
    # arbiter never applies them).
    computed = None
    if terms is not None:
        computed = {
            "amount_financed_minor": terms["amount_financed_minor"],
            "finance_charge_minor": terms["finance_charge_minor"],
            "apr_pct": f"{round_pct(terms['apr'].apr_pct, 4)}",
            "required_cure_minor": amounts.get("trid_cure_minor"),
        }

    recommended: list[str] = []
    if any(r.rule_id in EVIDENCE_RULES or r.status is Status.UNKNOWN for r in blocking):
        recommended.append("REQUEST_EVIDENCE")
    if any(r.rule_id in CORRECTABLE and r.status is Status.FAIL for r in blocking):
        recommended.append("PROPOSE_CORRECTION")
    if not blocking:
        recommended.append("PROPOSE_READY_FOR_EXTERNAL_REVIEW")

    result = {
        "engine_version": ENGINE_VERSION,
        "status": status,
        "held_reason": "BLOCKING_FINDINGS" if blocking else None,
        "as_of": as_of,
        "findings": [r.to_dict() for r in results],
        "amounts": amounts,
        "apr": apr_block,
        "computed": computed,
        "recommended_actions": recommended,
        # The arbiter never authorizes release; release is outside this system.
        "release_allowed": False,
    }
    return {"inputs_hash": inputs_hash, "result": result, "result_hash": domain_hash(DOMAIN_EVAL_RESULT, result)}
