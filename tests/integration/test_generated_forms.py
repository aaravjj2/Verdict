"""Our own made-up forms, built so the right answer is known before reading them (tools/make_form_fixtures.cjs).

They are printed by a different PDF program from the regulator's samples, which encodes letters instead of writing them.
"""

import io

import pytest
from pypdf import PdfReader, PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from mortgage.db import ROOT
from mortgage.services import bill_check, bill_prefill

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
