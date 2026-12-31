"""The check of a person's own closing fees."""

from datetime import date, timedelta

import pytest

from mortgage.errors import Invalid
from mortgage.services.bill_check import check_bill


def line(kind, estimate, final, name="Fee"):
    return {"name": name, "kind": kind, "estimate": estimate, "final": final}


def test_zero_group_shared_group_and_credit_add_up():
    out = check_bill([line("no_shop", "500", "$650.00", "Appraisal"), line("listed", "900", "1,150", "Title"),
                      line("recording", "100", "145", "Recording")],
                     credit_estimate="500", credit_final="300", closing_date=date(2026, 12, 18),
                     today=date(2026, 12, 30))
    # 150 (appraisal) + (1295 - 1100 = 195) + 200 (credit)
    assert out["owed_minor"] == 54500
    assert out["ten_percent_group"]["limit"] == "$1,100.00"
    assert out["refund_deadline"] == "2027-02-16"
    assert "$545.00" in out["letter"] and out["stored"] is False
    assert "(by February 16, 2027)" in out["letter"] and "2027-02-16" not in out["letter"]
    for blank in ("[Lender]", "[Loan number]", "[Property address]", "[Your name]"):
        assert out["letter"].count(blank) == 1
    assert out["letter"].endswith("Thank you,\n[Your name]")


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


def test_a_lender_credit_alone_can_be_checked():
    out = check_bill([], credit_estimate="2000", credit_final="1500")
    assert out["owed_minor"] == 50000
    assert out["answer"] == "Possible refund of $500.00."
    assert out["lender_credit_shortfall_minor"] == 50000
    assert out["letter"] and "$500.00" in out["letter"]
    assert any("lender credits" in reason.lower() for reason in out["reasons"])


def test_a_lender_credit_that_did_not_fall_owes_nothing():
    out = check_bill([], credit_estimate="2000", credit_final="2000")
    assert out["owed_minor"] == 0 and out["letter"] is None
    assert out["answer"] == "No fee limit is exceeded by the figures entered."


def test_neither_a_fee_nor_a_lender_credit_is_refused():
    with pytest.raises(Invalid, match="Enter a fee or the lender credit on the Loan Estimate."):
        check_bill([])
    with pytest.raises(Invalid, match="Enter a fee or the lender credit on the Loan Estimate."):
        check_bill([], credit_estimate="0", credit_final="0")
    with pytest.raises(Invalid, match="or 0 if it shows none"):
        check_bill([], credit_estimate="2000")
    with pytest.raises(Invalid, match="or 0 if it shows none"):  # once a false refund of $2,150
        check_bill([line("no_shop", "500", "650")], credit_estimate="2000")
    assert check_bill([], credit_estimate="2000", credit_final="0")["owed_minor"] == 200000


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


@pytest.mark.parametrize("paid,short", [("900", 0), ("700", 5000)])
def test_specific_appraisal_credit_even_when_the_fee_changes(paid, short):
    # Comment 19(e)(3)(i)-5. The lender covers the whole appraisal in both cases.
    appraisal = dict(line("no_shop", "750", "", "Appraisal"), lender_paid=paid)
    out = check_bill([appraisal], credit_estimate="-$750")
    assert out["lender_credit_shortfall_minor"] == out["owed_minor"] == short
    assert not out["no_increase_allowed"]


def test_general_and_specific_credits_combine_but_do_not_offset_unrelated_fees():
    rows = [dict(line("no_shop", "500", "200"), lender_paid="300"),
            dict(line("optional", "250", ""), lender_paid="250"), line("transfer_tax", "100", "120")]
    out = check_bill(rows, credit_estimate="750", credit_final="($200)")
    assert out["lender_credit_shortfall_minor"] == 0
    assert out["owed_minor"] == 2000
    assert check_bill(rows, credit_estimate="750", credit_final="300")["owed_minor"] == 2000


