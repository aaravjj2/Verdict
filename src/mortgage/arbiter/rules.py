"""Individual deterministic rules. Each returns a RuleResult; none raises on bad
business input — invalid or missing data becomes UNKNOWN (blocking)."""

from __future__ import annotations

import re
from datetime import date
from decimal import ROUND_CEILING, ROUND_HALF_UP, Decimal, localcontext
from typing import Any

from .apr import AprInputError, level_payment, round_pct, solve_regular_apr
from .types import Fee, InputError, RuleResult, Severity, Status, one_of, require_decimal, require_minor, require_rate, section, unknown

V = "1.0.0"
V_TERMS = "1.0.1"  # 1.0.1: a monthly payment that does not repay the loan at its note rate no longer passes
V_APR = "1.0.2"  # 1.0.2: an APR that follows from a finance charge treated as accurate is accepted under 12 CFR 1026.22(a)(4)-(5)
V_INSURANCE = "1.0.1"  # 1.0.1: a start or closing date that is not a calendar date no longer passes
TRID_V = "1.0.3"  # 1.0.3: any part of a cent over the ten-percent cap is an excess; 1.0.2: an estimate someone else was to pay, or for a relabelled fee, no longer raises the borrower's ten-percent cap


def _parse_fees(disclosure: dict[str, Any] | None, label: str) -> list[Fee]:
    if not isinstance(disclosure, dict):
        raise InputError(f"{label} disclosure not present")
    fees = disclosure.get("fees")
    if not isinstance(fees, list):
        raise InputError(f"{label}.fees must be a list")
    parsed = [Fee.from_dict(f) for f in fees]
    keys = [f.fee_key for f in parsed]
    if len(keys) != len(set(keys)):
        raise InputError(f"{label}.fees contains duplicate fee_key")
    return parsed


_TOLERANCE_STRICTNESS = {"ZERO": 0, "TEN_PERCENT": 1, "UNLIMITED": 2}


def _merge_classification(baseline: list[Fee], actual: list[Fee]) -> tuple[dict[str, str], dict[str, str], list[dict]]:
    """The strictest tolerance category and payer declared for a fee key across both disclosures.

    The Loan Estimate is the authoritative baseline. The Closing Disclosure is untrusted intake, so a
    restated fee may never move itself into a weaker bucket or off the borrower: ZERO outranks
    TEN_PERCENT, which outranks UNLIMITED, and a BORROWER payer is sticky.
    """
    categories: dict[str, str] = {}
    payers: dict[str, str] = {}
    conflicts: list[dict] = []
    for f in [*baseline, *actual]:
        current = categories.get(f.fee_key)
        if current is None or _TOLERANCE_STRICTNESS[f.tolerance_category] < _TOLERANCE_STRICTNESS[current]:
            if current is not None and current != f.tolerance_category:
                conflicts.append({"fee_key": f.fee_key, "tolerance_category": sorted({current, f.tolerance_category})})
            categories[f.fee_key] = f.tolerance_category
        elif f.tolerance_category != current:
            conflicts.append({"fee_key": f.fee_key, "tolerance_category": sorted({current, f.tolerance_category})})
        previous = payers.get(f.fee_key)
        if previous is None or f.payer == "BORROWER":
            if previous is not None and previous != f.payer:
                conflicts.append({"fee_key": f.fee_key, "payer": sorted({previous, f.payer})})
            payers[f.fee_key] = f.payer
        elif f.payer != previous:
            conflicts.append({"fee_key": f.fee_key, "payer": sorted({previous, f.payer})})
    return categories, payers, conflicts


# --------------------------------------------------------------------------- TRID


