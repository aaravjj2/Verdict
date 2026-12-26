"""Check a person's own closing bill against the estimate they were given.

Stateless: nothing is read from or written to the database, and nothing is logged. The fee limits are
the arbiter's own (`reconcile_trid`); this module only turns what a person can tell from their two
forms into its inputs, adds the lender-credit rule, and words the answer.
"""

from __future__ import annotations

import re
from datetime import date, timedelta
from decimal import Decimal
from typing import Any

from ..arbiter.rules import reconcile_trid
from ..errors import Invalid

_ECFR = "https://www.ecfr.gov/current/title-12/chapter-X/part-1026"
RULE_URL = f"{_ECFR}/subpart-C/section-1026.19#p-1026.19(e)(3)"
CREDIT_URL = f"{_ECFR}/appendix-Supplement%20I%20to%20Part%201026"
MAX_LINES = 60
REFUND_DAYS = 60

# kind -> (tolerance category, provider choice, short name, explanation)
KINDS: dict[str, tuple[str, str, str, str]] = {
    "lender": ("ZERO", "NOT_SHOPPABLE", "Lender's own charge", "application, origination, underwriting, points"),
    "affiliate": ("ZERO", "NOT_SHOPPABLE", "Lender's affiliate or broker", "paid to a company the lender owns or is tied to, or to your mortgage broker"),
    "no_shop": ("ZERO", "NOT_SHOPPABLE", "Required, could not shop", "often the appraisal or credit report"),
    "transfer_tax": ("ZERO", "NOT_SHOPPABLE", "Transfer tax", "a tax on the sale or the loan changing hands"),
    "listed": ("TEN_PERCENT", "SHOPPED_FROM_LIST", "Could shop, used the list", "you used a company on the lender's list, or did not pick one"),
    "recording": ("TEN_PERCENT", "NOT_SHOPPABLE", "Recording fee", "what the county charges to record the deed or loan"),
    "own_choice": ("UNLIMITED", "BORROWER_SELECTED", "My own company", "you chose a company that was not on the lender's list"),
    "optional": ("UNLIMITED", "BORROWER_SELECTED", "Not required by lender", "such as owner's title insurance"),
    "prepaid": ("UNLIMITED", "NOT_SHOPPABLE", "Prepaid or escrow", "prepaid interest, homeowner's insurance, property tax, escrow deposit"),
}
# Commas only as thousands separators: "12,50" must not be read as 1250.
_DOLLARS = re.compile(r"([0-9]{1,9}|[0-9]{1,3}(,[0-9]{3}){1,2})(\.[0-9]{1,2})?")

CAVEATS = (
    "A lender may replace an estimate for certain reasons, such as a change you asked for or new facts about "
    "the loan. A revised Loan Estimate counts only if it was sent for such a reason and on time; if you got one, "
    "ask why, and use its figures only if the reason holds.",
    "Enter only charges you pay, not ones the seller pays.",
    "This covers the federal fee limits for most US home loans. It is not legal advice and it has not been "
    "reviewed by a lawyer.",
)


def to_minor(value: Any, name: str) -> int | None:
    """Dollars as a person types them ("$1,234.50") in whole cents; None when left empty."""
    if value is None:
        return None
    if not isinstance(value, str) or len(value) > 24:
        raise Invalid(f"{name} must be a dollar amount such as 1234.50")
    if not value.strip():
        return None
    text = value.strip().removeprefix("$").strip()
    if not _DOLLARS.fullmatch(text):
        raise Invalid(f"{name} must be a dollar amount such as 1234.50, not {value.strip()!r}")
    return int(Decimal(text.replace(",", "")) * 100)


def _credit(value: Any, name: str) -> int:
    """A lender credit, which the forms print as a negative: -$500 and ($500) are both $500 of credit."""
    if isinstance(value, str) and value.strip():
        value = value.strip()
        if value.startswith("(") and value.endswith(")"):
            value = value[1:-1]
        elif value.startswith(("-", "\u2212")):
            value = value[1:]
        if not value.strip():
            raise Invalid(f"{name} must be a dollar amount such as 1234.50")
    return to_minor(value, name) or 0


def dollars(minor: int) -> str:
    return f"${Decimal(minor) / 100:,.2f}"


def _lines(raw: list[dict[str, Any]]) -> list[dict[str, Any]]:
    if not raw:
        raise Invalid("add at least one fee")
    if len(raw) > MAX_LINES:
        raise Invalid(f"at most {MAX_LINES} fees can be checked at once")
    lines = []
    for number, item in enumerate(raw, 1):
        name = " ".join(str(item.get("name") or "").split())[:80] or f"Fee {number}"
        kind = item.get("kind")
        if kind not in KINDS:
            raise Invalid(f"{name}: choose what kind of fee it is ({', '.join(KINDS)})")
        estimate = to_minor(item.get("estimate"), f"{name}: estimate")
        final = to_minor(item.get("final"), f"{name}: final amount")
        if estimate is None and final is None:
            raise Invalid(f"{name}: enter the estimate, the final amount, or both")
        lines.append({"key": f"line{number}", "name": name, "kind": kind, "estimate": estimate, "final": final or 0})
    return lines


