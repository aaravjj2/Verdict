"""Our own made-up forms, built so the right answer is known before reading them (tools/make_form_fixtures.cjs).

They are printed by a different PDF program from the regulator's samples, which encodes letters instead of writing them.
"""

import io

import pytest
from pypdf import PdfReader, PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from mortgage.db import ROOT
from mortgage.services import bill_check, bill_prefill, standard_disclosure

FORMS = ROOT / "tests/fixtures/generated-forms"


@pytest.mark.parametrize("name, fees, owed_minor", [
    # A new $495 lender fee, and title and recording fees $80 over their shared 10% limit.
    ("overcharged", 7, 49500 + 8000),
    # Seller and others paid parts of this bill; nothing the buyer paid went over.
    ("shared", 5, 0),
])
def test_the_answer_is_the_one_the_forms_were_made_to_give(name, fees, owed_minor):
    lines, payers_known = bill_prefill.prefill(*((FORMS / f"{kind}_{name}.pdf").read_bytes() for kind in ("le", "cd")))
    assert payers_known
    assert len([line for line in lines if line["final"]]) == fees
    assert not any(line["name"] in ("Transfer Tax", "Real Estate Commission", "Home Warranty Fee") for line in lines)
    # Only the person knows whether they used the lender's list, so the kinds the form cannot say are chosen here.
    chosen = [dict(line, kind=line["kind"] or "listed") for line in lines]
    assert bill_check.check_bill(chosen)["owed_minor"] == owed_minor


def test_only_services_that_could_be_shopped_for_are_asked_about():
    lines, _ = bill_prefill.prefill(*((FORMS / f"{kind}_overcharged.pdf").read_bytes() for kind in ("le", "cd")))
    asked = [line for line in lines if line.get("ask_provider")]
    assert asked and all(line["kind"] == "" for line in asked)
    # Answering "I used the list" for those, the only choice left to the person, gives the known answer.
    chosen = [dict(line, kind="listed") if line.get("ask_provider") else line for line in lines]
    assert all(line["kind"] for line in chosen)
    assert bill_check.check_bill(chosen)["owed_minor"] == 49500 + 8000


def printed(name, page, *rows):
    """A made-up form with these lines of text added near the foot of one page."""
    stamp = PdfWriter()
    sheet = stamp.add_blank_page(width=612, height=792)
    font = DictionaryObject({NameObject("/" + key): NameObject("/" + value) for key, value in (
        ("Type", "Font"), ("Subtype", "Type1"), ("BaseFont", "Helvetica"), ("Encoding", "WinAnsiEncoding"))})
    sheet[NameObject("/Resources")] = DictionaryObject(
        {NameObject("/Font"): DictionaryObject({NameObject("/Added"): font})})
    stream = DecodedStreamObject()
    stream.set_data(b"".join(b"BT /Added 8 Tf 40 %d Td (%s) Tj ET\n" % (
        80 - 12 * i, row.replace("(", "\\(").replace(")", "\\)").encode("cp1252")) for i, row in enumerate(rows)))
    sheet[NameObject("/Contents")] = stamp._add_object(stream)
    writer = PdfWriter(clone_from=PdfReader(io.BytesIO(name) if isinstance(name, bytes) else FORMS / name))
    writer.pages[page].merge_page(sheet)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def with_credits(final, *statement):
    """The overcharged pair, with $500 of lender credit estimated and ``final`` given."""
    le = printed("le_overcharged.pdf", 0, "- $500 in Lender Credits")
    cd = printed("cd_overcharged.pdf", 0, f"- {final} in Lender Credits")
    credits = {}
    lines, _ = bill_prefill.prefill(le, printed(cd, 1, *statement), credits)
    assert len(lines) == 7  # the statement is not a fee
    return [dict(line, kind=line["kind"] or "listed") for line in lines], credits


def owed(lines, credits):
    return bill_check.check_bill(lines, credit_estimate=credits["lender_credit_estimate"],
                                 credit_final=credits["lender_credit_final"],
                                 cure_in_credit=credits["cure_in_credit"])["owed_minor"]


def test_a_shrunk_lender_credit_is_read_and_owed():
    lines, credits = with_credits("$200")
    assert credits == {"lender_credit_estimate": "500.00", "lender_credit_final": "200.00", "cure_in_credit": ""}
    assert owed(lines, credits) == 49500 + 8000 + 30000