def reconcile_trid(snapshot: dict[str, Any], params: dict[str, Any]) -> list[RuleResult]:
    """Returns [TRID_ZERO, TRID_TEN, TRID_CURE]."""
    disclosures = section(snapshot, "disclosures")
    try:
        baseline = _parse_fees(disclosures.get("le"), "le")
        actual = _parse_fees(disclosures.get("cd"), "cd")
    except InputError as exc:
        return [unknown(r, TRID_V, f"cannot reconcile: {exc}") for r in ("TRID_ZERO", "TRID_TEN", "TRID_CURE")]

    incomplete = [(f"le.{f.fee_key}", f.missing_classification()) for f in baseline if f.missing_classification()]
    incomplete += [(f"cd.{f.fee_key}", f.missing_classification()) for f in actual if f.missing_classification()]
    if incomplete:
        reason = "unclassified fees: " + "; ".join(f"{k} missing {','.join(m)}" for k, m in incomplete)
        refs = [k for k, _ in incomplete]
        return [unknown(r, TRID_V, reason, refs=refs) for r in ("TRID_ZERO", "TRID_TEN", "TRID_CURE")]

    base_by_key = {f.fee_key: f for f in baseline}
    # The strictest classification declared for a fee key drives both tolerance buckets.
    category, payer, conflicts = _merge_classification(baseline, actual)

    # Zero tolerance: per qualifying line, max(actual - baseline, 0). A fee absent
    # from the baseline has a baseline of 0. Decreases elsewhere are never netted.
    zero_lines = []
    zero_total = 0
    for f in actual:
        if category[f.fee_key] != "ZERO" or payer[f.fee_key] != "BORROWER":
            continue
        b = base_by_key.get(f.fee_key)
        # Use the LE's own payer for the borrower baseline while keeping the merged payer on the CD side.
        b_amt = b.amount_minor if (b and b.payer == "BORROWER") else 0
        excess = max(f.amount_minor - b_amt, 0)
        zero_total += excess
        zero_lines.append({"fee_key": f.fee_key, "baseline_minor": b_amt, "actual_minor": f.amount_minor, "excess_minor": excess})
    zero_status = Status.FAIL if zero_total > 0 else Status.PASS

    # 10% aggregate: sum eligible baseline vs actual; excess = max(actual - 1.10*baseline, 0).
    # An estimate for a service the Closing Disclosure does not charge is left out of the baseline, or it would
    # make room for increases elsewhere (Regulation Z, comment 19(e)(3)(ii)-5). So is one that someone other than
    # the borrower was to pay: as under zero tolerance, moving that cost onto the borrower is an increase.
    # A fee that only the Closing Disclosure calls a ten-percent fee makes room for itself, never for the others.
    tol = require_decimal(params.get("ten_percent_tolerance", "0.10"), "ten_percent_tolerance")
    charged = {f.fee_key: f.amount_minor for f in actual}
    ten_estimates = [f for f in baseline if category[f.fee_key] == "TEN_PERCENT" and f.payer == "BORROWER"]
    ten_base = sum(f.amount_minor for f in ten_estimates if f.fee_key in charged)
    ten_actual = sum(f.amount_minor for f in actual if category[f.fee_key] == "TEN_PERCENT" and payer[f.fee_key] == "BORROWER")
    with localcontext() as ctx:
        ctx.prec = 40
        cap = Decimal(0)
        for f in ten_estimates:
            if f.fee_key in charged:
                room = Decimal(f.amount_minor) * (Decimal(1) + tol)
                cap += room if f.tolerance_category == "TEN_PERCENT" else min(room, Decimal(charged[f.fee_key]))
        ten_excess_unrounded = max(Decimal(ten_actual) - cap, Decimal(0))
    ten_excess = int(ten_excess_unrounded.quantize(Decimal(1), rounding=ROUND_CEILING))
    ten_status = Status.FAIL if ten_excess > 0 else Status.PASS

    required = zero_total + ten_excess
    credit_raw = snapshot.get("cure_credit_minor", 0)
    try:
        credit = require_minor(credit_raw, "cure_credit_minor")
    except InputError as exc:
        return [unknown(r, TRID_V, str(exc)) for r in ("TRID_ZERO", "TRID_TEN", "TRID_CURE")]
    cured = credit >= required
    shortfall = max(required - credit, 0)

    def tol_result(rule_id: str, status: Status, amount: int, summary: str, inter: dict[str, Any]) -> RuleResult:
        blocking = status is Status.FAIL and not cured
        return RuleResult(
            rule_id=rule_id,
            rule_version=TRID_V,
            status=status,
            severity=Severity.BLOCKING if blocking else Severity.INFO,
            blocking=blocking,
            summary=summary + (" (covered by recorded tolerance cure credit)" if status is Status.FAIL and cured else ""),
            amount_minor=amount,
            applicability={"applicable": True, "reason": "LE baseline and CD present; all fees classified"},
            inputs={"baseline": "disclosures.le", "actual": "disclosures.cd"},
            intermediates=inter,
            evidence_refs=[f"cd.fees.{l['fee_key']}" for l in inter.get("lines", []) if l.get("excess_minor")],
        )

    zero = tol_result(
        "TRID_ZERO", zero_status, zero_total,
        f"Zero-tolerance increases total {zero_total} minor units",
        {"lines": zero_lines, "total_excess_minor": zero_total, "classification_conflicts": conflicts},
    )
    ten = tol_result(
        "TRID_TEN", ten_status, ten_excess,
        f"10% aggregate: actual {ten_actual} vs cap {cap.normalize():f} minor units",
        {
            "baseline_total_minor": ten_base,
            "estimates_not_charged": [f.fee_key for f in ten_estimates if f.fee_key not in charged],
            "actual_total_minor": ten_actual,
            "tolerance": f"{tol}",
            "cap_minor_unrounded": f"{cap:f}",
            "excess_minor_unrounded": f"{ten_excess_unrounded:f}",
            "excess_minor": ten_excess,
            "rounding": "ROUND_CEILING to minor unit, applied after aggregate comparison",
        },
    )
    cure = RuleResult(
        rule_id="TRID_CURE",
        rule_version=TRID_V,
        status=Status.PASS if cured else Status.FAIL,
        severity=Severity.INFO if cured else Severity.BLOCKING,
        blocking=not cured,
        summary=f"Required tolerance cure {required}; recorded credit {credit}; shortfall {shortfall}",
        amount_minor=shortfall,
        applicability={"applicable": True, "reason": "derived from TRID_ZERO and TRID_TEN"},
        inputs={"cure_credit_minor": credit},
        intermediates={"zero_tolerance_minor": zero_total, "ten_percent_excess_minor": ten_excess, "required_cure_minor": required, "shortfall_minor": shortfall},
    )
    return [zero, ten, cure]


