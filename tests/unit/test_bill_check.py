"""The check of a person's own closing fees."""

from datetime import date

import pytest

from mortgage.errors import Invalid
from mortgage.services.bill_check import check_bill


def line(kind, estimate, final, name="Fee"):
    return {"name": name, "kind": kind, "estimate": estimate, "final": final}


def test_zero_group_shared_group_and_credit_add_up():
    out = check_bill([line("no_shop", "500", "$650.00", "Appraisal"), line("listed", "900", "1,150", "Title"),
                      line("recording", "100", "145", "Recording")],
                     credit_estimate="500", credit_final="300", closing_date=date(2026, 12, 18))
    # 150 (appraisal) + (1295 - 1100 = 195) + 200 (credit)
    assert out["owed_minor"] == 54500
    assert out["ten_percent_group"]["limit"] == "$1,100.00"
    assert out["refund_deadline"] == "2027-02-16"
    assert "$545.00" in out["letter"] and out["stored"] is False


def test_within_the_limits_owes_nothing_and_writes_no_letter():
    out = check_bill([line("listed", "1000", "1100"), line("own_choice", "300", "900"), line("prepaid", "", "400"),
                      line("lender", "800", "700")])
    assert out["owed_minor"] == 0 and out["letter"] is None
    assert out["answer"] == "No fee limit is exceeded by the figures entered."


def test_one_cent_over_the_ten_percent_limit_counts():
    assert check_bill([line("recording", "100.05", "110.06")])["owed_minor"] == 1


def test_an_estimate_for_a_service_that_did_not_happen_makes_no_room():
    out = check_bill([line("listed", "100", "", "Pest inspection"), line("listed", "1000", "1200", "Title")])
    assert out["owed_minor"] == 10000
    assert out["ten_percent_group"]["left_out_not_charged"] == ["Pest inspection"]


def test_a_new_lender_fee_counts_in_full_and_a_refund_is_taken_off():
    assert check_bill([line("lender", "", "75")])["owed_minor"] == 7500
    assert check_bill([line("lender", "", "75")], already_refunded="100")["owed_minor"] == 0


@pytest.mark.parametrize("bad", ["-5", "1e3", "12.345", "abc", "9999999999", "$ "])
def test_amounts_that_are_not_dollars_are_refused(bad):
    with pytest.raises(Invalid):
        check_bill([line("lender", "1", bad)])


@pytest.mark.parametrize("lines", [[], [line("nonsense", "1", "2")], [line("lender", "", "")], [line("lender", "1", "1")] * 61])
def test_unusable_requests_are_refused(lines):
    with pytest.raises(Invalid):
        check_bill(lines)


def test_credits_may_be_typed_as_the_forms_print_them():
    for le, cd in (("-500", "-300"), ("($500)", "($300)"), ("-$500.00", "$300")):
        assert check_bill([line("lender", "1", "1")], credit_estimate=le, credit_final=cd)["owed_minor"] == 20000


@pytest.mark.parametrize("bad", ["-", "()", "($)", "-−100", "(-100)"])
def test_an_incomplete_or_doubly_signed_credit_is_not_a_number(bad):
    with pytest.raises(Invalid):
        check_bill([line("lender", "1", "1")], credit_estimate="500", credit_final=bad)


def test_a_comma_that_is_not_a_thousands_separator_is_refused():
    with pytest.raises(Invalid):
        check_bill([line("lender", "12,50", "13")])
    assert check_bill([line("lender", "1,000", "1,001.00")])["owed_minor"] == 100


def test_the_letter_and_reasons_name_only_what_was_charged_and_show_a_refund():
    out = check_bill([line("listed", "200", "", "Pest inspection"), line("listed", "1000", "1200", "Title")],
                     already_refunded="50")
    assert "Pest inspection" not in out["letter"] and "already received $50.00" in out["letter"]
