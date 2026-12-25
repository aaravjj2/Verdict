"""Round 14 — materially different reconciliation scenarios.

Each case is a distinct financial situation, not another run of the demo fixture: the inclusive 10% cap,
unrounded-cap rounding, non-netting of decreases, non-borrower payers, unlimited tolerance, a recorded
cure that clears the block while the historical violation stays visible, and the finance-charge threshold.
"""

from __future__ import annotations

from decimal import Decimal

from mortgage.arbiter.rules import check_finance_charge, reconcile_trid


def fee(key: str, amount: int, category: str = "ZERO", payer: str = "BORROWER", finance_charge: bool = False) -> dict:
    return {"fee_key": key, "amount_minor": amount, "tolerance_category": category, "payer": payer,
            "provider_choice": "NOT_SHOPPABLE", "finance_charge": finance_charge}


def snapshot(le: list[dict], cd: list[dict], *, credit: int = 0) -> dict:
    return {"loan": {"external_ref": "SYN-FIN"}, "disclosures": {"le": {"fees": le}, "cd": {"fees": cd}},
            "cure_credit_minor": credit}


def rules(snap: dict) -> dict[str, dict]:
    return {r.rule_id: r.to_dict() for r in reconcile_trid(snap, {})}


def test_ten_percent_cap_is_inclusive_at_the_boundary():
    at_cap = rules(snapshot([fee("appraisal", 200_000, "TEN_PERCENT")], [fee("appraisal", 220_000, "TEN_PERCENT")]))
    assert at_cap["TRID_TEN"]["status"] == "PASS" and at_cap["TRID_TEN"]["amount_minor"] == 0
    over = rules(snapshot([fee("appraisal", 200_000, "TEN_PERCENT")], [fee("appraisal", 220_001, "TEN_PERCENT")]))
    assert over["TRID_TEN"]["status"] == "FAIL" and over["TRID_TEN"]["amount_minor"] == 1
    assert Decimal(over["TRID_TEN"]["intermediates"]["cap_minor_unrounded"]) == Decimal("220000")


def test_cap_excess_is_rounded_half_up_from_the_unrounded_cap():
    """The cap is 110% of 100005 = 110005.5, so 50 cents of excess must round up to one minor unit."""
    at_cap = rules(snapshot([fee("recording", 100_005, "TEN_PERCENT")], [fee("recording", 110_005, "TEN_PERCENT")]))
    assert at_cap["TRID_TEN"]["status"] == "PASS"
    half = rules(snapshot([fee("recording", 100_005, "TEN_PERCENT")], [fee("recording", 110_006, "TEN_PERCENT")]))
    assert Decimal(half["TRID_TEN"]["intermediates"]["excess_minor_unrounded"]) == Decimal("0.5")
    assert half["TRID_TEN"]["amount_minor"] == 1


def test_zero_tolerance_decreases_do_not_offset_increases():
    result = rules(snapshot([fee("transfer", 10_000), fee("recording", 10_000)],
                            [fee("transfer", 11_000), fee("recording", 9_000)]))
    assert result["TRID_ZERO"]["amount_minor"] == 1_000, "a decrease elsewhere is never netted against an increase"
    lines = {line["fee_key"]: line for line in result["TRID_ZERO"]["intermediates"]["lines"]}
    assert lines["transfer"]["excess_minor"] == 1_000 and lines["recording"]["excess_minor"] == 0


def test_a_seller_paid_zero_tolerance_fee_needs_no_borrower_cure():
    result = rules(snapshot([fee("transfer", 10_000, payer="SELLER")], [fee("transfer", 20_000, payer="SELLER")]))
    assert result["TRID_ZERO"]["status"] == "PASS" and result["TRID_ZERO"]["amount_minor"] == 0
    assert result["TRID_CURE"]["status"] == "PASS" and result["TRID_CURE"]["blocking"] is False


def test_unlimited_tolerance_fees_are_not_counted_in_either_bucket():
    result = rules(snapshot([fee("prepaid_interest", 50_000, "UNLIMITED")], [fee("prepaid_interest", 90_000, "UNLIMITED")]))
    assert result["TRID_ZERO"]["amount_minor"] == 0 and result["TRID_TEN"]["amount_minor"] == 0
    assert result["TRID_CURE"]["intermediates"]["required_cure_minor"] == 0


def test_a_recorded_cure_clears_the_block_while_the_violation_stays_visible():
    le, cd = [fee("transfer", 10_000)], [fee("transfer", 20_000)]
    paid = rules(snapshot(le, cd, credit=10_000))
    assert paid["TRID_ZERO"]["status"] == "FAIL", "the historical violation remains recorded"
    assert paid["TRID_ZERO"]["blocking"] is False, "a recorded cure means nothing is outstanding"
    assert "covered by recorded tolerance cure credit" in paid["TRID_ZERO"]["summary"]
    assert paid["TRID_CURE"]["status"] == "PASS" and paid["TRID_CURE"]["intermediates"]["shortfall_minor"] == 0
    short = rules(snapshot(le, cd, credit=9_999))
    assert short["TRID_ZERO"]["blocking"] is True and short["TRID_CURE"]["status"] == "FAIL"
    assert short["TRID_CURE"]["intermediates"]["shortfall_minor"] == 1
    assert short["TRID_CURE"]["inputs"]["cure_credit_minor"] == 9_999


def test_finance_charge_threshold_is_inclusive():
    params = {"finance_charge_understatement_threshold_minor": 100}
    terms = {"finance_charge_minor": 5_000, "total_of_payments_minor": 95_000, "amount_financed_minor": 90_000,
             "prepaid_finance_charge_minor": 0, "prepaid_finance_charge_fees": []}
    def disclosed(value: int) -> dict:
        return {"disclosures": {"cd": {"disclosed": {"finance_charge_minor": value, "amount_financed_minor": 90_000}, "fees": []}}}
    at = check_finance_charge(disclosed(4_900), params, terms)
    assert at.status.value == "PASS" and at.amount_minor == 100, "understatement equal to the threshold is accurate"
    over = check_finance_charge(disclosed(4_899), params, terms)
    assert over.status.value == "FAIL" and over.amount_minor == 101 and over.blocking is True
    overstated = check_finance_charge(disclosed(5_500), params, terms)
    assert overstated.status.value == "PASS" and overstated.amount_minor == 0, "overstatement is not a failure"
