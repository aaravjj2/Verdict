"""Financial unit tests (RFC-001 §16): golden APR fixture, 495 + 120 = 615, thresholds,
invalid schedules, negative/missing amounts, rounding, non-applicability, properties."""

from __future__ import annotations

import copy
import time
from decimal import Decimal

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from mortgage.arbiter.apr import AprInputError, round_pct, solve_regular_apr
from mortgage.arbiter.engine import evaluate
from mortgage.arbiter.rules import _apr_follows_accurate_finance_charge, check_apr, check_dti_sensitivity, check_finance_charge, check_hazard_insurance, computed_terms, reconcile_trid
from tests.conftest import scenario_a_snapshot


def by_id(result):
    return {f["rule_id"]: f for f in result["findings"]}


# ------------------------------------------------------------------ APR golden fixture


def test_golden_apr_original_le():
    r = solve_regular_apr(39534932, 266121, 360)
    assert r.converged and r.branch == "bisection"
    assert f"{r.apr_pct:.10f}" == "7.1162608242"
    assert round_pct(r.apr_pct) == Decimal("7.1163")
    assert abs(r.residual_minor) < Decimal("1e-6")


def test_golden_apr_recomputed_cd():
    r = solve_regular_apr(39485432, 266121, 360)
    # Spec independent check: 7.1287643191. This solver converges to 7.12876431903 (residual ~1e-14 minor
    # units); the 1e-10 difference is solver tolerance, not a disagreement at any reported precision.
    assert abs(r.apr_pct - Decimal("7.1287643191")) < Decimal("1e-9")
    assert abs(r.residual_minor) < Decimal("1e-6")
    assert round_pct(r.apr_pct) == Decimal("7.1288")


def test_apr_difference_matches_spec():
    le = solve_regular_apr(39534932, 266121, 360).apr_pct
    cd = solve_regular_apr(39485432, 266121, 360).apr_pct
    assert f"{cd - le:.7f}" == "0.0125035"
    assert round_pct(cd) - round_pct(le) == Decimal("0.0125")


def test_apr_zero_rate_branch():
    r = solve_regular_apr(360 * 1000, 1000, 360)
    assert r.branch == "zero_rate" and r.apr_pct == 0


@pytest.mark.parametrize("af,pmt,n", [
    (100_000, 10, 12),          # payments < amount financed → negative rate
    (0, 1000, 360),             # zero amount financed
    (-5, 1000, 360),            # negative
    (1000, 0, 360),             # zero payment
    (1000, 100, 0),             # no periods
    (1000, 100, 5000),          # absurd term
])
def test_apr_rejects_invalid_schedules(af, pmt, n):
    with pytest.raises(AprInputError):
        solve_regular_apr(af, pmt, n)


def test_apr_rejects_non_integer_and_non_monthly():
    with pytest.raises(AprInputError):
        solve_regular_apr(1000.0, 100, 12)  # type: ignore[arg-type]
    with pytest.raises(AprInputError):
        solve_regular_apr(1000, 100, 12, periods_per_year=26)


@settings(max_examples=40, deadline=None)
@given(af=st.integers(min_value=10_000_00, max_value=900_000_00), extra=st.integers(min_value=1, max_value=50_000_00))
def test_property_apr_monotonic_in_prepaid_charges(af, extra):
    """Lower amount financed (more prepaid finance charges) never lowers APR."""
    pmt = (af * 8) // 1000 + 1  # some regular payment large enough to amortize over 360
    if pmt * 360 <= af:
        return
    hi = solve_regular_apr(af, pmt, 360).apr_pct
    lower_af = af - extra
    if lower_af <= 0:
        return
    assert solve_regular_apr(lower_af, pmt, 360).apr_pct >= hi


# ------------------------------------------------------------------ TRID


def test_trid_golden_495_plus_120_equals_615(pack):
    res = by_id(evaluate(scenario_a_snapshot(), pack, "2026-11-30")["result"])
    assert res["TRID_ZERO"]["status"] == "FAIL" and res["TRID_ZERO"]["amount_minor"] == 49500
    assert res["TRID_TEN"]["status"] == "FAIL" and res["TRID_TEN"]["amount_minor"] == 12000
    assert res["TRID_TEN"]["intermediates"]["cap_minor_unrounded"] == "286000.00"
    assert res["TRID_CURE"]["intermediates"]["required_cure_minor"] == 61500 == 49500 + 12000


