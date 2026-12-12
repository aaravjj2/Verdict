"""Hypothetical financial scenario analysis built on the pure arbiter.

A scenario is read-only: it deep-copies the committed loan snapshot, applies the
requested hypothetical changes, and re-runs the deterministic arbiter against the
same rule pack. Committed loan terms, findings, evaluations and release state are
never modified. The arbiter derives APR from cash flows (amount financed,
monthly payment, term), so a stated interest-rate change alone does not move
computed APR unless the payment changes; that is a documented assumption, not a
competing calculation.
"""

from __future__ import annotations

import copy
from typing import Any

from ..arbiter.engine import evaluate
from ..db import clock
from ..errors import Invalid, NotFound
from ..policy import rule_pack as packs
from ..policy.firewall import authorize_loan
from . import evaluations
from .loans import Ctx, get_loan_row, get_version, loan_view

SCENARIO_ENGINE_NOTE = (
    "Computed APR and finance charge are derived by the deterministic arbiter from "
    "cash flows (amount financed, monthly payment, term) and the disclosed values. "
    "Changing only the stated interest rate does not move computed APR unless the "
    "payment or amount financed also changes; lender credits are not part of the "
    "current arbiter cash-flow model and are recorded for reference only."
)


def _money_label(minor: int | None) -> str:
    if minor is None:
        return "—"
    return f"{minor / 100:,.2f}"


def _apply_change(snapshot: dict[str, Any], change: dict[str, Any]) -> list[str]:
    """Apply hypothetical changes to a deep-copied snapshot. Returns applied field names."""
    applied: list[str] = []
    loan = snapshot.setdefault("loan", {})
    disclosures = snapshot.setdefault("disclosures", {})
    cd = disclosures.setdefault("cd", {})
    cd_disclosed = cd.setdefault("disclosed", {})
    cd_fees = cd.setdefault("fees", [])

    if change.get("loan_amount_minor") is not None:
        loan["principal_minor"] = int(change["loan_amount_minor"])
        applied.append("loan.principal_minor")
    if change.get("note_rate_pct") is not None:
        loan["note_rate_pct"] = str(change["note_rate_pct"])
        applied.append("loan.note_rate_pct")
    if change.get("finance_charge_minor") is not None:
        cd_disclosed["finance_charge_minor"] = int(change["finance_charge_minor"])
        applied.append("cd.disclosed.finance_charge_minor")
    if change.get("origination_fee_minor") is not None:
        target = next((f for f in cd_fees if f.get("fee_key") == "origination_fee"), None)
        if target is None:
            raise Invalid("No origination_fee fee exists on the Closing Disclosure to restate.",
                          code="SCENARIO_FEE_NOT_FOUND")
        target["amount_minor"] = int(change["origination_fee_minor"])
        applied.append("cd.fees.origination_fee.amount_minor")
    if change.get("lender_credit_minor") is not None:
        cd_disclosed["lender_credit_minor"] = int(change["lender_credit_minor"])
        applied.append("cd.disclosed.lender_credit_minor")
    if change.get("cure_credit_minor") is not None:
        snapshot["cure_credit_minor"] = int(change["cure_credit_minor"])
        applied.append("cure_credit_minor")
    return applied


