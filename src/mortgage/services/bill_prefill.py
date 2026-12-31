"""Read two disclosures into editable bill rows, without opening a case."""

from collections import Counter

from ..arbiter.types import normalize_disclosure
from . import artifacts, bill_check
from .standard_disclosure import MAX_READ_ONLY_BYTES as MAX_BYTES


class Problem(ValueError):
    """Why a form could not be read, when the person can fix it: ``password`` or ``scan``."""


def _fees(data: bytes, kind: str):
    read = artifacts._extract_pdf(data, read_only=True)
    if read.get("problem"):
        raise Problem(read["problem"])
    doc = read.get("document")
    if not doc or doc["artifact_kind"] != kind or not doc.get("loan_external_ref"):
        raise ValueError
    fees = normalize_disclosure(doc[kind])["fees"] if doc["synthetic"] else doc["fees"]
    if not fees:
        raise ValueError
    rows = []
    for fee in fees:
        if fee["payer"] not in (None, "BORROWER") or (fee["amount_minor"] or 0) < 0:
            continue
        label = " ".join(fee["label"].split())
        if label.casefold() == "aggregate adjustment":
            continue
        if not label or len(label) > 512 or len(rows) >= bill_check.MAX_LINES:
            raise ValueError
        key = fee.get("fee_key") or _same_fee(artifacts.fee_name(fee["section"], label))
        rows.append((key, fee))
    # Only the standard reader's flat values: its field list also carries names, which must not leave here.
    said = {} if doc["synthetic"] else {f["json_pointer"]: _amount({"amount_minor": f["normalized_value"],
            "extraction_status": f["extraction_status"]}) for f in read["fields"]
            if f["json_pointer"] in ("/lender_credits_minor", "/cure_in_credit_minor")}
    return (doc["synthetic"], doc["loan_external_ref"]), rows, said


def _same_fee(name):
    """The two forms' own words for one thing: title insurance is the title policy, and recording fees are
    printed with or without "and other taxes"."""
    if not name:
        return name
    if "title" in name:
        name = name.replace("insurance", "policy")
    return name.replace("recording fees and other taxes", "recording fees")


def _amount(fee):
    if fee is None:
        return ""
    cents = fee["amount_minor"]
    if cents is None or fee.get("extraction_status", "extracted") != "extracted" or cents >= 100_000_000_000:
        return None
    return f"{cents // 100}.{cents % 100:02d}"


def _kind(le, cd):
    section = (le or cd)["section"]
    if cd and cd["section"] != section:
        return ""
    if section == "A":  # origination charges are the lender's own
        return "lender"
    # Section H can hold a fee the lender did require, so only the form's own "(optional)" says it is not.
    if section == "H" and "(optional)" in (le or cd)["label"].lower():
        return "optional"
    # CD section B says "did not shop". Only the estimate says "could not shop".
    if section == "B" and le:
        return "no_shop"
    if section in ("F", "G"):
        return "prepaid"
    if section == "E":
        name = artifacts.fee_name(section, (le or cd)["label"])
        if name in ("E:transfer tax", "E:transfer taxes"):
            return "transfer_tax"
        # The estimate has one line for both. A final line of recording fees alone can only understate a refund.
        if name in ("E:recording fee", "E:recording fees") or (
                name == "E:recording fees and other taxes" and cd
                and " ".join(cd["label"].split()) == "Recording Fees"):
            return "recording"
    return ""


def _line(le, cd):
    line = {"name": " ".join((le or cd)["label"].split())[:80], "estimate": _amount(le),
            "final": _amount(cd), "kind": _kind(le, cd)}
    # Section C is "services you can shop for": only the person knows whether they used the lender's list.
    if not line["kind"] and (cd or le)["section"] == "C":
        line["ask_provider"] = True
    # Section H can hold a fee the lender required, so the person is asked about these too.
    if not line["kind"] and {fee["section"] for fee in (le, cd) if fee} == {"H"}:
        line["ask_required"] = True
    return line


def prefill(estimate: bytes, final: bytes, credits: dict | None = None) -> tuple[list[dict], bool]:
    """The fee rows, and whether the reader could tell who paid every fee on the Closing Disclosure.

    ``credits`` is filled with the lender credits: an amount, ``None`` if it needs review, or ``""`` if the
    Closing Disclosure states no refund inside its credit.
    """
    for data in (estimate, final):
        artifacts.screen(data, "application/pdf", MAX_BYTES, read_only=True)
    first, le, le_said = _fees(estimate, "loan_estimate")
    second, cd, cd_said = _fees(final, "closing_disclosure")
    if first != second:
        raise ValueError

    # Keep every occurrence of a repeated name separate, even if the amounts agree.
    left, right = (Counter(key for key, _ in rows) for rows in (le, cd))
    matches = {key: fee for key, fee in cd if key and left[key] == right[key] == 1}
    lines = [_line(fee, matches.get(key)) for key, fee in le]
    lines.extend(_line(None, fee) for key, fee in cd if key not in matches)
    if not 1 <= len(lines) <= bill_check.MAX_LINES:
        raise ValueError
    if credits is not None:
        estimated, given = (said.get("/lender_credits_minor") for said in (le_said, cd_said))
        cure = cd_said.get("/cure_in_credit_minor", "")
        # A refund below zero, or larger than the credit it sits in, was misread.
        if cure and (given is None or not 0 <= float(cure) <= float(given)):
            cure = None
        credits.update(lender_credit_estimate=estimated, lender_credit_final=given, cure_in_credit=cure)
    return lines, all(fee["payer"] is not None for _, fee in cd)