def _ten_snapshot(actual_total: int) -> dict:
    snap = scenario_a_snapshot()
    snap["disclosures"]["cd"]["fees"] = [f for f in snap["disclosures"]["cd"]["fees"] if f["fee_key"] != "processing_fee"]
    for f in snap["disclosures"]["cd"]["fees"]:
        if f["fee_key"] == "title_settlement_fee":
            f["amount_minor"] = actual_total - 20000 - 170000
    return snap


@pytest.mark.parametrize("actual,expected_excess,status", [
    (285999, 0, "PASS"),   # below cap
    (286000, 0, "PASS"),   # exactly at cap
    (286001, 1, "FAIL"),   # one cent over
])
def test_trid_ten_percent_threshold_exact_below_above(actual, expected_excess, status):
    zero, ten, _ = reconcile_trid(_ten_snapshot(actual), {"ten_percent_tolerance": "0.10"})
    assert ten.amount_minor == expected_excess and ten.status.value == status
    assert zero.amount_minor == 0


def test_an_estimate_for_a_service_not_charged_makes_no_room_for_increases():
    """Regulation Z, comment 19(e)(3)(ii)-5: a pest inspection that was estimated but never ordered leaves the baseline."""
    snap = _ten_snapshot(286001)  # one cent over the cap of the three fees that were charged
    pest = {**snap["disclosures"]["le"]["fees"][0], "fee_key": "pest_inspection_fee", "amount_minor": 10000,
            "tolerance_category": "TEN_PERCENT", "payer": "BORROWER"}
    snap["disclosures"]["le"]["fees"].append(pest)
    _, ten, cure = reconcile_trid(snap, {"ten_percent_tolerance": "0.10"})
    assert ten.intermediates["baseline_total_minor"] == 260000 and ten.intermediates["estimates_not_charged"] == ["pest_inspection_fee"]
    assert ten.amount_minor == 1 and cure.blocking
    snap["disclosures"]["cd"]["fees"].append(pest)  # charged after all: it counts on both sides
    _, ten, cure = reconcile_trid(snap, {"ten_percent_tolerance": "0.10"})
    assert ten.amount_minor == 0 and ten.intermediates["estimates_not_charged"] == []


def test_trid_ten_percent_unrounded_then_rounded():
    snap = scenario_a_snapshot()
    for f in snap["disclosures"]["le"]["fees"]:
        if f["fee_key"] == "recording_fee":
            f["amount_minor"] = 20005  # baseline 260005 → cap 286005.5
    _, ten, _ = reconcile_trid(snap, {"ten_percent_tolerance": "0.10"})
    assert ten.intermediates["cap_minor_unrounded"] == "286005.50"
    assert ten.intermediates["excess_minor_unrounded"] == "11994.50"
    assert ten.amount_minor == 11995  # ROUND_HALF_UP after unrounded comparison


def test_trid_zero_does_not_net_decreases():
    snap = scenario_a_snapshot()
    for f in snap["disclosures"]["cd"]["fees"]:
        if f["fee_key"] == "origination_fee":
            f["amount_minor"] -= 100000  # large decrease must not offset the new $495 fee
    zero, _, _ = reconcile_trid(snap, {"ten_percent_tolerance": "0.10"})
    assert zero.amount_minor == 49500


def test_trid_zero_uses_le_payer_for_baseline_and_keeps_cd_strict():
    shifted_to_borrower = scenario_a_snapshot()
    for f in shifted_to_borrower["disclosures"]["le"]["fees"]:
        if f["fee_key"] == "appraisal_fee":
            f["payer"] = "SELLER"
    zero, _, cure = reconcile_trid(shifted_to_borrower, {"ten_percent_tolerance": "0.10"})
    line = next(l for l in zero.intermediates["lines"] if l["fee_key"] == "appraisal_fee")
    assert line == {"fee_key": "appraisal_fee", "baseline_minor": 0, "actual_minor": 65000, "excess_minor": 65000}
    assert zero.status.value == "FAIL" and zero.amount_minor == 49500 + 65000
    assert cure.intermediates["required_cure_minor"] == 61500 + 65000

    shifted_to_seller = scenario_a_snapshot()
    for f in shifted_to_seller["disclosures"]["cd"]["fees"]:
        if f["fee_key"] == "appraisal_fee":
            f["payer"] = "SELLER"
            f["amount_minor"] = 75000
    zero, _, _ = reconcile_trid(shifted_to_seller, {"ten_percent_tolerance": "0.10"})
    line = next(l for l in zero.intermediates["lines"] if l["fee_key"] == "appraisal_fee")
    assert line == {"fee_key": "appraisal_fee", "baseline_minor": 65000, "actual_minor": 75000, "excess_minor": 10000}
    assert zero.status.value == "FAIL" and zero.amount_minor == 49500 + 10000