# --------------------------------------------------------------------------- terms


def _terms(snapshot: dict[str, Any]) -> tuple[int, int, int]:
    loan = section(snapshot, "loan")
    if loan.get("payment_frequency") != "MONTHLY":
        raise InputError("unsupported payment frequency (only regular MONTHLY supported)")
    if loan.get("schedule_type", "REGULAR") != "REGULAR":
        raise InputError("irregular schedules are not supported by this rule pack")
    principal = require_minor(loan.get("principal_minor"), "principal_minor")
    payment = require_minor(loan.get("payment_minor"), "payment_minor")
    n = loan.get("term_months")
    if isinstance(n, bool) or not isinstance(n, int) or n <= 0:
        raise InputError("term_months must be a positive integer")
    return principal, payment, n


PAYMENT_SLACK_MINOR = 100  # payments are quoted rounded, so within $1.00 of the exact figure is the same payment


def _dollars(minor: int | Decimal) -> str:
    return f"${(Decimal(minor) / 100).quantize(Decimal('0.01'), ROUND_HALF_UP):,f}"


def payment_problem(principal: int, rate: Decimal, payment: int, n: int) -> str | None:
    """Why this monthly payment is not the one that repays the loan, or None when it is."""
    exact = level_payment(principal, rate, n)
    if abs(payment - exact) <= PAYMENT_SLACK_MINOR:
        return None
    return (f"A {_dollars(principal)} loan at {rate}% over {n} months needs a monthly principal and interest payment "
            f"of {_dollars(exact)}; {_dollars(payment)} does not repay it.")