# The wording of the regulator's sample H-25(F), on one line and wrapped onto two.
@pytest.mark.parametrize("statement", [
    ["Lender Credits (Includes $200 credit for increase in Closing Costs above legal limit) - $500.00"],
    ["Lender Credits (Includes $200 credit for increase in", "Closing Costs above legal limit) - $500.00"],
])
def test_a_refund_already_inside_the_credit_is_not_claimed_twice(statement):
    lines, credits = with_credits("$500", *statement)
    assert credits["cure_in_credit"] == "200.00"
    assert owed(lines, credits) == 49500 + 8000  # $200 of credit is short, and that $200 is already paid


@pytest.mark.parametrize("final, statement", [
    ("$500", "Lender Credits include a credit for increase in Closing Costs above legal limit"),
    ("$100", "Includes $200 credit for increase in Closing Costs above legal limit"),  # more than the credit
    ("$500", "Includes -$200 credit for increase in Closing Costs above legal limit"),
])
def test_a_refund_statement_that_cannot_be_read_is_left_to_the_person(final, statement):
    assert with_credits(final, statement)[1]["cure_in_credit"] is None


def form(*rows):
    """A made-up form drawn from nothing: each row is runs of text, placed left to right at these points across."""
    writer = PdfWriter()
    sheet = writer.add_blank_page(width=612, height=792)
    font = DictionaryObject({NameObject("/" + key): NameObject("/" + value) for key, value in (
        ("Type", "Font"), ("Subtype", "Type1"), ("BaseFont", "Helvetica"), ("Encoding", "WinAnsiEncoding"))})
    sheet[NameObject("/Resources")] = DictionaryObject(
        {NameObject("/Font"): DictionaryObject({NameObject("/Added"): font})})
    stream = DecodedStreamObject()
    stream.set_data(b"".join(b"BT /Added 8 Tf %d %d Td (%s) Tj ET\n" % (
        x, 760 - 14 * i, text.replace("(", "\\(").replace(")", "\\)").encode("cp1252"))
        for i, row in enumerate(rows) for x, text in ([(30, row)] if isinstance(row, str) else row)))
    sheet[NameObject("/Contents")] = writer._add_object(stream)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


# Where an amount starts in the buyer's, the seller's and the "Paid by Others" columns.
BUYER, SELLER, OTHERS = 320, 440, 545


def pair(*rows, buyer_total, credit="$0.00", section="B. Services Borrower Did Not Shop For", quoted=True):
    """An estimate of a $405 appraisal and $500 of lender credit, and a final form with these fee rows."""
    head = ["LOAN ID # 700200300", section]
    le = form("Loan Estimate", head[0], "- $500 in Lender Credits", head[1],
              "01 Appraisal Fee $405.00" if quoted else "01 Survey Fee $90.00")
    cd = form("Closing Disclosure", *head[:1], [(300, "Borrower-Paid"), (430, "Seller-Paid"), (540, "Paid by")],
              section, *rows, f"D. TOTAL LOAN COSTS (Borrower-Paid) {buyer_total}",
              "E. Taxes and Other Government Fees", "I. TOTAL OTHER COSTS (Borrower-Paid) $0.00",
              f"- {credit} in Lender Credits")
    credits = {}
    lines, known = bill_prefill.prefill(le, cd, credits)
    return lines, known, credits


def row(name, *amounts):
    return [(30, name), *amounts]


@pytest.mark.parametrize("mark", [
    [(OTHERS - 25, "(L) $405.00")],  # one run, which starts left of the column
    [(OTHERS - 17, "(L)$405.00")],
    [(OTHERS - 25, "(L) 405.00")],
    [(OTHERS - 16, "(L)"), (OTHERS, "$405.00")],
    [(OTHERS - 16, "(L)"), (OTHERS, "405.00")],
])
def test_a_general_credit_moved_to_one_fee_is_no_shortfall(mark):
    lines, known, credits = pair(row("01 Appraisal Fee", *mark), buyer_total="$0.00", credit="$95.00")
    assert known
    assert lines == [{"name": "Appraisal Fee", "estimate": "405.00", "final": "", "kind": "no_shop",
                      "lender_paid": "405.00"}]
    assert "paid_by_others" not in credits
    assert owed(lines, credits) == 0


