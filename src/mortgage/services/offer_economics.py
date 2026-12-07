"""Deterministic mortgage offer economics for comparable fixed-rate offers.

All calculations use exact decimal arithmetic (integer minor units, Decimal
rates). Results are deterministic and reproducible. Nothing here is a
regulatory determination or a compliance approval.

Assumptions:
- Fully amortizing fixed-rate loan with equal monthly payments
- No balloon, no adjustable rate, no negative amortization
- Interest compounds monthly at note_rate / 12
- Upfront costs are paid at closing (not financed)
- Discount points reduce the note rate proportionally (simplified model)
- Lender credits offset upfront costs
- Holding period is in whole months
"""

from __future__ import annotations

from decimal import Decimal, ROUND_HALF_UP, localcontext
from typing import Any


def _cents(d: Decimal) -> int:
    return int(d.quantize(Decimal(1), rounding=ROUND_HALF_UP))


def monthly_payment(principal_minor: int, note_rate_pct: str, term_months: int) -> int:
    """Monthly principal & interest payment in minor units (cents).

    Standard amortizing loan formula:
      P = L * r * (1 + r)^n / ((1 + r)^n - 1)
    where r = note_rate / 1200 (percent to decimal, monthly).
    """
    if principal_minor <= 0 or term_months <= 0:
        raise ValueError("principal and term must be positive")
    rate = Decimal(note_rate_pct)
    if rate < 0:
        raise ValueError("rate must not be negative")
    if rate == 0:
        return principal_minor // term_months
    r = rate / Decimal(1200)  # monthly rate as decimal
    n = Decimal(term_months)
    with localcontext() as ctx:
        ctx.prec = 40
        factor = (1 + r) ** n
        payment = Decimal(principal_minor) * r * factor / (factor - 1)
    return _cents(payment)


def total_interest(principal_minor: int, payment_minor: int, term_months: int) -> int:
    """Total interest paid over the full term in minor units."""
    if payment_minor <= 0 or term_months <= 0:
        raise ValueError("payment and term must be positive")
    total = payment_minor * term_months
    interest = total - principal_minor
    return max(interest, 0)


def balance_after_months(
    principal_minor: int, note_rate_pct: str, term_months: int, months_elapsed: int
) -> int:
    """Remaining principal balance after a given number of months."""
    if months_elapsed < 0 or months_elapsed > term_months:
        raise ValueError("months_elapsed must be between 0 and term_months")
    if months_elapsed == 0:
        return principal_minor
    if months_elapsed == term_months:
        return 0
    payment = monthly_payment(principal_minor, note_rate_pct, term_months)
    rate = Decimal(note_rate_pct)
    if rate == 0:
        return max(principal_minor - payment * months_elapsed, 0)
    r = rate / Decimal(1200)
    n = Decimal(term_months)
    m = Decimal(months_elapsed)
    with localcontext() as ctx:
        ctx.prec = 40
        factor_n = (1 + r) ** n
        factor_m = (1 + r) ** m
        balance = Decimal(principal_minor) * factor_m - payment * (factor_m - 1) / r
    return max(_cents(balance), 0)


def interest_in_period(
    principal_minor: int, note_rate_pct: str, term_months: int, start_month: int, end_month: int
) -> int:
    """Interest paid between start_month and end_month (0-indexed, exclusive end)."""
    if start_month < 0 or end_month > term_months or start_month >= end_month:
        raise ValueError("invalid period")
    payment = monthly_payment(principal_minor, note_rate_pct, term_months)
    balance_start = balance_after_months(principal_minor, note_rate_pct, term_months, start_month)
    balance_end = balance_after_months(principal_minor, note_rate_pct, term_months, end_month)
    principal_paid = balance_start - balance_end
    total_paid = payment * (end_month - start_month)
    interest = total_paid - principal_paid
    return max(interest, 0)


def cash_required_at_closing(
    principal_minor: int,
    upfront_costs_minor: int,
    discount_points_pct: str,
    lender_credits_minor: int,
    down_payment_minor: int,
) -> int:
    """Total cash required at closing in minor units.

    = down_payment + upfront_costs + discount_points - lender_credits
    Discount points = discount_points_pct% of principal.
    """
    if discount_points_pct:
        points = Decimal(discount_points_pct) / Decimal(100) * Decimal(principal_minor)
        points_minor = _cents(points)
    else:
        points_minor = 0
    total = down_payment_minor + upfront_costs_minor + points_minor - lender_credits_minor
    return max(total, 0)


