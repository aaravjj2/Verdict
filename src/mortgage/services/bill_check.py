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
from ..db import clock
from ..errors import Invalid

_ECFR = "https://www.ecfr.gov/current/title-12/chapter-X/part-1026"
RULE_URL = f"{_ECFR}/subpart-C/section-1026.19"
CREDIT_URL = f"{_ECFR}/appendix-Supplement%20I%20to%20Part%201026"
MAX_LINES = 60
REFUND_DAYS = 60
TRANSACTIONS = {
    "closed_end": "Personal mortgage on real estate or a co-op",
    "heloc": "Home equity line of credit (HELOC)",
    "reverse": "Reverse mortgage",
    "cash": "Cash purchase without a loan",
    "business": "Business loan or a home you only rent out",
    "personal_property": "Loan on personal property only (except a co-op)",
}

# kind -> (tolerance category, provider choice, short name, explanation)
KINDS: dict[str, tuple[str, str, str, str]] = {
    "lender": ("ZERO", "NOT_SHOPPABLE", "Lender's own charge", "application, origination, underwriting, points, rate lock or extension"),
    "affiliate": ("ZERO", "NOT_SHOPPABLE", "Lender's affiliate or broker", "paid to a company the lender owns or is tied to, or to your mortgage broker"),
    "no_shop": ("ZERO", "NOT_SHOPPABLE", "Required, could not shop", "often the appraisal, credit report, upfront mortgage insurance or VA or USDA funding fee"),
    "transfer_tax": ("ZERO", "NOT_SHOPPABLE", "Transfer tax", "a state or local tax on the sale price or the loan amount, such as a mortgage registration tax"),
    "listed": ("TEN_PERCENT", "SHOPPED_FROM_LIST", "Could shop, used the list", "you used an independent company on the list, did not pick one or got no list"),
    "recording": ("TEN_PERCENT", "NOT_SHOPPABLE", "Recording fee", "what the county charges to record the deed or loan"),
    "own_choice": ("UNLIMITED", "BORROWER_SELECTED", "My own company", "you chose a company that was not on the lender's list"),
    "optional": ("UNLIMITED", "BORROWER_SELECTED", "Not required by lender", "such as owner's title insurance"),
    "prepaid": ("UNLIMITED", "NOT_SHOPPABLE", "Prepaid or escrow", "prepaid interest, homeowner's insurance or an escrow deposit, not upfront mortgage insurance"),
    "property_tax": ("UNLIMITED", "NOT_SHOPPABLE", "Property tax", "tax on the property itself, outside escrow"),
}
# Commas only as thousands separators: "12,50" must not be read as 1250.
_DOLLARS = re.compile(r"([0-9]{1,9}|[0-9]{1,3}(,[0-9]{3}){1,2})(\.[0-9]{1,2})?")

_PREPAID_MI = re.compile(r"mortgage insurance(?: premium|.*\bmonths?\b)", re.I)
_ESCROW = re.compile(r"(?<!non-)(?<!non )\b(?:escrow|impound|reserve)|per month", re.I)

