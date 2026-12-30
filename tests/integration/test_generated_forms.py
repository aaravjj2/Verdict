"""Our own made-up forms, built so the right answer is known before reading them (tools/make_form_fixtures.cjs).

They are printed by a different PDF program from the regulator's samples, which encodes letters instead of writing them.
"""

import pytest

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
