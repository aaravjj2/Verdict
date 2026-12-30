"""The regulator's completed sample forms, and rows other lenders print, read as they are printed."""

import json
from pathlib import Path

import pytest

from mortgage.services import standard_disclosure as reader
from mortgage.services.artifacts import compare_fields

FORMS = Path(__file__).resolve().parents[2] / "benchmark" / "source-documents" / "cfpb"


def read(name):
    return reader.parse((FORMS / f"{name}.pdf").read_bytes())


def rows(parsed):
    return [{"json_pointer": f["json_pointer"], "normalized_value_json": json.dumps(f["normalized_value"]),
             "extraction_status": f["extraction_status"]} for f in parsed["fields"]]


def fee(*lines):
    return [(f["label"], f["amount_minor"]) for f in
            reader._extract_fees_generic([["A. Origination Charges $1", *lines]], doc_type="loan_estimate")]


def scalars(*lines, estimate=False):
    return {k: v[0] for k, v in reader._financial_fields([list(lines)], estimate=estimate).items() if k != "sources"}


def test_fees_are_paired_by_name_never_by_row_number():
    added, removed, changed = compare_fields(rows(read("le_fixed_rate_sample")), rows(read("cd_fixed_rate_sample")))
    amounts = {c["label"]: (c["before"], c["after"]) for c in changed if c["json_pointer"].endswith("/amount_minor")}
    assert amounts == {
        "Credit Report Fee to  Information Inc. · Amount": (3000, 2980),
        "Flood Monitoring Fee to  Info Co. · Amount": (3200, 3175),
        "Tax Status Research Fee to  Info Co. · Amount": (11000, 8000),
        "Pest Inspection Fee to  Pests Co. · Amount": (13500, 12050),
        "Survey Fee to  Surveys Co. · Amount": (6500, 8500),
        "Title – Insurance Binder to  Epsilon Title Co. · Amount": (70000, 65000),
        "Title – Settlement Agent Fee to  Epsilon Title Co. · Amount": (50200, 50000),
        "Title – Title Search to  Epsilon Title Co. · Amount": (126100, 80000),
        "Homeowner’s Insurance Premium ( 12  mo.)  to Insurance Co. · Amount": (60500, 120996),
        "Prepaid Interest  ( $17.44  per day from 4/15/13  to  5/1/13 ) · Amount": (26200, 27904),
        "Homeowner’s Insurance $100.83  per month for  2  mo. · Amount": (20200, 20166),
        "Property Taxes $105.30 per month for  2 mo. · Amount": (21100, 21060),
    }
    # Different names are listed on their own side instead of being guessed at.
    assert "Title – Lender’s Title Policy · Amount" in {f["label"] for f in removed}
    assert "Transfer Tax to Any State · Amount" in {f["label"] for f in added}


def test_fees_with_the_same_name_are_not_mixed_up():
    def doc(*fees):
        return [{"json_pointer": f"/closing_disclosure/fees/{i}/{key}", "normalized_value_json": json.dumps(value),
                 "extraction_status": "extracted"}
                for i, (label, amount) in enumerate(fees) for key, value in
                (("section", "H"), ("label", label), ("amount_minor", amount))]

    def amounts(first, second):
        return [[(f["label"], f.get("value", f.get("after"))) for f in part if f["json_pointer"].endswith("amount_minor")]
                for part in compare_fields(first, second)]
    two = doc(("Commission to Alpha", 100), ("Commission to Omega", 200))
    assert amounts(two, doc(("Commission to Omega", 200), ("Commission to Alpha", 100))) == [[], [], []]
    assert amounts(doc(("Copy", 100), ("Copy", 200)), doc(("Copy", 200))) == [[], [("Copy · Amount", 100)], []]
    assert amounts(doc(("Copy", 100), ("Copy", 100)), doc(("Copy", 100))) == [[], [("Copy · Amount", 100)], []]


def test_the_buyer_column_adds_up_to_the_forms_own_totals():
    fees = read("cd_fixed_rate_sample")["document"]["fees"]
    assert sum(f["amount_minor"] for f in fees if f["payer"] == "BORROWER") == 469405 + 501805
    assert {f["payer"] for f in fees if f["label"].startswith("Real Estate Commission")} == {"SELLER"}


def test_a_form_whose_totals_do_not_add_up_is_left_cautious():
    fees = [{"section": "A", "label": "Fee", "amount_minor": 100, "page": 1, "line": "Fee $1.00", "payer": None}]
    pages = [["D. TOTAL LOAN COSTS (Borrower-Paid) $9.00", "I. TOTAL OTHER COSTS (Borrower-Paid) $0.00"]]
    reader._assign_payers(fees, pages, {1: [[("SELLER", "$1.00")]]})
    assert fees[0]["payer"] is None and fees[0]["amount_minor"] == 100