def break_even_months(
    principal_minor: int,
    note_rate_a_pct: str,
    note_rate_b_pct: str,
    term_months: int,
    upfront_cost_diff_minor: int,
) -> int | None:
    """Months until the lower-rate offer breaks even vs the higher-rate offer.

    Returns None if the lower rate never breaks even within the term.
    upfront_cost_diff_minor is how much more the lower-rate offer costs
    upfront (positive = lower rate costs more upfront).
    """
    rate_a = Decimal(note_rate_a_pct)
    rate_b = Decimal(note_rate_b_pct)
    if rate_a == rate_b:
        return None
    if rate_a < rate_b:
        payment_high = monthly_payment(principal_minor, note_rate_b_pct, term_months)
        payment_low = monthly_payment(principal_minor, note_rate_a_pct, term_months)
    else:
        payment_high = monthly_payment(principal_minor, note_rate_a_pct, term_months)
        payment_low = monthly_payment(principal_minor, note_rate_b_pct, term_months)
    monthly_savings = payment_high - payment_low
    if monthly_savings <= 0:
        return None
    if upfront_cost_diff_minor <= 0:
        return 0  # lower rate costs nothing extra upfront
    months_decimal = Decimal(upfront_cost_diff_minor) / Decimal(monthly_savings)
    return int(months_decimal) + (1 if months_decimal % 1 > 0 else 0)


def offer_summary(
    principal_minor: int,
    note_rate_pct: str,
    term_months: int,
    upfront_costs_minor: int,
    discount_points_pct: str,
    lender_credits_minor: int,
    down_payment_minor: int,
    holding_period_months: int | None = None,
) -> dict[str, Any]:
    """Complete economic summary for a single fixed-rate offer.

    Returns all key figures as integer minor units with Decimal rate strings.
    """
    payment = monthly_payment(principal_minor, note_rate_pct, term_months)
    total_interest_amount = total_interest(principal_minor, payment, term_months)
    total_paid = payment * term_months
    cash_at_closing = cash_required_at_closing(
        principal_minor, upfront_costs_minor, discount_points_pct,
        lender_credits_minor, down_payment_minor,
    )

    result: dict[str, Any] = {
        "principal_minor": principal_minor,
        "note_rate_pct": note_rate_pct,
        "term_months": term_months,
        "monthly_payment_minor": payment,
        "total_of_payments_minor": total_paid,
        "total_interest_minor": total_interest_amount,
        "upfront_costs_minor": upfront_costs_minor,
        "discount_points_pct": discount_points_pct,
        "lender_credits_minor": lender_credits_minor,
        "down_payment_minor": down_payment_minor,
        "cash_required_at_closing_minor": cash_at_closing,
        "assumptions": [
            "Fixed-rate, fully amortizing, equal monthly payments",
            "Interest compounds monthly at note_rate / 12",
            "Upfront costs paid at closing (not financed)",
            "Not a regulatory determination or compliance approval",
        ],
    }

    if holding_period_months is not None:
        if holding_period_months < 0 or holding_period_months > term_months:
            raise ValueError("holding period must be between 0 and term_months")
        balance = balance_after_months(
            principal_minor, note_rate_pct, term_months, holding_period_months
        )
        interest_period = interest_in_period(
            principal_minor, note_rate_pct, term_months, 0, holding_period_months
        )
        payments_made = payment * holding_period_months
        result["holding_period_months"] = holding_period_months
        result["remaining_principal_minor"] = balance
        result["interest_paid_in_period_minor"] = interest_period
        result["total_paid_in_period_minor"] = payments_made

    return result


def compare_offers(
    offer_a: dict[str, Any],
    offer_b: dict[str, Any],
) -> dict[str, Any]:
    """Compare two offer summaries and highlight differences.

    Returns a dict with per-offer figures and the differences between them.
    Does not determine which offer is 'better' — that depends on the user's
    priorities (lower payment vs lower total cost vs lower cash at closing).
    """
    keys = [
        "monthly_payment_minor", "total_of_payments_minor", "total_interest_minor",
        "cash_required_at_closing_minor",
    ]
    diffs: dict[str, dict[str, Any]] = {}
    for key in keys:
        a = offer_a.get(key, 0)
        b = offer_b.get(key, 0)
        diffs[key] = {
            "offer_a": a,
            "offer_b": b,
            "difference_minor": b - a,
            "difference_pct": (
                round((Decimal(b - a) / Decimal(a) * 100), 2)
                if a and a != 0 else None
            ),
        }

    # Break-even if rates differ
    rate_a = offer_a.get("note_rate_pct", "0")
    rate_b = offer_b.get("note_rate_pct", "0")
    upfront_diff = offer_b.get("cash_required_at_closing_minor", 0) - offer_a.get("cash_required_at_closing_minor", 0)
    be_months = None
    if rate_a != rate_b:
        be_months = break_even_months(
            offer_a["principal_minor"], rate_a, rate_b,
            offer_a["term_months"], upfront_diff,
        )

    return {
        "offer_a": {k: offer_a.get(k) for k in keys},
        "offer_b": {k: offer_b.get(k) for k in keys},
        "differences": diffs,
        "break_even_months": be_months,
        "note": "Differences are arithmetic only. Regulatory tolerance analysis requires the deterministic arbiter.",
    }