def _fee(line: dict[str, Any], amount: int) -> dict[str, Any]:
    category, choice, *_ = KINDS[line["kind"]]
    return {"fee_key": line["key"], "amount_minor": amount, "tolerance_category": category, "payer": "BORROWER",
            "provider_choice": choice, "finance_charge": False}


def check_bill(lines: list[dict[str, Any]], *, credit_estimate: Any = None, credit_final: Any = None,
               already_refunded: Any = None, closing_date: date | None = None) -> dict[str, Any]:
    rows = _lines(lines)
    credit_le = _credit(credit_estimate, "lender credit on the estimate")
    credit_cd = _credit(credit_final, "lender credit on the final bill")
    refunded = to_minor(already_refunded, "amount already refunded") or 0
    zero, ten, _ = reconcile_trid({"disclosures": {
        "le": {"fees": [_fee(r, r["estimate"]) for r in rows if r["estimate"] is not None]},
        # A service that did not happen is left out, so its estimate makes no room for other increases.
        "cd": {"fees": [_fee(r, r["final"]) for r in rows if r["final"]]},
    }}, {"ten_percent_tolerance": "0.10"})

    name_of = {r["key"]: r["name"] for r in rows}
    over = [{"name": name_of[x["fee_key"]], "estimate": dollars(x["baseline_minor"]), "final": dollars(x["actual_minor"]),
             "over": dollars(x["excess_minor"]), "over_minor": x["excess_minor"]}
            for x in zero.intermediates["lines"] if x["excess_minor"]]
    group = [r for r in rows if KINDS[r["kind"]][0] == "TEN_PERCENT" and r["final"]]
    t = ten.intermediates
    ten_percent = {
        "fees": [r["name"] for r in group],
        "estimate_total": dollars(t["baseline_total_minor"]), "final_total": dollars(t["actual_total_minor"]),
        "limit": dollars(int(Decimal(t["cap_minor_unrounded"]))),
        "over": dollars(t["excess_minor"]), "over_minor": t["excess_minor"],
        "left_out_not_charged": [name_of[k] for k in t["estimates_not_charged"]],
    } if group else None
    credit_short = max(credit_le - credit_cd, 0)
    total = zero.amount_minor + ten.amount_minor + credit_short
    owed = max(total - refunded, 0)
    if closing_date and (date.max - closing_date).days < REFUND_DAYS:
        raise Invalid("closing date is too late to calculate a refund deadline")
    deadline = (closing_date + timedelta(days=REFUND_DAYS)).isoformat() if closing_date else None

    reasons = [f"{x['name']} may not go up at all: estimated {x['estimate']}, charged {x['final']}, {x['over']} over."
               for x in over]
    if ten_percent and ten_percent["over_minor"]:
        reasons.append(f"Fees that may rise 10% together ({', '.join(ten_percent['fees'])}): estimated "
                       f"{ten_percent['estimate_total']}, so the limit is {ten_percent['limit']}; charged "
                       f"{ten_percent['final_total']}, {ten_percent['over']} over.")
    if credit_short:
        reasons.append(f"The lender credit fell from {dollars(credit_le)} to {dollars(credit_cd)}, "
                       f"{dollars(credit_short)} less than estimated.")
    if owed:
        answer = f"The charges go over the federal limits by {dollars(total)}" + (
            f"; after the {dollars(refunded)} already refunded, {dollars(owed)} is still owed." if refunded else ".")
    elif total:
        answer = f"The charges went {dollars(total)} over the limits, and the {dollars(refunded)} refund covers it."
    else:
        answer = "No fee limit is exceeded by the figures entered."

    letter = None
    if owed:
        when = f" by {deadline}" if deadline else ""
        letter = "\n".join([
            "Hello,", "",
            "I compared my Closing Disclosure with my Loan Estimate. These charges appear to exceed the limits "
            "in Regulation Z, 12 CFR 1026.19(e)(3):", "",
            *[f"- {r}" for r in reasons], "",
            *([f"I have already received {dollars(refunded)}, which I have taken off."] if refunded else []),
            f"By my figures {dollars(owed)} should be refunded. Under 12 CFR 1026.19(f)(2)(v) a refund is due "
            f"within {REFUND_DAYS} days of closing{when}, with a corrected Closing Disclosure.", "",
            "If a revised Loan Estimate or a changed circumstance explains any of these, please send me a copy "
            "and say which one.", "", "Thank you,",
        ])
    return {
        "answer": answer, "owed": dollars(owed), "owed_minor": owed, "over_limits_minor": total,
        "reasons": reasons, "no_increase_allowed": over, "ten_percent_group": ten_percent,
        "lender_credit_shortfall_minor": credit_short, "refund_deadline": deadline, "letter": letter,
        "sources": [{"title": "12 CFR 1026.19(e)(3): limits on closing costs", "url": RULE_URL},
                    {"title": "Official commentary, comment 19(e)(3)(i)-5: lender credits", "url": CREDIT_URL}],
        "caveats": list(CAVEATS), "stored": False, "legal_advice": False,
    }