def test_text_that_does_not_run_down_the_page_assigns_nobody():
    fees = [{"section": "A", "label": label, "amount_minor": cents, "page": 1, "line": f"{label} ${cents / 100:.2f}", "payer": None}
            for label, cents in (("Lower", 200), ("Upper", 100))]
    pages = [["D. TOTAL LOAN COSTS (Borrower-Paid) $3.00", "I. TOTAL OTHER COSTS (Borrower-Paid) $0.00"]]
    assert reader._assign_payers(fees, pages, {1: [[("BORROWER", "$1.00")], [("BORROWER", "$2.00")]]}) is False
    assert [f["payer"] for f in fees] == [None, None]


def test_cash_paid_to_the_borrower_is_negative():
    assert read("le_refinance_sample")["flat"]["/estimated_cash_to_close_minor"] == -2490100
    assert read("cd_refinance_sample")["flat"]["/cash_to_close_minor"] == -2967743
    assert read("le_fixed_rate_sample")["flat"]["/estimated_cash_to_close_minor"] == 1605400
    assert read("cd_fixed_rate_sample")["flat"]["/cash_to_close_minor"] == 1414726


@pytest.mark.parametrize("line, value", [
    ("Cash to Close ☐ From ☒ To Borrower", -500), ("Cash to Close ☒ From ☐ To Borrower", 500),
    ("Cash x From x To Borrower", None), ("Cash From To Borrower", None), ("Cash From x To Seller", 500),
    ("[ ] From [X] To Borrower", -500), ("[X] FROM [ ] TO BORROWER", 500), ("From ☐ To ☒ Borrower", None),
])
def test_an_unclear_direction_is_not_guessed(line, value):
    assert scalars("Cash to Close $5.00", line)["cash_to_close_minor"] == value


def test_the_refinance_estimate_lists_only_fees():
    labels = [f["label"] for f in read("le_refinance_sample")["document"]["fees"]]
    assert len(labels) == 22 and "Loan Amount" not in labels and not any("Payoffs" in x or "Paid from" in x for x in labels)


def test_the_aggregate_adjustment_keeps_its_sign():
    for name in ("cd_refinance_sample", "cd_fixed_rate_sample"):
        assert [f["amount_minor"] for f in read(name)["document"]["fees"] if f["label"] == "Aggregate Adjustment"] == [-1]


@pytest.mark.parametrize("line", [
    "Settlement Fee $500", "02 Settlement or Closing Fee to Acme $500.00", "Lender's Title Insurance $500",
    "Lender Inspection Fee $500", "Homeowner's Insurance Premium (12 mo.) to Acme $500.00", "Servicing Setup Fee $500",
    "Refinance Endorsement $500", "Deposit Verification Fee $500", "Total Protection Warranty $500", "Contact Verification Fee $500",
])
def test_no_fee_is_dropped_because_of_its_first_word(line):
    assert [amount for _, amount in fee(line)] == [50000]


def test_a_dash_before_an_amount_is_not_guessed():
    assert fee("Courier Fee - $30") == [("Courier Fee", None)]


@pytest.mark.parametrize("line, months", [("Loan Term 30 years", 360), ("LOAN TERM 29 years 6 months", 354),
                                          ("Loan Term 29 yrs. 6 mo.", 354), ("Loan Term 7.5 years", None)])
def test_loan_term_counts_the_months(line, months):
    assert scalars(line)["loan_term_months"] == months


@pytest.mark.parametrize("table, expected", [
    (["$761.78", "+ —", "+ 206.13", "$967.91", "$761.78", "+ —", "+ 5"], (76178, 0, 20613)),
    (["$761.78", "+ 82", "+ 206", "$1,050", "$761.78", "+ —", "+ 206"], (76178, 8200, 20600)),
    (["$761.78 $761.78", "+ 82.35 + —", "+ 206.13 + 206.13"], (76178, 8235, 20613)),
    (["$761.78 + 82.35 + 206.13", "$761.78 + — + 206.13"], (76178, 8235, 20613)),
    (["$761.78", "+ 82.35 + —", "+ 206.13"], (76178, 8235, 20613)),
])
def test_no_mortgage_insurance_does_not_borrow_the_escrow_figure(table, expected):
    got = scalars("Principal & Interest", "Mortgage Insurance", "Estimated Escrow", "Amount can increase over time", *table)
    assert (got["principal_interest_payment_minor"], got["mortgage_insurance_minor"], got["estimated_escrow_minor"]) == expected


def test_loan_numbers_are_whole():
    for name in ("le_fixed_rate_sample", "le_refinance_sample", "cd_fixed_rate_sample", "cd_refinance_sample"):
        assert read(name)["flat"]["/loan_id"] == "123456789"
    assert reader._loan_id("LOAN ID # 2024-00123") == "2024-00123"
    assert reader._loan_id("PAGE 1 OF 3 • LOAN ID # AB_12-9LOAN ESTIMATE") == "AB_12-9"
    assert reader._loan_id("Loan ID # MIC # Closing") is None