def test_a_cure_in_section_j_is_counted_once_and_other_refunds_are_separate():
    out = check_bill([line("lender", "100", "200")], credit_estimate="500", credit_final="-500",
                     cure_in_credit="100", already_refunded="25")
    # Only $400 of the promised credit was given. The $100 cure also cannot erase that shortfall.
    assert out["lender_credit_shortfall_minor"] == 10000
    assert out["over_limits_minor"] == 20000
    assert out["owed_minor"] == 7500 and "$75.00" in out["letter"]
    assert "Section J" in out["letter"] and "$25.00" in out["letter"]
    covered = check_bill([line("lender", "100", "200")], credit_estimate="500", credit_final="600",
                         cure_in_credit="100", closing_date=date(2026, 1, 1))
    assert covered["owed_minor"] == 0 and covered["letter"] is covered["refund_deadline"] is None


def test_only_the_borrowers_share_is_a_charge_and_only_a_marked_refund_covers_excess_fees():
    rows = [dict(line("no_shop", "100", "110"), lender_paid="50"),
            dict(line("optional", "", ""), lender_paid="20")]
    out = check_bill(rows, credit_estimate="100", credit_final="-40", cure_in_credit="4.50")
    assert out["no_increase_allowed"][0]["over_minor"] == 1000
    assert out["lender_credit_shortfall_minor"] == 0
    assert out["owed_minor"] == 550


def test_a_service_performed_with_no_borrower_payment_is_different_from_one_never_obtained():
    title = line("listed", "1000", "1200", "Title")
    for performed in [line("listed", "100", "0"), dict(line("listed", "100", ""), lender_paid="100")]:
        out = check_bill([title, performed])
        assert out["ten_percent_group"]["limit"] == "$1,210.00"
        assert out["owed_minor"] == 0
    assert check_bill([title, line("listed", "100", "")])["owed_minor"] == 10000


def test_the_refund_example_from_comment_19_f_2_v_1():
    rows = [line("no_shop", "", cost) for cost in ("30", "25", "25", "15")]
    out = check_bill([*rows, line("listed", "1000", "1190")], closing_date=date(2024, 1, 1))
    assert out["owed_minor"] == 18500 and out["refund_deadline"] == "2024-03-01"
    assert "60 calendar days" in out["letter"] and "consummation" in out["letter"]
    assert "mail" in out["letter"] and "corrected Closing Disclosure" in out["letter"]
    assert check_bill([line("optional", "1", "2")], closing_date=date(2024, 1, 1))["refund_deadline"] is None


def test_rounded_figures_are_a_reason_to_check_the_exact_amount_not_a_new_tolerance():
    out = check_bill([line("lender", "500", "500.25")])
    assert out["owed_minor"] == 25 and "unrounded" in out["letter"]
    assert "possible" in out["answer"].lower()
    assert "unrounded" in " ".join(out["caveats"])
    assert check_bill([line("lender", "500.25", "500.25")])["owed_minor"] == 0


def test_no_fixed_cap_does_not_excuse_an_unreasonable_estimate():
    out = check_bill([line("property_tax", "1190", "1200", "Property taxes")])
    assert out["owed_minor"] == 0 and "best information" in " ".join(out["caveats"])
    # Comment 19(e)(3)(iii)-3 puts omitted property taxes back under the general rule.
    omitted = check_bill([line("property_tax", "", "1200", "County tax")])
    assert omitted["owed_minor"] == 120000


@pytest.mark.parametrize("transaction", ["heloc", "reverse", "cash", "business", "personal_property"])
def test_excluded_transactions_get_no_refund_calculation(transaction):
    with pytest.raises(Invalid, match="closed-end"):
        check_bill([line("lender", "100", "200")], transaction_type=transaction)


def test_bad_credits_and_unrepresentable_deadlines_are_refused():
    row = line("lender", "100", "200")
    with pytest.raises(Invalid):
        check_bill([dict(row, lender_paid="1e3")])
    with pytest.raises(Invalid):
        check_bill([row], credit_final="100", cure_in_credit="100.01")
    with pytest.raises(Invalid):
        check_bill([dict(row, lender_paid="100")], cure_in_credit="1")
    with pytest.raises(Invalid):
        check_bill([row], credit_final="100", cure_in_credit="(-20)")
    with pytest.raises(Invalid):
        check_bill([row], closing_date=date.max)