def test_a_credit_that_truly_shrank_counts_what_the_lender_paid():
    lines, _, credits = pair(row("01 Appraisal Fee", (OTHERS - 25, "(L) $405.00")), buyer_total="$0.00")
    assert owed(lines, credits) == 9500  # $500 estimated, $405 given


def test_a_fee_split_between_the_buyer_and_the_lender_fills_both():
    lines, known, credits = pair(row("01 Appraisal Fee", (BUYER, "$305.00"), (OTHERS - 25, "(L) $100.00")),
                                 buyer_total="$305.00", credit="$400.00")
    assert known and lines == [{"name": "Appraisal Fee", "estimate": "405.00", "final": "305.00", "kind": "no_shop",
                                "lender_paid": "100.00"}]
    assert owed(lines, credits) == 0


def test_a_fee_split_between_the_seller_and_the_lender_keeps_the_lenders_part():
    lines, known, _ = pair(row("01 Appraisal Fee", (SELLER, "$305.00"), (OTHERS - 25, "(L) $100.00")),
                           buyer_total="$0.00")
    assert known and lines == [{"name": "Appraisal Fee", "estimate": "405.00", "final": "", "kind": "no_shop",
                                "lender_paid": "100.00"}]


@pytest.mark.parametrize("buyer, final", [([], ""), ([(BUYER, "$305.00")], "305.00")])
def test_an_unmarked_amount_paid_by_others_is_named_and_not_taken_as_the_lenders(buyer, final):
    lines, known, credits = pair(row("01 Appraisal Fee", *buyer, (OTHERS, "$100.00")),
                                 buyer_total="$305.00" if buyer else "$0.00")
    assert known and lines == [{"name": "Appraisal Fee", "estimate": "405.00", "final": final, "kind": "no_shop"}]
    assert credits["paid_by_others"] == ["Appraisal Fee"]


@pytest.mark.parametrize("name, quoted", [("01 Broker Compensation", False), ("01 Appraisal Fee", False),
                                          ("01 Loan Originator Fee", True)])
def test_what_a_lender_pays_its_own_broker_is_not_counted_as_credit(name, quoted):
    lines, _, credits = pair(row(name, (OTHERS - 25, "(L) $405.00")), buyer_total="$0.00", quoted=quoted,
                             section="A. Origination Charges")
    assert all("lender_paid" not in line for line in lines)
    assert credits["lender_paid_left_out"] == [name[3:]]


def test_a_quoted_origination_charge_the_lender_paid_is_counted():
    lines, _, _ = pair(row("01 Appraisal Fee", (OTHERS - 25, "(L) $405.00")), buyer_total="$0.00",
                       section="A. Origination Charges")
    assert lines[0]["lender_paid"] == "405.00"


def test_a_marked_amount_whose_column_cannot_be_checked_is_left_to_the_person():
    lines, known, _ = pair(row("01 Appraisal Fee", (OTHERS - 25, "(L) $405.00")), buyer_total="$7.00")
    assert not known and lines == [{"name": "Appraisal Fee", "estimate": "405.00", "final": None, "kind": "no_shop",
                                    "lender_paid": None}]


def test_unmarked_pay_to_a_lenders_broker_is_never_offered_as_the_lenders_credit():
    lines, _, credits = pair(row("01 Broker Compensation", (OTHERS, "$405.00")), buyer_total="$0.00", quoted=False,
                             section="A. Origination Charges")
    assert "paid_by_others" not in credits and credits["lender_paid_left_out"] == ["Broker Compensation"]


def test_a_lenders_part_on_its_own_row_leaves_the_buyers_row_matched():
    lines, _, credits = pair(row("01 Appraisal Fee", (BUYER, "$305.00")),
                             row("02 Appraisal Fee", (OTHERS - 25, "(L) $100.00")), buyer_total="$305.00",
                             credit="$400.00")
    assert [(x["estimate"], x["final"], x.get("lender_paid")) for x in lines] == [
        ("405.00", "305.00", None), ("", "", "100.00")]
    assert owed([dict(x, kind="no_shop") for x in lines], credits) == 0


def test_case_intake_does_not_read_the_mark():
    data = form("Closing Disclosure", "LOAN ID # 700200300", [(300, "Borrower-Paid"), (540, "Paid by")],
                "B. Services Borrower Did Not Shop For", row("01 Appraisal Fee", (OTHERS - 17, "(L)$405.00")),
                "D. TOTAL LOAN COSTS (Borrower-Paid) $0.00", "I. TOTAL OTHER COSTS (Borrower-Paid) $0.00")
    fee, = standard_disclosure.parse(data)["document"]["fees"]
    assert fee["payer"] is None and "lender_paid_minor" not in fee