@pytest.mark.parametrize("field", ["tolerance_category", "payer", "provider_choice", "amount_minor"])
def test_missing_classification_is_unknown_never_pass(field, pack):
    snap = scenario_a_snapshot()
    snap["disclosures"]["cd"]["fees"][0][field] = None
    res = by_id(evaluate(snap, pack, "2026-11-30")["result"])
    for rid in ("TRID_ZERO", "TRID_TEN", "TRID_CURE"):
        assert res[rid]["status"] == "UNKNOWN" and res[rid]["blocking"] is True


def test_negative_amount_is_unknown(pack):
    snap = scenario_a_snapshot()
    snap["disclosures"]["cd"]["fees"][0]["amount_minor"] = -1
    res = evaluate(snap, pack, "2026-11-30")["result"]
    assert res["status"] == "HELD"
    assert all(f["status"] == "UNKNOWN" for f in res["findings"] if f["rule_id"].startswith("TRID"))


def test_float_amount_rejected_as_unknown(pack):
    snap = scenario_a_snapshot()
    snap["disclosures"]["cd"]["fees"][0]["amount_minor"] = 350000.0
    out = evaluate(snap, pack, "2026-11-30")["result"]
    assert out["status"] == "HELD" and out["held_reason"] == "INPUT_NOT_CANONICAL"
    snap["disclosures"]["cd"]["fees"][0]["amount_minor"] = "350000"  # string amount → typed-input UNKNOWN
    assert by_id(evaluate(snap, pack, "2026-11-30")["result"])["TRID_ZERO"]["status"] == "UNKNOWN"


def test_missing_cd_is_unknown_and_held(pack):
    res = evaluate(scenario_a_snapshot(with_cd=False), pack, "2026-11-30")["result"]
    assert res["status"] == "HELD"
    assert {f["rule_id"] for f in res["findings"] if f["status"] == "UNKNOWN"} >= {"TRID_ZERO", "APR_REGULAR", "FINANCE_CHARGE"}


@settings(max_examples=60, deadline=None)
@given(deltas=st.lists(st.integers(min_value=-200000, max_value=200000), min_size=7, max_size=7), credit=st.integers(0, 10**7))
def test_property_cure_never_negative(deltas, credit):
    snap = scenario_a_snapshot()
    for f, d in zip(snap["disclosures"]["cd"]["fees"], deltas):
        f["amount_minor"] = max(0, f["amount_minor"] + d)
    snap["cure_credit_minor"] = credit
    zero, ten, cure = reconcile_trid(snap, {"ten_percent_tolerance": "0.10"})
    assert zero.amount_minor >= 0 and ten.amount_minor >= 0 and cure.amount_minor >= 0
    assert cure.intermediates["required_cure_minor"] == zero.amount_minor + ten.amount_minor


@settings(max_examples=40, deadline=None)
@given(bump=st.integers(min_value=0, max_value=500000))
def test_property_cure_monotonic_in_fee_increase(bump):
    base = reconcile_trid(scenario_a_snapshot(), {"ten_percent_tolerance": "0.10"})[2].intermediates["required_cure_minor"]
    snap = scenario_a_snapshot()
    for f in snap["disclosures"]["cd"]["fees"]:
        if f["fee_key"] == "title_lenders_policy":
            f["amount_minor"] += bump
    assert reconcile_trid(snap, {"ten_percent_tolerance": "0.10"})[2].intermediates["required_cure_minor"] >= base


def test_cure_credit_makes_tolerance_findings_non_blocking(pack):
    snap = scenario_a_snapshot()
    snap["cure_credit_minor"] = 61500
    res = by_id(evaluate(snap, pack, "2026-11-30")["result"])
    assert res["TRID_ZERO"]["status"] == "FAIL" and res["TRID_ZERO"]["blocking"] is False
    assert res["TRID_CURE"]["status"] == "PASS"
    snap["cure_credit_minor"] = 61499
    assert by_id(evaluate(snap, pack, "2026-11-30")["result"])["TRID_CURE"]["amount_minor"] == 1


# ------------------------------------------------------------------ finance charge