def test_a_property_tax_estimated_at_nothing_counts_as_left_out():
    blank, zero = (check_bill([line("property_tax", e, "1200", "Property taxes")]) for e in ("", "0"))
    assert zero["owed_minor"] == blank["owed_minor"] == 120_000


ROUNDING = "That is small enough to be rounding on the Loan Estimate: ask for the unrounded figures first."


@pytest.mark.parametrize("lines,credit,owed,rounding", [
    ([line("lender", "30", "30.50")], {}, 50, True),
    ([line("lender", "30.00", "30.40")], {}, 40, True),  # how the PDF prefill writes a whole-dollar estimate
    ([line("lender", "30", "30.51")], {}, 51, False),
    ([line("lender", "30", "30.50"), line("no_shop", "40", "40.50")], {}, 100, True),  # 50 cents on each line over
    ([line("lender", "30", "30.51"), line("no_shop", "40", "40.49")], {}, 100, False),  # one line cannot use another's unused allowance
    ([line("lender", "30", "31"), line("no_shop", "40", "39")], {}, 100, False),  # a line under its limit hides nothing
    ([line("listed", "100", "110.55")], {}, 55, True),
    ([line("listed", "100", "110.56")], {}, 56, False),
    ([line("listed", "100", "220.00"), line("recording", "100", "1.10")], {}, 110, True),  # two estimates in the group
    ([line("listed", "100", "220.00"), line("recording", "100", "1.11")], {}, 111, False),
    ([line("lender", "1", "1")], {"credit_estimate": "500", "credit_final": "499.50"}, 50, True),
    ([line("lender", "1", "1")], {"credit_estimate": "500", "credit_final": "499.49"}, 51, False),
    ([line("lender", "30.10", "30.40")], {}, 30, False),  # typed with cents: not rounded
    ([line("listed", "100.10", "110.40")], {}, 29, False),
    ([line("lender", "1", "1")], {"credit_estimate": "500.10", "credit_final": "500"}, 10, False),
    ([line("lender", "", "0.40")], {}, 40, False),
])
def test_an_amount_that_estimate_rounding_could_explain_asks_for_figures_not_money(lines, credit, owed, rounding):
    out = check_bill(lines, **credit)
    assert out["owed_minor"] == owed
    assert out["answer"] == f"Possible refund of ${owed / 100:,.2f}." + (f" {ROUNDING}" if rounding else "")
    assert ("please send me the unrounded figures first" in out["letter"]) is rounding
    assert ("If confirmed, please refund $" in out["letter"]) is not rounding
    assert "1026.19(f)(2)(v)" in out["letter"]


def test_the_letter_says_remaining_only_after_a_refund():
    lines = [line("lender", "100.10", "200.10")]
    assert "please refund $100.00 and" in check_bill(lines)["letter"]
    assert "please refund the remaining $60.00 and" in check_bill(lines, already_refunded="40")["letter"]


@pytest.mark.parametrize("after,passed", [(-1, False), (0, False), (1, True)])
@pytest.mark.parametrize("final", ["30.40", "90"])
def test_a_deadline_is_past_only_the_day_after_it(after, passed, final):
    due = date(2024, 3, 1)
    out = check_bill([line("lender", "30", final)], closing_date=date(2024, 1, 1), today=due + timedelta(days=after))
    assert out["refund_deadline"] == "2024-03-01"
    assert out.get("refund_deadline_passed", False) is passed
    assert ("Those 60 days ended on March 1, 2024. Please tell me what happened." in out["letter"]) is passed
    assert ("(by March 1, 2024)" in out["letter"]) is not passed
    assert out.get("could_be_rounding", False) is (final == "30.40")


@pytest.mark.parametrize("text", ["-$250", "($250.00)", "\u2212$250"])
def test_refunds_accept_credit_notation_but_fee_amounts_do_not(text):
    rows = [line("lender", "100", "500")]
    expected = check_bill(rows, credit_final="500", cure_in_credit="250", already_refunded="250")
    assert check_bill(rows, credit_final="500", cure_in_credit=text, already_refunded="250") == expected
    assert check_bill(rows, credit_final="500", cure_in_credit="250", already_refunded=text) == expected
    with pytest.raises(Invalid):
        check_bill([line("lender", "-$5", "100")])