def test_the_mark_drawn_beside_the_amount_on_the_regulators_sample_is_read():
    cfpb = ROOT / "benchmark/source-documents/cfpb"
    data = (cfpb / "cd_fixed_rate_sample.pdf").read_bytes()
    spot = []

    def see(operator, operands, cm, tm):
        x = tm[4] * cm[0] + tm[5] * cm[2] + cm[4]
        if operator == b"Tj" and str(operands[0]).strip() == "$405.00" and x >= 535:
            spot.append((x, tm[4] * cm[1] + tm[5] * cm[3] + cm[5]))

    PdfReader(io.BytesIO(data)).pages[2].extract_text(visitor_operand_before=see)
    x, y = max(spot, key=lambda at: at[1])  # the fee's own row, above the subtotal of the same amount
    writer = PdfWriter(clone_from=PdfReader(io.BytesIO(data)))
    stamp = PdfReader(io.BytesIO(form([(int(x) - 14, "(L)")]))).pages[0]
    writer.pages[2].merge_translated_page(stamp, 0, y - 760)
    out = io.BytesIO()
    writer.write(out)
    lines, known = bill_prefill.prefill((cfpb / "le_fixed_rate_sample.pdf").read_bytes(), out.getvalue())
    assert known
    assert {"name": "Appraisal Fee", "estimate": "405.00", "final": "", "kind": "no_shop",
            "lender_paid": "405.00"} in lines


def test_a_whole_dollar_mark_with_a_space_is_the_lenders():
    lines, known, _ = pair(row("01 Survey Fee", (OTHERS - 25, "(L) $405")),
                           row("02 Appraisal Fee", (BUYER, "$405")), buyer_total="$405")
    assert known
    assert {"name": "Survey Fee", "estimate": "", "final": "", "kind": "", "lender_paid": "405.00"} in lines
    assert {"name": "Appraisal Fee", "estimate": "405.00", "final": "405.00", "kind": "no_shop"} in lines


def test_a_mark_without_a_dollar_sign_or_cents_is_not_read():
    data = form("Closing Disclosure", "LOAN ID # 700200300", [(300, "Borrower-Paid"), (430, "Seller-Paid"), (540, "Paid by")],
                "B. Services Borrower Did Not Shop For", row("01 Appraisal Fee", (OTHERS - 25, "(L) 405")),
                "D. TOTAL LOAN COSTS (Borrower-Paid) $0.00", "I. TOTAL OTHER COSTS (Borrower-Paid) $0.00")
    parsed = standard_disclosure.parse(data, read_only=True)
    assert "document" in parsed
    assert not any(fee.get("lender_paid_minor") == 40500 for fee in parsed["document"]["fees"])


def test_case_intake_does_not_read_a_whole_dollar_mark():
    data = form("Closing Disclosure", "LOAN ID # 700200300", [(300, "Borrower-Paid"), (540, "Paid by")],
                "B. Services Borrower Did Not Shop For", row("01 Appraisal Fee", (OTHERS - 25, "(L) $405")),
                "D. TOTAL LOAN COSTS (Borrower-Paid) $0.00", "I. TOTAL OTHER COSTS (Borrower-Paid) $0.00")
    fee, = standard_disclosure.parse(data)["document"]["fees"]
    assert fee["payer"] is None and "lender_paid_minor" not in fee


def test_a_quoted_section_a_fee_on_two_rows_keeps_the_lenders_part():
    lines, _, credits = pair(row("01 Appraisal Fee", (BUYER, "$305.00")),
                             row("02 Appraisal Fee", (OTHERS - 25, "(L) $100.00")), buyer_total="$305.00",
                             credit="$400.00", section="A. Origination Charges")
    assert [(x["estimate"], x["final"], x.get("lender_paid")) for x in lines] == [
        ("405.00", "305.00", None), ("", "", "100.00")]
    assert "lender_paid_left_out" not in credits
    assert [x["estimate"] for x in lines].count("405.00") == 1