def test_finance_charge_golden_495_understatement(pack):
    res = by_id(evaluate(scenario_a_snapshot(), pack, "2026-11-30")["result"])
    fc = res["FINANCE_CHARGE"]
    assert fc["status"] == "FAIL" and fc["amount_minor"] == 49500
    assert fc["intermediates"]["computed_finance_charge_minor"] == 56318128
    assert fc["intermediates"]["amount_financed_minor"] == 39485432
    assert fc["intermediates"]["prepaid_finance_charge_minor"] == 514568


@pytest.mark.parametrize("under,status", [(9999, "PASS"), (10000, "PASS"), (10001, "FAIL"), (-5000, "PASS")])
def test_finance_charge_threshold_exact_below_above(under, status, pack):
    snap = scenario_a_snapshot()
    snap["disclosures"]["cd"]["disclosed"].update(finance_charge_minor=56318128 - under, amount_financed_minor=39485432 + under)
    r = check_finance_charge(snap, pack["params"], None)
    assert r.status.value == status


@pytest.mark.parametrize("finance_charge, financed, status", [
    (56318128, 39485432, "PASS"),
    (56318128, 0, "FAIL"),
    (56318128, 39485432 - 10_000_000, "FAIL"),
    (56318128, 39485432 + 10001, "FAIL"),
    (56318128, 39485432 + 10000, "PASS"),
    (56318128 + 50000, 39485432, "PASS"),  # an overstated finance charge is accurate, and so is the right amount
    (56318128 + 50000, 39485432 - 50000, "PASS"),  # the amount that goes with the overstated charge
    (56318128 + 50000, 39485432 + 50000, "FAIL"),
    (56318128, None, "UNKNOWN"),
])
def test_the_disclosed_amount_financed_is_checked(finance_charge, financed, status, pack):
    snap = scenario_a_snapshot()
    snap["disclosures"]["cd"]["disclosed"].update(finance_charge_minor=finance_charge, amount_financed_minor=financed)
    r = check_finance_charge(snap, pack["params"], None)
    assert r.status.value == status
    assert status == "UNKNOWN" or r.amount_minor == 0, "the understatement is only ever the finance charge's"


def test_finance_charge_is_separate_from_trid_cure(pack):
    """$495 FC understatement is reported separately — never added to the $615 cure."""
    out = evaluate(scenario_a_snapshot(), pack, "2026-11-30")["result"]
    assert out["amounts"] == {"trid_cure_minor": 61500, "trid_cure_shortfall_minor": 61500, "finance_charge_understatement_minor": 49500}


def test_missing_finance_charge_flag_is_unknown(pack):
    snap = scenario_a_snapshot()
    snap["disclosures"]["cd"]["fees"][0]["finance_charge"] = None
    assert check_finance_charge(snap, pack["params"], None).status.value == "UNKNOWN"


# ------------------------------------------------------------------ APR rule + engine


def test_apr_rule_and_spec_payload_shape(pack):
    out = evaluate(scenario_a_snapshot(), pack, "2026-11-30")["result"]
    assert out["apr"] == {"original_pct": "7.1163", "computed_pct": "7.1288", "delta_pp": "0.0125",
                          "delta_pp_unrounded": "0.0124643", "regular_check": "PASS"}
    assert out["status"] == "HELD" and out["release_allowed"] is False
    assert out["recommended_actions"] == ["PROPOSE_CORRECTION"]


def test_apr_out_of_tolerance_fails(pack):
    snap = scenario_a_snapshot()
    snap["disclosures"]["cd"]["disclosed"]["apr_pct"] = "7.0000"
    assert by_id(evaluate(snap, pack, "2026-11-30")["result"])["APR_REGULAR"]["status"] == "FAIL"


def _apr_text(value: Decimal, places: int) -> str:
    return format(round_pct(value, places), "f")


def _rate8(value: Decimal) -> str:
    return format(value.quantize(Decimal("0.00000001")), "f")


def _overstated_finance_charge_case(extra_minor: int = 2_000_000):
    snap = scenario_a_snapshot()
    terms = computed_terms(snap, "cd")
    disclosed_fc = terms["finance_charge_minor"] + extra_minor
    snap["disclosures"]["cd"]["disclosed"]["finance_charge_minor"] = disclosed_fc
    implied = solve_regular_apr(terms["total_of_payments_minor"] - disclosed_fc, terms["payment_minor"], terms["term_months"])
    return snap, terms, implied