def test_omitted_prepaid_fees_are_flagged_to_ask_about_without_changing_owed():
    rows = [
        line("prepaid", None, "1200", "Homeowner's insurance"),
        line("prepaid", "0", "300", "Prepaid interest"),
        line("prepaid", "500", "600", "Estimated prepaid"),
        line("prepaid", "", "0", "Zero final prepaid"),
        line("lender", "", "100", "New lender fee"),
        line("optional", "", "50", "Optional fee"),
    ]
    base = check_bill([line("lender", "", "100", "New lender fee")])
    out = check_bill(rows)
    assert out["ask_about"] == ["Homeowner's insurance", "Prepaid interest"]
    for key in ("owed", "owed_minor", "answer", "reasons", "letter"):
        assert out[key] == base[key]
    clean = check_bill([line("prepaid", "500", "600", "Homeowner's insurance")])
    assert "ask_about" not in clean


@pytest.mark.parametrize("rows, credits, asked", [
    # The commentary's $750 credit for a $750 appraisal that rises to $900, first without the extra $150 of credit.
    ([dict(line("no_shop", "750", "150", "Appraisal"), lender_paid="750")], {"credit_estimate": "750"}, "$150.00"),
    ([dict(line("no_shop", "750", "", "Appraisal"), lender_paid="900")], {"credit_estimate": "750"}, None),
    ([dict(line("no_shop", "500", "500"), lender_paid="200")], {"credit_estimate": "0"}, None),
    ([dict(line("listed", "500", "", "Settlement"), lender_paid="500"), line("recording", "500", "650")], {"credit_estimate": "500"}, "$50.00"),
    ([dict(line("no_shop", "500", "0.40"), lender_paid="500")], {"credit_estimate": "500"}, None),  # rounding on the estimate
    # A refund already given comes off the question; figures written with cents get no rounding allowance.
    ([dict(line("no_shop", "750", "150"), lender_paid="750")],
     {"credit_estimate": "750", "credit_final": "150", "cure_in_credit": "150"}, None),
    ([dict(line("no_shop", "750", "150"), lender_paid="750")],
     {"credit_estimate": "750", "credit_final": "50", "cure_in_credit": "50"}, "$100.00"),
    ([dict(line("no_shop", "750", "150"), lender_paid="750")],
     {"credit_estimate": "750", "already_refunded": "150"}, None),
    ([dict(line("no_shop", "100.25", "0.30"), lender_paid="100.25")], {"credit_estimate": "100.25"}, "$0.30"),
])
def test_a_promised_credit_spent_on_a_fee_increase_is_a_question_and_not_a_refund(rows, credits, asked):
    out = check_bill(rows, **credits)
    questions = [r for r in out["reasons"] if r.startswith("A question for the lender")]
    assert out["owed_minor"] == 0 and len(questions) == bool(asked)
    assert not asked or f"another {asked} may be due" in questions[0]


def test_a_rise_in_prepaid_mortgage_insurance_is_a_question_and_not_a_refund():
    out = check_bill([line("prepaid", "200", "300", "Mortgage Insurance Premium (2 months)")])
    assert out["owed_minor"] == 0
    assert out["caveats"][0].startswith("Mortgage Insurance Premium (2 months) rose $100.00.") and "Ask the lender" in out["caveats"][0]
    plain = check_bill([line("prepaid", "200", "200", "Mortgage Insurance Premium"), line("prepaid", "200", "300", "Homeowner's Insurance Premium"),
                        line("prepaid", "200", "300", "Mortgage insurance premium, escrow"),
                        line("prepaid", "200", "300", "Mortgage Insurance Premium (impound)"), line("prepaid", "", "300", "Mortgage Insurance Premium"),
                        line("prepaid", "200", "300", "Mortgage Insurance $50 per month for 2 months")])
    for name in ("Mortgage Insurance (2 months)", "Mortgage Insurance Premium (non-escrow)"):
        assert "Ask the lender" in check_bill([line("prepaid", "200", "300", name)])["caveats"][0]
    assert len(plain["caveats"]) == len(out["caveats"]) - 1