@pytest.mark.parametrize("name", ["01 Broker Compensation", "01 Loan Originator Fee"])
def test_a_broker_or_originator_fee_on_two_rows_is_still_left_out(name):
    lines, _, credits = pair(row(name, (BUYER, "$305.00")),
                             row("02 " + name[3:], (OTHERS - 25, "(L) $100.00")), buyer_total="$305.00",
                             section="A. Origination Charges")
    assert all("lender_paid" not in line for line in lines)
    assert credits["lender_paid_left_out"] == [name[3:]]


def test_an_unquoted_section_a_fee_on_two_rows_is_still_left_out():
    lines, _, credits = pair(row("01 Appraisal Fee", (BUYER, "$305.00")),
                             row("02 Appraisal Fee", (OTHERS - 25, "(L) $100.00")), buyer_total="$305.00",
                             quoted=False, section="A. Origination Charges")
    assert all("lender_paid" not in line for line in lines)
    assert credits["lender_paid_left_out"] == ["Appraisal Fee"]


def test_an_aggregate_adjustment_in_parentheses_is_negative():
    lines, known, _ = pair(row("01 Appraisal Fee", (BUYER, "$405.00")),
                           "02 Aggregate Adjustment ($123.45)", buyer_total="$281.55")
    assert known
    assert lines == [{"name": "Appraisal Fee", "estimate": "405.00", "final": "405.00", "kind": "no_shop"}]
    cd = form("Closing Disclosure", "LOAN ID # 700200300", "G. Initial Escrow Payment at Closing",
              "02 Aggregate Adjustment ($123.45)")
    for read_only in (False, True):
        fee, = standard_disclosure.parse(cd, read_only=read_only)["document"]["fees"]
        assert fee["label"] == "Aggregate Adjustment" and fee["amount_minor"] == -12345


@pytest.mark.parametrize("amount", ["($-123.45)", "-($123.45)", "($ 123.45)", "($123.45", "-$123.45", "- 123.45"])
def test_every_way_to_print_a_lowering_adjustment_is_negative(amount):
    cd = form("Closing Disclosure", "LOAN ID # 700200300", "G. Initial Escrow Payment at Closing",
              "02 Aggregate Adjustment " + amount)
    fee, = standard_disclosure.parse(cd)["document"]["fees"]
    assert (fee["label"], fee["amount_minor"]) == ("Aggregate Adjustment", -12345)


@pytest.mark.parametrize("tail", ["(", ")"])
def test_a_lone_parenthesis_is_not_a_negative_aggregate(tail):
    cd = form("Closing Disclosure", "LOAN ID # 700200300", "G. Initial Escrow Payment at Closing",
              "01 Homeowner's Insurance $200.00", "02 Aggregate Adjustment " + tail)
    fees = standard_disclosure.parse(cd)["document"]["fees"]
    assert not any(fee["label"] == "Aggregate Adjustment" and (fee["amount_minor"] or 0) < 0 for fee in fees)


def test_recording_fees_printed_with_mortgage_only_pair_with_the_estimate():
    le = form("Loan Estimate", "LOAN ID # 700200300", "- $500 in Lender Credits",
              "E. Taxes and Other Government Fees", "01 Recording Fees and Other Taxes $85.00")
    cd = form("Closing Disclosure", "LOAN ID # 700200300", [(300, "Borrower-Paid"), (430, "Seller-Paid"), (540, "Paid by")],
              "B. Services Borrower Did Not Shop For", "D. TOTAL LOAN COSTS (Borrower-Paid) $0.00",
              "E. Taxes and Other Government Fees", row("01 Recording Fees Mortgage: $85.00", (BUYER, "$85.00")),
              "I. TOTAL OTHER COSTS (Borrower-Paid) $85.00", "- $500.00 in Lender Credits")
    lines, known = bill_prefill.prefill(le, cd)
    assert known
    assert lines == [{"name": "Recording Fees and Other Taxes", "estimate": "85.00", "final": "85.00", "kind": "recording"}]
    for read_only in (False, True):
        fee, = standard_disclosure.parse(cd, read_only=read_only)["document"]["fees"]
        assert fee["label"] == "Recording Fees"


def test_another_fee_keeps_mortgage_in_its_name():
    lines, known, _ = pair(row("01 Courier Mortgage: Rush", (BUYER, "$50.00")), buyer_total="$50.00")
    assert known and any(line["name"] == "Courier Mortgage: Rush" for line in lines)
