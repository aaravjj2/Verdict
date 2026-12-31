"""Read two disclosures into editable bill rows, without opening a case."""

import re
from collections import Counter

from ..arbiter.types import normalize_disclosure
from . import artifacts, bill_check
from .standard_disclosure import MAX_READ_ONLY_BYTES as MAX_BYTES


class Problem(ValueError):
    """Why a form could not be read, when the person can fix it: ``password`` or ``scan``."""


def _name(label):
    return " ".join(label.split())[:80]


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
    rows, others = [], []
    for fee in fees:
        unmarked = fee.get("others_paid")
        dropped = ((fee["payer"] not in (None, "BORROWER") and "lender_paid_minor" not in fee)
                   or (fee["amount_minor"] or 0) < 0)
        if dropped and not unmarked:
            continue
        label = " ".join(fee["label"].split())
        if label.casefold() == "aggregate adjustment":
            continue
        if not label or len(label) > 512 or (not dropped and len(rows) >= bill_check.MAX_LINES):
            raise ValueError
        key = fee.get("fee_key") or _same_fee(artifacts.fee_name(fee["section"], label))
        if unmarked:
            others.append((key, fee))
        if not dropped:
            rows.append((key, fee))
    # Only the standard reader's flat values: its field list also carries names, which must not leave here.
    said = {} if doc["synthetic"] else {f["json_pointer"]: _amount({"amount_minor": f["normalized_value"],
            "extraction_status": f["extraction_status"]}) for f in read["fields"]
            if f["json_pointer"] in ("/lender_credits_minor", "/cure_in_credit_minor")}
    return (doc["synthetic"], doc["loan_external_ref"]), rows, said, others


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
    line = {"name": _name((le or cd)["label"]), "estimate": _amount(le),
            "final": "" if cd and cd["payer"] not in (None, "BORROWER") else _amount(cd), "kind": _kind(le, cd)}
    if cd and "lender_paid_minor" in cd:
        line["lender_paid"] = _amount({"amount_minor": cd["lender_paid_minor"]})
    # Section C is "services you can shop for": only the person knows whether they used the lender's list.
    if not line["kind"] and (cd or le)["section"] == "C":
        line["ask_provider"] = True
    # Section H can hold a fee the lender required, so the person is asked about these too.
    if not line["kind"] and {fee["section"] for fee in (le, cd) if fee} == {"H"}:
        line["ask_required"] = True
    return line


def _bought(fee):
    return fee["payer"] in (None, "BORROWER")


def _maybe_broker_pay(quoted, fee):
    """A lender also pays its own broker (comment 38(f)(1)-2), which is no credit to the buyer: in section A only
    a fee the buyer was quoted, and not named as that pay, can safely be the lender's credit."""
    return fee["section"] == "A" and (
        not quoted or bool(re.search("broker|originator|compensation", fee["label"], re.IGNORECASE)))


def prefill(estimate: bytes, final: bytes, credits: dict | None = None) -> tuple[list[dict], bool]:
    """The fee rows, and whether the reader could tell who paid every fee on the Closing Disclosure.

    ``credits`` is filled with the lender credits: an amount, ``None`` if it needs review, or ``""`` if the
    Closing Disclosure states no refund inside its credit. It also gets the fee names, when there are any, of
    amounts ``paid_by_others`` without the "(L)" mark and of lender payments ``lender_paid_left_out``.
    """
    for data in (estimate, final):
        artifacts.screen(data, "application/pdf", MAX_BYTES, read_only=True)
    first, le, le_said, _ = _fees(estimate, "loan_estimate")
    second, cd, cd_said, others = _fees(final, "closing_disclosure")
    if first != second:
        raise ValueError

    # Keep every occurrence of a repeated name separate, even if the amounts agree.
    # A row the buyer paid nothing of must not stop the buyer's own row of the same name from matching.
    own = {key for key, fee in cd if _bought(fee)}
    counted = [(key, fee) for key, fee in cd if _bought(fee) or key not in own]
    left, right = (Counter(key for key, _ in rows) for rows in (le, counted))
    matches = {key: fee for key, fee in counted if key and left[key] == right[key] == 1}
    pairs = [(fee, matches.get(key)) for key, fee in le]
    pairs.extend((None, fee) for key, fee in cd if matches.get(key) is not fee)
    named, left_out = [], []
    quotes = {key: fee for key, fee in le if key and left[key] == 1}
    asked = {id(fee): quotes.get(key) for key, fee in cd}
    for key, fee in others:
        quoted = quotes.get(key)
        (left_out if _maybe_broker_pay(quoted, fee) else named).append(_name((quoted or fee)["label"]))
    for i, (quoted, fee) in enumerate(pairs):
        # The lender's part can have its own row, beside the buyer's row that took the quote.
        if fee and "lender_paid_minor" in fee and _maybe_broker_pay(quoted or asked[id(fee)], fee):
            left_out.append(_name(fee["label"]))
            fee = {key: value for key, value in fee.items() if key != "lender_paid_minor"}
            pairs[i] = (quoted, None if fee["payer"] not in (None, "BORROWER") else fee)
    lines = [_line(*pair) for pair in pairs if any(pair)]
    if not 1 <= len(lines) <= bill_check.MAX_LINES:
        raise ValueError
    if credits is not None:
        estimated, given = (said.get("/lender_credits_minor") for said in (le_said, cd_said))
        cure = cd_said.get("/cure_in_credit_minor", "")
        # A refund below zero, or larger than the credit it sits in, was misread.
        if cure and (given is None or not 0 <= float(cure) <= float(given)):
            cure = None
        credits.update(lender_credit_estimate=estimated, lender_credit_final=given, cure_in_credit=cure)
        credits.update({key: names for key, names in (("paid_by_others", named), ("lender_paid_left_out", left_out))
                        if names})
    return lines, all(fee["payer"] is not None for _, fee in cd)