def prepaid_finance_charges(fees: list[Fee]) -> tuple[int, list[str]]:
    total, keys = 0, []
    for f in fees:
        if f.finance_charge is None:
            raise InputError(f"fee {f.fee_key}: finance_charge classification missing")
        if f.amount_minor is None or f.payer is None:
            raise InputError(f"fee {f.fee_key}: amount or payer missing")
        if f.finance_charge and f.payer == "BORROWER":
            total += f.amount_minor
            keys.append(f.fee_key)
    return total, keys


def computed_terms(snapshot: dict[str, Any], which: str = "cd") -> dict[str, Any]:
    principal, payment, n = _terms(snapshot)
    rate = require_rate(section(snapshot, "loan").get("note_rate_pct"), "note_rate_pct")
    # UNKNOWN, not FAIL: an APR of payments that do not repay the loan means nothing, and no correction can set a payment.
    problem = payment_problem(principal, rate, payment, n)
    if problem:
        raise InputError(problem)
    fees = _parse_fees(section(snapshot, "disclosures").get(which), which)
    prepaid, keys = prepaid_finance_charges(fees)
    af = principal - prepaid
    if af <= 0:
        raise InputError("amount financed must be positive")
    total_payments = payment * n
    apr = solve_regular_apr(af, payment, n)
    return {
        "principal_minor": principal,
        "payment_minor": payment,
        "term_months": n,
        "prepaid_finance_charge_minor": prepaid,
        "prepaid_finance_charge_fees": keys,
        "amount_financed_minor": af,
        "total_of_payments_minor": total_payments,
        "finance_charge_minor": total_payments - af,
        "apr": apr,
    }


APR_PRINT_SLACK_PP = Decimal("0.0005")  # APR printed to three decimals may sit this far past the implied rate


def _implied_apr_from_accurate_finance_charge(snapshot: dict[str, Any], params: dict[str, Any], terms: dict[str, Any]):
    """APR implied by a disclosed finance charge that counts as accurate, or None if that cannot be shown."""
    try:
        printed = section(section(section(snapshot, "disclosures"), "cd"), "disclosed")
        disclosed_fc = require_minor(printed.get("finance_charge_minor"), "cd.disclosed.finance_charge_minor")
        threshold = require_minor(params["finance_charge_understatement_threshold_minor"], "threshold")
    except (InputError, KeyError, TypeError):
        return None
    if terms["finance_charge_minor"] - disclosed_fc > threshold:
        return None
    implied_af = terms["total_of_payments_minor"] - disclosed_fc
    if implied_af <= 0:
        return None
    try:
        implied = solve_regular_apr(implied_af, terms["payment_minor"], terms["term_months"])
    except AprInputError:
        return None
    if not implied.converged:
        return None
    return implied


def _apr_follows_accurate_finance_charge(disclosed: Decimal, actual: Decimal, implied: Decimal) -> bool:
    """True when the disclosed APR lies between the actual rate and the rate implied by the finance charge."""
    if implied >= actual:
        return actual <= disclosed <= implied + APR_PRINT_SLACK_PP
    return implied - APR_PRINT_SLACK_PP <= disclosed <= actual