CAVEATS = (
    "The forms can round amounts to whole dollars. Ask for the unrounded figures and check again, especially for small differences.",
    "Use a revised estimate only for charges affected by an allowed change, such as a request you made or a rate lock. "
    "Ask what changed and whether the lender sent the revision on time.",
    "Even costs without a fixed cap must use the best information reasonably available at the time. "
    "Ask about missing or unusually low estimates. This check cannot judge what the lender knew.",
    "Include all fees in the 10% group and all amounts the lender paid for you. Leave out seller payments.",
    "This checks federal fee limits only. It is not legal advice and has not been reviewed by a lawyer.",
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
    """A credit or refund, which the forms print as a negative: -$500 and ($500) are both $500."""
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
    if len(raw) > MAX_LINES:
        raise Invalid(f"at most {MAX_LINES} fees can be checked at once")
    lines = []
    for number, item in enumerate(raw, 1):
        name = " ".join(str(item.get("name") or "").split())[:80] or f"Fee {number}"
        kind = item.get("kind")
        if kind not in KINDS:
            raise Invalid(f"{name}: choose what kind of fee it is ({', '.join(KINDS)})")
        estimate = to_minor(item.get("estimate"), f"{name}: estimate")
        final = to_minor(item.get("final"), f"{name}: your final amount")
        lender_paid = to_minor(item.get("lender_paid"), f"{name}: amount the lender paid") or 0
        if estimate is None and final is None and not lender_paid:
            raise Invalid(f"{name}: enter the estimate, your final amount or what the lender paid")
        lines.append({"key": f"line{number}", "name": name, "kind": kind, "estimate": estimate,
                      "final": final, "lender_paid": lender_paid})
    return lines


def _fee(line: dict[str, Any], amount: int) -> dict[str, Any]:
    category, choice, *_ = KINDS[line["kind"]]
    if line["kind"] == "property_tax" and not line["estimate"]:  # left out, or written as $0
        category = "ZERO"  # Comment 19(e)(3)(iii)-3 applies the general rule to omitted property taxes.
    return {"fee_key": line["key"], "amount_minor": amount, "tolerance_category": category, "payer": "BORROWER",
            "provider_choice": choice, "finance_charge": False}


def check_bill(lines: list[dict[str, Any]], *, credit_estimate: Any = None, credit_final: Any = None,
               cure_in_credit: Any = None, already_refunded: Any = None, closing_date: date | None = None,
               transaction_type: str = "closed_end", today: date | None = None) -> dict[str, Any]:
    if transaction_type != "closed_end":
        raise Invalid("This check covers only closed-end US consumer loans secured by real property or a co-op unit, "
                      "excluding reverse mortgages.")
    rows = _lines(lines)
    credit_le = _credit(credit_estimate, "lender credit on the estimate")
    if not rows and credit_le <= 0:
        raise Invalid("Enter a fee or the lender credit on the Loan Estimate.")
    # A forgotten box must not become a refund of the whole credit. Fees the lender paid can be how it was given.
    if credit_le > 0 and not str("" if credit_final is None else credit_final).strip() and not any(r["lender_paid"] for r in rows):
        raise Invalid("Enter the lender credit on the Closing Disclosure too, or 0 if it shows none.")
    section_j = _credit(credit_final, "lender credit on the final bill")
    cure = _credit(cure_in_credit, "refund included in Section J")
    if cure > section_j:
        raise Invalid("The refund included in Section J cannot exceed the lender credits shown there.")
    refunded = _credit(already_refunded, "amount already refunded")
    # Comment 19(e)(3)(ii)-5 turns on performance. A zero borrower payment can still mean the work was done.
    performed = [r for r in rows if r["final"] is not None or r["lender_paid"]]

    def limits(with_lender_part=False):
        return reconcile_trid({"disclosures": {
            "le": {"fees": [_fee(r, r["estimate"]) for r in rows if r["estimate"] is not None]},
            "cd": {"fees": [_fee(r, (r["final"] or 0) + (r["lender_paid"] if with_lender_part else 0)) for r in performed]},
        }}, {"ten_percent_tolerance": "0.10"})

    zero, ten, _ = limits()

    name_of = {r["key"]: r["name"] for r in rows}
    over = [{"name": name_of[x["fee_key"]], "estimate": dollars(x["baseline_minor"]), "final": dollars(x["actual_minor"]),
             "over": dollars(x["excess_minor"]), "over_minor": x["excess_minor"]}
            for x in zero.intermediates["lines"] if x["excess_minor"]]
    group = [r for r in performed if KINDS[r["kind"]][0] == "TEN_PERCENT"]
    t = ten.intermediates
    ten_percent = {
        "fees": [r["name"] for r in group],
        "estimate_total": dollars(t["baseline_total_minor"]), "final_total": dollars(t["actual_total_minor"]),
        "limit": dollars(int(Decimal(t["cap_minor_unrounded"]))),
        "over": dollars(t["excess_minor"]), "over_minor": t["excess_minor"],
        "left_out_not_charged": [name_of[k] for k in t["estimates_not_charged"]],
    } if group else None
    # Comments 19(e)(3)(i)-6 and 38(h)(3)-2: count a marked refund once, after measuring the pre-refund gap.
    specific = sum(r["lender_paid"] for r in rows)
    credit_before_refund = section_j + specific - cure
    credit_short = max(credit_le - credit_before_refund, 0)
    total = zero.amount_minor + ten.amount_minor + credit_short
    owed = max(total - cure - refunded, 0)
    if closing_date and (date.max - closing_date).days < REFUND_DAYS:
        raise Invalid("closing date is too late to calculate a refund deadline")
    due = closing_date + timedelta(days=REFUND_DAYS) if closing_date and owed else None
    deadline = due.isoformat() if due else None
    # The last time zone on Earth, so a deadline is never called past while it is still that day where the buyer is.
    passed = bool(due) and due < (today or (clock.now() - timedelta(hours=12)).date())
    # A Loan Estimate shows whole dollars, so a whole-dollar figure may stand for up to 50 cents more (a credit: less).
    # That can hide 50 cents on each no-increase line over its limit, 55 cents (110% of 50) for each such estimate
    # in the 10% group and 50 cents of the one credit total, never more than each is actually over. A blank, zero
    # or an estimate with nonzero cents gets no allowance; "30.00" does, because the PDF prefill writes $30 that way.
    rounded = {r["key"] for r in rows if r["estimate"] and r["estimate"] % 100 == 0}
    hidden = sum(min(x["excess_minor"], 50) for x in zero.intermediates["lines"] if x["fee_key"] in rounded)
    hidden += min(t["excess_minor"], 55 * sum(r["key"] in rounded for r in group))
    hidden += min(credit_short, 50) if credit_le % 100 == 0 else 0
    maybe_rounding = 0 < owed <= hidden
    # Comment 19(e)(3)(i)-5: a lender may cover a rise by raising its credit. If it used promised credit instead, the
    # buyer still pays the rise. Comment 6 counts that payment as credit given, so this is a question, not a refund.
    covered = sum(x.amount_minor for x in limits(with_lender_part=True)[:2]) - zero.amount_minor - ten.amount_minor
    spent_twice = max(credit_le - credit_before_refund + covered, 0) - credit_short
    spent_twice -= max(cure + refunded - total, 0)  # a refund beyond the stated excess already answers this
    if spent_twice <= 55 * len(rounded) + (50 if credit_le % 100 == 0 else 0):  # rounding could explain it
        spent_twice = 0

    reasons = [f"{x['name']} went from {x['estimate']} to {x['final']}, {x['over']} above the no-increase limit."
               for x in over]
    if ten_percent and ten_percent["over_minor"]:
        reasons.append(f"The fees that may rise 10% together ({', '.join(ten_percent['fees'])}) were estimated at "
                       f"{ten_percent['estimate_total']}. The final total of {ten_percent['final_total']} is "
                       f"{ten_percent['over']} above the {ten_percent['limit']} limit.")
    if credit_short:
        reasons.append(f"Before refunds, lender credits totaled {dollars(credit_before_refund)}, "
                       f"{dollars(credit_short)} below the {dollars(credit_le)} estimate. "
                       f"Section J shows {dollars(section_j)} and the lender paid {dollars(specific)} toward specific fees.")
    if spent_twice:
        helped = ", ".join(r["name"] for r in rows if r["lender_paid"])
        reasons.append(f"A question for the lender: counting the {dollars(specific)} it paid toward {helped}, fees rose past "
                       f"the limits. Was that paid out of the {dollars(credit_le)} credit already promised? If so, another "
                       f"{dollars(spent_twice)} may be due. It is not counted in any refund stated here.")
    if cure:
        reasons.append(f"The {dollars(cure)} refund included in Section J counts once toward the excess.")
    if refunded:
        reasons.append(f"I have already received {dollars(refunded)} separately and deducted it here.")
    if owed:
        answer = f"Possible refund of {dollars(owed)}."
        if maybe_rounding:
            answer += " That is small enough to be rounding on the Loan Estimate: ask for the unrounded figures first."
    elif total:
        answer = f"Refunds already received cover the possible excess of {dollars(total)}."
    else:
        answer = "No fee limit is exceeded by the figures entered."

    letter = None
    if owed:
        day = f"{due:%B} {due.day}, {due.year}" if due else ""  # a person reads this; the field stays ISO
        when = f" (by {day})" if due and not passed else ""
        ended = f" Those {REFUND_DAYS} days ended on {day}. Please tell me what happened." if passed else ""
        revised = "If a revised estimate applies, please send a copy and explain what changed and when."
        timing = f"within {REFUND_DAYS} calendar days after consummation{when}.{ended}"
        if maybe_rounding:
            ask = [f"The difference of {dollars(owed)} is small enough to be rounding on the Loan Estimate, so please "
                   f"send me the unrounded figures first. {revised}", "",
                   "If they confirm an amount above the limit, please refund it and deliver or mail a corrected Closing "
                   f"Disclosure. Under 12 CFR 1026.19(f)(2)(v), both steps should happen {timing}"]
        else:
            rest = "the remaining " if cure or refunded else ""
            ask = [f"Please show me the unrounded amounts you used. {revised}", "",
                   f"If confirmed, please refund {rest}{dollars(owed)} and deliver or mail a corrected Closing "
                   f"Disclosure showing the refund. Under 12 CFR 1026.19(f)(2)(v), both steps should happen {timing}"]
        # The bracketed blanks are for the sender to fill. The page fills them in the browser; never add inputs here.
        letter = "\n".join([
            "To: [Lender]", "Loan number: [Loan number]", "Property address: [Property address]", "",
            "Hello,", "",
            "I compared my Closing Disclosure with my Loan Estimate. Please check these figures against "
            "the limits in Regulation Z, 12 CFR 1026.19(e)(3).", "",
            *[f"- {r}" for r in reasons], "",
            *ask, "", "Thank you,", "[Your name]",
        ])
    result = {
        "answer": answer, "owed": dollars(owed), "owed_minor": owed, "over_limits_minor": total,
        "reasons": reasons, "no_increase_allowed": over, "ten_percent_group": ten_percent,
        "lender_credit_shortfall_minor": credit_short, "refund_deadline": deadline, "letter": letter,
        "sources": [{"title": "Fee limits under 12 CFR 1026.19(e)(3)", "url": f"{RULE_URL}#p-1026.19(e)(3)"},
                    {"title": "Refunds under 12 CFR 1026.19(f)(2)(v)", "url": f"{RULE_URL}#p-1026.19(f)(2)(v)"},
                    {"title": "Official comments 19(e)(3)(i)-5 through 7 and 38(h)(3) on credits and rounding", "url": CREDIT_URL}],
        "caveats": list(CAVEATS), "stored": False, "legal_advice": False,
    }
    ask_about = [r["name"] for r in rows if r["kind"] == "prepaid" and (r["final"] or 0) > 0 and not r["estimate"]]
    # 19(e)(3)(iii) exempts property insurance premiums and escrow deposits. It does not name mortgage insurance paid ahead,
    # and no comment settles it, so a rise is a question for the lender, not a refund.
    premiums = [(r["name"], (r["final"] or 0) - r["estimate"]) for r in rows
                if r["kind"] == "prepaid" and r["estimate"] and _PREPAID_MI.search(r["name"]) and not _ESCROW.search(r["name"])]
    result["caveats"][:0] = [f"{name} rose {dollars(rise)}. The rule lets property insurance premiums rise but does not name mortgage "
                             "insurance. Ask the lender why it rose and which limit it applied. It is not counted in any refund stated here."
                             for name, rise in premiums if rise > 0]
    # These appear only when set, so every other answer keeps its shape.
    if passed:
        result["refund_deadline_passed"] = True
    if maybe_rounding:
        result["could_be_rounding"] = True
    if ask_about:
        result["ask_about"] = ask_about
    return result