def test_apr_from_overstated_finance_charge_passes(pack):
    snap, terms, implied = _overstated_finance_charge_case()
    disclosed = _apr_text(implied.apr_pct, 3)
    snap["disclosures"]["cd"]["disclosed"]["apr_pct"] = disclosed
    assert abs(Decimal(disclosed) - terms["apr"].apr_pct) > Decimal(pack["params"]["apr_tolerance_pp"])
    r, _ = check_apr(snap, pack["params"])
    assert r.status.value == "PASS"
    assert "finance charge that counts as accurate" in r.summary and "12 CFR 1026.22(a)(4)-(5)" in r.summary
    assert r.intermediates["tolerance_applied"] == "mortgage"
    assert r.intermediates["implied_apr_pct_unrounded"] == f"{implied.apr_pct:.10f}"


def test_same_apr_with_accurate_finance_charge_fails(pack):
    snap, terms, implied = _overstated_finance_charge_case()
    disclosed = _apr_text(implied.apr_pct, 3)
    snap["disclosures"]["cd"]["disclosed"]["apr_pct"] = disclosed
    snap["disclosures"]["cd"]["disclosed"]["finance_charge_minor"] = terms["finance_charge_minor"]
    r, _ = check_apr(snap, pack["params"])
    assert r.status.value == "FAIL"
    assert r.intermediates["tolerance_applied"] == "general"
    assert r.summary.startswith("Disclosed ")


def test_apr_from_finance_charge_understated_by_more_than_100_fails(pack):
    snap = scenario_a_snapshot()
    terms = computed_terms(snap, "cd")
    under = pack["params"]["finance_charge_understatement_threshold_minor"] + 2_000_000
    disclosed_fc = terms["finance_charge_minor"] - under
    snap["disclosures"]["cd"]["disclosed"]["finance_charge_minor"] = disclosed_fc
    implied = solve_regular_apr(terms["total_of_payments_minor"] - disclosed_fc, terms["payment_minor"], terms["term_months"])
    disclosed = _apr_text(implied.apr_pct, 3)
    snap["disclosures"]["cd"]["disclosed"]["apr_pct"] = disclosed
    assert abs(Decimal(disclosed) - terms["apr"].apr_pct) > Decimal(pack["params"]["apr_tolerance_pp"])
    r, _ = check_apr(snap, pack["params"])
    assert r.status.value == "FAIL"
    assert r.intermediates["tolerance_applied"] == "general"


def test_apr_between_actual_and_implied_passes_beyond_implied_fails(pack):
    snap, terms, implied = _overstated_finance_charge_case()
    actual = terms["apr"].apr_pct
    mid = (actual + implied.apr_pct) / 2
    snap["disclosures"]["cd"]["disclosed"]["apr_pct"] = _rate8(mid)
    r, _ = check_apr(snap, pack["params"])
    assert r.status.value == "PASS" and r.intermediates["tolerance_applied"] == "mortgage"
    beyond = implied.apr_pct + Decimal("0.0001")
    snap["disclosures"]["cd"]["disclosed"]["apr_pct"] = _rate8(beyond)
    r, _ = check_apr(snap, pack["params"])
    assert r.status.value == "FAIL" and r.intermediates["tolerance_applied"] == "general"


@pytest.mark.parametrize("actual, implied, disclosed, ok", [
    ("7.1288", "7.65360", "7.654", True),    # printed to three decimals, just above the implied rate
    ("7.1288", "7.65360", "7.6539", False),  # as close, but not a rounding of it
    ("7.1288", "7.65356", "7.6536", True),   # printed to four decimals
    ("12", "10.15440", "10.154", True),      # the same below the actual rate
    ("12", "10.15440", "10.1541", False),
    ("12", "10.15440", "11", True),
    ("12", "10.15440", "12.0001", False),
])
def test_only_a_printed_rounding_may_pass_the_implied_apr(actual, implied, disclosed, ok):
    assert _apr_follows_accurate_finance_charge(Decimal(disclosed), Decimal(actual), Decimal(implied)) is ok


def test_missing_finance_charge_fails_as_today(pack):
    snap = scenario_a_snapshot()
    snap["disclosures"]["cd"]["disclosed"]["apr_pct"] = "7.0000"
    del snap["disclosures"]["cd"]["disclosed"]["finance_charge_minor"]
    r, terms = check_apr(snap, pack["params"])
    assert r.status.value == "FAIL" and terms is not None
    assert r.summary.startswith("Disclosed ")
    assert r.intermediates["tolerance_applied"] == "general"