def _finding_map(findings: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    return {f.get("rule_id"): f for f in (findings or [])}


def compute_scenario(ctx: Ctx, loan_id: str, body: dict[str, Any]) -> dict[str, Any]:
    """Return a current-vs-proposed scenario comparison. Read-only; persists nothing."""
    authorize_loan(ctx.principal, "evaluation.read", loan_id)
    change = body.get("changes") or {}
    if not isinstance(change, dict) or not any(v is not None for v in change.values()):
        raise Invalid("Provide at least one hypothetical change.", code="SCENARIO_EMPTY")

    with ctx.db.read() as conn:
        loan = get_loan_row(conn, ctx.tenant_id, loan_id)
        view = loan_view(conn, ctx.principal, loan)
        evaluation_id = view.get("latest_evaluation_id")
        if not evaluation_id:
            raise NotFound("No evaluation exists for this loan. Run closing compliance first.",
                           code="SCENARIO_NO_EVALUATION")
        current = evaluations.get_evaluation(conn, ctx.tenant_id, evaluation_id)
        rule_pack_id = current.get("rule_pack_id")
        ver = get_version(conn, ctx.tenant_id, loan_id, current["loan_version"])
        snapshot = copy.deepcopy(ver["snapshot"])
        applied = _apply_change(snapshot, change)
        product_type = loan.get("product_type") or ver.get("product_type")
        closing_date = loan.get("closing_date") or ver.get("closing_date")
        pack = packs.select_pack(conn, product_type, closing_date, rule_pack_id)
        if pack is None:
            raise Invalid("No rule pack is available for this loan.", code="SCENARIO_NO_PACK")
        as_of = clock.now().date().isoformat()
        out = evaluate(snapshot, pack, as_of)

    proposed = out["result"]
    current_findings = _finding_map(current.get("findings") or [])
    proposed_findings = _finding_map(proposed.get("findings") or [])

    current_amounts = current.get("amounts") or {}
    proposed_amounts = proposed.get("amounts") or {}
    current_apr = current.get("apr") or {}
    proposed_apr = proposed.get("apr") or {}

    affected: list[str] = []
    unchanged: list[str] = []
    for rule_id in sorted(set(current_findings) | set(proposed_findings)):
        before = current_findings.get(rule_id, {}).get("status")
        after = proposed_findings.get(rule_id, {}).get("status")
        if before != after:
            affected.append(rule_id)
        else:
            unchanged.append(rule_id)

    line_items: list[dict[str, Any]] = []

    def line(label: str, current_v, proposed_v, change_v) -> None:
        line_items.append({
            "label": label,
            "current": current_v,
            "proposed": proposed_v,
            "change": change_v,
        })

    line("Required tolerance cure (cents)",
         current_amounts.get("trid_cure_minor"), proposed_amounts.get("trid_cure_minor"),
         _delta(current_amounts.get("trid_cure_minor"), proposed_amounts.get("trid_cure_minor")))
    line("Cure shortfall (cents)",
         current_amounts.get("trid_cure_shortfall_minor"), proposed_amounts.get("trid_cure_shortfall_minor"),
         _delta(current_amounts.get("trid_cure_shortfall_minor"), proposed_amounts.get("trid_cure_shortfall_minor")))
    line("Finance-charge understatement (cents)",
         current_amounts.get("finance_charge_understatement_minor"),
         proposed_amounts.get("finance_charge_understatement_minor"),
         _delta(current_amounts.get("finance_charge_understatement_minor"),
                proposed_amounts.get("finance_charge_understatement_minor")))
    line("Computed APR (%)",
         current_apr.get("computed_pct"), proposed_apr.get("computed_pct"),
         _delta_pp(current_apr.get("computed_pct"), proposed_apr.get("computed_pct")))
    line("APR vs disclosed (pp)",
         current_apr.get("delta_pp"), proposed_apr.get("delta_pp"),
         _delta_pp(current_apr.get("delta_pp"), proposed_apr.get("delta_pp")))

    return {
        "loan_id": loan_id,
        "loan_version": current["loan_version"],
        "engine_version": proposed.get("engine_version"),
        "status": proposed.get("status"),
        "release_allowed": False,
        "current_amounts": current_amounts,
        "proposed_amounts": proposed_amounts,
        "current_apr": current_apr or None,
        "proposed_apr": proposed_apr or None,
        "line_items": line_items,
        "affected_findings": affected,
        "unchanged_findings": unchanged,
        "applied_changes": applied,
        "assumptions": [SCENARIO_ENGINE_NOTE,
                        "This is a preview only. Committed terms, findings, evaluations and release state "
                        "are unchanged. A scenario is not a proposal and cannot be approved or funded."],
    }


def _delta(a: int | None, b: int | None) -> int | None:
    if a is None or b is None:
        return None
    return b - a


def _delta_pp(a: str | None, b: str | None) -> str | None:
    if a is None or b is None:
        return None
    try:
        return f"{(float(b) - float(a)):+.4f}"
    except (TypeError, ValueError):
        return None