def check_apr(snapshot: dict[str, Any], params: dict[str, Any]) -> tuple[RuleResult, dict[str, Any] | None]:
    try:
        t = computed_terms(snapshot, "cd")
        disclosed = require_rate(section(section(section(snapshot, "disclosures"), "cd"), "disclosed").get("apr_pct"), "cd.disclosed.apr_pct")
        tolerance = require_decimal(params["apr_tolerance_pp"], "apr_tolerance_pp")
    except (InputError, AprInputError, KeyError, TypeError) as exc:
        return unknown("APR_REGULAR", V_APR, f"APR check not evaluable: {exc}"), None
    apr = t["apr"]
    if not apr.converged:
        return unknown("APR_REGULAR", V_APR, "APR solver did not converge"), None
    delta = apr.apr_pct - disclosed
    ok = abs(delta) <= tolerance
    implied = None
    tolerance_applied = "general"
    # 12 CFR 1026.22(a)(4)-(5): only when the general tolerance does not already pass. A missing amount or
    # solver error leaves the result FAIL; it never becomes UNKNOWN or PASS.
    if not ok:
        implied = _implied_apr_from_accurate_finance_charge(snapshot, params, t)
        if implied is not None and _apr_follows_accurate_finance_charge(disclosed, apr.apr_pct, implied.apr_pct):
            ok = True
            tolerance_applied = "mortgage"
    computed_display = round_pct(apr.apr_pct, 4)
    delta_display = round_pct(computed_display - disclosed, 4)
    le_trace: dict[str, Any] = {}
    try:
        le = computed_terms(snapshot, "le")
        le_trace = {
            "le_computed_apr_pct_unrounded": f"{le['apr'].apr_pct:.10f}",
            "delta_vs_le_computed_pp_unrounded": f"{apr.apr_pct - le['apr'].apr_pct:.7f}",
        }
    except (InputError, AprInputError):
        le_trace = {"le_computed_apr_pct_unrounded": None}
    summary = (
        f"Disclosed APR {disclosed}% follows from a disclosed finance charge that counts as accurate (12 CFR 1026.22(a)(4)-(5))"
        if tolerance_applied == "mortgage"
        else f"Disclosed {disclosed}% vs computed {computed_display}% (|Δ| {abs(delta):.7f} pp; tolerance {tolerance} pp)"
    )
    intermediates: dict[str, Any] = {
        "computed_apr_pct_unrounded": f"{apr.apr_pct:.10f}",
        "computed_apr_pct": f"{computed_display}",
        "delta_pp_unrounded": f"{delta:.7f}",
        "delta_pp": f"{delta_display}",
        "tolerance_pp": f"{tolerance}",
        **le_trace,
        "solver": apr.trace(),
        "tolerance_applied": tolerance_applied,
    }
    if tolerance_applied == "mortgage":
        intermediates["implied_apr_pct_unrounded"] = f"{implied.apr_pct:.10f}"
        intermediates["implied_apr_pct"] = f"{round_pct(implied.apr_pct, 4)}"
    result = RuleResult(
        rule_id="APR_REGULAR",
        rule_version=V_APR,
        status=Status.PASS if ok else Status.FAIL,
        severity=Severity.INFO if ok else Severity.BLOCKING,
        blocking=not ok,
        summary=summary,
        amount_minor=None,
        applicability={"applicable": True, "reason": "fixed-rate, equal monthly periods (regular transaction subset)"},
        inputs={"amount_financed_minor": t["amount_financed_minor"], "payment_minor": t["payment_minor"], "term_months": t["term_months"], "disclosed_apr_pct": f"{disclosed}"},
        intermediates=intermediates,
        evidence_refs=["cd.disclosed.apr_pct", "loan.payment_minor"],
    )
    return result, t