def test_apr_inside_general_tolerance_keeps_status_and_summary(pack):
    snap = scenario_a_snapshot()
    terms = computed_terms(snap, "cd")
    disclosed = snap["disclosures"]["cd"]["disclosed"]["apr_pct"]
    computed_display = round_pct(terms["apr"].apr_pct, 4)
    delta = terms["apr"].apr_pct - Decimal(disclosed)
    r, _ = check_apr(snap, pack["params"])
    assert r.status.value == "PASS"
    assert r.summary == (
        f"Disclosed {disclosed}% vs computed {computed_display}% (|Δ| {abs(delta):.7f} pp; tolerance {pack['params']['apr_tolerance_pp']} pp)"
    )
    assert r.intermediates["tolerance_applied"] == "general"


def test_irregular_schedule_unknown(pack):
    snap = scenario_a_snapshot()
    snap["loan"]["schedule_type"] = "ODD_FIRST_PERIOD"
    assert by_id(evaluate(snap, pack, "2026-11-30")["result"])["APR_REGULAR"]["status"] == "UNKNOWN"


def test_no_rule_pack_fails_closed():
    out = evaluate(scenario_a_snapshot(), None, "2026-11-30")["result"]
    assert out["status"] == "HELD" and out["held_reason"] == "POLICY_PACK_UNAVAILABLE" and out["findings"] == []


def test_evaluation_is_deterministic(pack):
    a = evaluate(scenario_a_snapshot(), pack, "2026-11-30")
    b = evaluate(copy.deepcopy(scenario_a_snapshot()), pack, "2026-11-30")
    assert a["inputs_hash"] == b["inputs_hash"] and a["result_hash"] == b["result_hash"]


# ------------------------------------------------------------------ insurance / DTI


def test_dti_sensitivity_fixture(pack):
    snap = scenario_a_snapshot()
    snap["dti_inputs"] = {"gross_monthly_income_minor": 700000, "monthly_obligations_minor": 280000, "insurance_increase_minor": 24000}
    r = check_dti_sensitivity(snap, pack["params"])
    assert r.intermediates["dti_before_pct"] == "40.00" and r.intermediates["dti_after_pct"] == "43.43"
    assert r.status.value == "FAIL" and r.severity.value == "REVIEW" and r.blocking is False
    assert "not an eligibility decision" in r.summary


def test_dti_not_applicable_without_inputs(pack):
    assert check_dti_sensitivity(scenario_a_snapshot(), pack["params"]).status.value == "NOT_APPLICABLE"


def test_insurance_missing_evidence_is_unknown_blocking():
    snap = scenario_a_snapshot()
    snap["evidence"]["insurance"] = None
    r = check_hazard_insurance(snap)
    assert r.status.value == "UNKNOWN" and r.blocking


def test_insurance_unclassified_requirement_unknown_and_not_required_na():
    snap = scenario_a_snapshot()
    del snap["insurance_requirement"]
    assert check_hazard_insurance(snap).status.value == "UNKNOWN"
    snap["insurance_requirement"] = {"required": False}
    assert check_hazard_insurance(snap).status.value == "NOT_APPLICABLE"


def test_insurance_underinsured_fails():
    snap = scenario_a_snapshot()
    snap["evidence"]["insurance"]["fields"]["coverage_amount_minor"] = 100
    assert check_hazard_insurance(snap).status.value == "FAIL"


# ------------------------------------------------------------------ performance (recorded, not asserted tightly)


def test_rule_execution_latency_recorded(pack, record_property):
    snap = scenario_a_snapshot()
    evaluate(snap, pack, "2026-11-30")  # warm
    samples = []
    for _ in range(200):
        t = time.perf_counter()
        evaluate(snap, pack, "2026-11-30")
        samples.append((time.perf_counter() - t) * 1000)
    samples.sort()
    record_property("arbiter_p50_ms", round(samples[100], 3))
    record_property("arbiter_p95_ms", round(samples[190], 3))
    assert samples[190] < 50  # pilot target; actual value recorded in the report


def test_a_bound_policy_without_a_start_date_is_not_cleared():
    snap = scenario_a_snapshot()
    assert check_hazard_insurance(snap).status.value == "PASS"
    del snap["evidence"]["insurance"]["fields"]["effective_date"]
    r = check_hazard_insurance(snap)
    assert r.status.value == "UNKNOWN" and r.blocking and "start date" in r.summary