def check_finance_charge(snapshot: dict[str, Any], params: dict[str, Any], terms: dict[str, Any] | None) -> RuleResult:
    try:
        if terms is None:
            terms = computed_terms(snapshot, "cd")
        printed = section(section(section(snapshot, "disclosures"), "cd"), "disclosed")
        disclosed = require_minor(printed.get("finance_charge_minor"), "cd.disclosed.finance_charge_minor")
        financed = require_minor(printed.get("amount_financed_minor"), "cd.disclosed.amount_financed_minor")
        threshold = require_minor(params["finance_charge_understatement_threshold_minor"], "threshold")
    except (InputError, AprInputError, KeyError, TypeError) as exc:
        return unknown("FINANCE_CHARGE", V_TERMS, f"finance charge not evaluable: {exc}")
    computed = terms["finance_charge_minor"]
    understatement = computed - disclosed
    # Treated as accurate if not understated by more than the threshold; overstatement is not a failure.
    # The amount financed shares that treatment only as far as the finance charge explains it (12 CFR 1026.38(o)(2)):
    # it must match the loan's own figure, or what is left of the payments after the disclosed finance charge.
    financed_error = min(abs(financed - terms["amount_financed_minor"]), abs(financed - (terms["total_of_payments_minor"] - disclosed)))
    fail = understatement > threshold or financed_error > threshold
    return RuleResult(
        rule_id="FINANCE_CHARGE",
        rule_version=V_TERMS,
        status=Status.FAIL if fail else Status.PASS,
        severity=Severity.BLOCKING if fail else Severity.INFO,
        blocking=fail,
        summary=f"Disclosed finance charge {disclosed} vs computed {computed}; understatement {max(understatement, 0)}"
                + (f"; disclosed amount financed {financed} vs computed {terms['amount_financed_minor']}" if financed_error > threshold else ""),
        amount_minor=max(understatement, 0),
        applicability={"applicable": True, "reason": "fixture threshold; actual §1026.38(o)(2) context requires validation"},
        inputs={"disclosed_finance_charge_minor": disclosed, "disclosed_amount_financed_minor": financed, "threshold_minor": threshold},
        intermediates={
            "total_of_payments_minor": terms["total_of_payments_minor"],
            "amount_financed_minor": terms["amount_financed_minor"],
            "prepaid_finance_charge_minor": terms["prepaid_finance_charge_minor"],
            "prepaid_finance_charge_fees": terms["prepaid_finance_charge_fees"],
            "computed_finance_charge_minor": computed,
            "understatement_minor": understatement,
            "amount_financed_error_minor": financed_error,
            "comparison": "FAIL iff understatement > threshold or amount financed error > threshold",
        },
        evidence_refs=["cd.disclosed.finance_charge_minor", "cd.disclosed.amount_financed_minor"] + [f"cd.fees.{k}" for k in terms["prepaid_finance_charge_fees"]],
    )


# --------------------------------------------------------------------------- insurance / DTI


def _is_date(value: Any) -> bool:
    try:
        return isinstance(value, str) and bool(re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value)) and bool(date.fromisoformat(value))
    except ValueError:
        return False


def check_hazard_insurance(snapshot: dict[str, Any]) -> RuleResult:
    rid = "HAZARD_INSURANCE"
    req = snapshot.get("insurance_requirement")
    if not isinstance(req, dict) or "required" not in req:
        return unknown(rid, V_INSURANCE, "insurance requirement not classified")
    if req["required"] is False:
        return RuleResult(rid, V_INSURANCE, Status.NOT_APPLICABLE, Severity.INFO, False, "Hazard insurance not required by classified loan facts",
                          applicability={"applicable": False, "reason": "insurance_requirement.required=false"})
    ev = section(section(snapshot, "evidence"), "insurance")
    if not ev:
        return unknown(rid, V_INSURANCE, "required hazard insurance evidence missing")
    fields = section(ev, "fields")
    refs = [f"evidence.insurance:{ev.get('source_ref', 'unknown')}"]
    loan = section(snapshot, "loan")
    try:
        principal = require_minor(loan.get("principal_minor"), "principal_minor")
        status = fields.get("binder_status")
        if not one_of(status, {"BOUND", "EXCEPTION", "PENDING", "CANCELLED"}):
            raise InputError(f"unsupported binder_status {status!r}")
    except InputError as exc:
        return unknown(rid, V_INSURANCE, f"insurance evidence invalid: {exc}", refs=refs)
    problems = []
    if status != "BOUND":
        problems.append(f"binder status {status}")
    exc_code = fields.get("open_exception")
    if exc_code:
        problems.append(f"open exception {exc_code}")
    cov = fields.get("coverage_amount_minor")
    if isinstance(cov, int) and not isinstance(cov, bool):
        if cov < principal:
            problems.append(f"coverage {cov} below required {principal}")
    elif status == "BOUND":
        return unknown(rid, V_INSURANCE, "coverage amount missing for bound policy", refs=refs)
    eff = fields.get("effective_date")
    closing = loan.get("closing_date")
    dated = _is_date(eff) and _is_date(closing)
    if status == "BOUND" and not problems and not dated:
        return unknown(rid, V_INSURANCE, f"{'closing' if _is_date(eff) else 'start'} date missing for bound policy", refs=refs)
    if status == "BOUND" and dated and eff > closing:
        problems.append(f"effective date {eff} after closing {closing}")
    fail = bool(problems)
    return RuleResult(
        rid, V_INSURANCE, Status.FAIL if fail else Status.PASS, Severity.BLOCKING if fail else Severity.INFO, fail,
        ("Coverage evidence failed: " + "; ".join(problems)) if fail else "Bound coverage meets fixture requirement",
        applicability={"applicable": True, "reason": "insurance_requirement.required=true"},
        inputs={"binder_status": status, "coverage_amount_minor": cov, "required_coverage_minor": principal},
        intermediates={"problems": problems, "integrity": ev.get("integrity"), "source_identity": ev.get("source_identity")},
        evidence_refs=refs,
    )


def check_dti_sensitivity(snapshot: dict[str, Any], params: dict[str, Any]) -> RuleResult:
    """Sensitivity check on approved fixture inputs. NOT an eligibility or underwriting decision."""
    rid = "DTI_SENSITIVITY"
    d = snapshot.get("dti_inputs")
    if d is None:
        return RuleResult(rid, V, Status.NOT_APPLICABLE, Severity.INFO, False, "No DTI sensitivity inputs supplied for this loan",
                          applicability={"applicable": False, "reason": "dti_inputs absent; optional review check"})
    try:
        if not isinstance(d, dict):
            raise InputError("dti_inputs must be a group of fields")
        income = require_minor(d.get("gross_monthly_income_minor"), "gross_monthly_income_minor")
        oblig = require_minor(d.get("monthly_obligations_minor"), "monthly_obligations_minor")
        inc = require_minor(d.get("insurance_increase_minor", 0), "insurance_increase_minor")
        threshold = require_decimal(params["dti_review_threshold_pct"], "dti_review_threshold_pct")
        if income == 0:
            raise InputError("income must be positive")
    except (InputError, KeyError) as exc:
        return unknown(rid, V, f"DTI sensitivity not evaluable: {exc}")
    with localcontext() as ctx:
        ctx.prec = 40
        before = Decimal(oblig) * 100 / Decimal(income)
        after = Decimal(oblig + inc) * 100 / Decimal(income)
    q = Decimal("0.01")
    review = after > threshold
    return RuleResult(
        rid, V, Status.FAIL if review else Status.PASS, Severity.REVIEW if review else Severity.INFO, False,
        f"DTI moves {before.quantize(q, ROUND_HALF_UP)}% → {after.quantize(q, ROUND_HALF_UP)}% vs demo-only review threshold {threshold}% (not an eligibility decision)",
        applicability={"applicable": True, "reason": "fixture DTI inputs supplied; demo-only threshold"},
        inputs={"gross_monthly_income_minor": income, "monthly_obligations_minor": oblig, "insurance_increase_minor": inc},
        intermediates={
            "dti_before_pct": f"{before.quantize(q, ROUND_HALF_UP)}",
            "dti_after_pct": f"{after.quantize(q, ROUND_HALF_UP)}",
            "dti_after_pct_unrounded": f"{after:.10f}",
            "threshold_pct": f"{threshold}",
            "disclaimer": "Demo-only threshold; never a universal underwriting rule.",
        },
        evidence_refs=["dti_inputs"],
    )
