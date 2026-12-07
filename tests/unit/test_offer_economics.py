"""Unit tests for deterministic mortgage offer economics."""

from __future__ import annotations

import sys
from decimal import Decimal
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from mortgage.services.offer_economics import (
    balance_after_months,
    break_even_months,
    cash_required_at_closing,
    compare_offers,
    interest_in_period,
    monthly_payment,
    offer_summary,
    total_interest,
    _cents,
)


def test_monthly_payment_known_values():
    """$400,000 at 7% for 360 months -> ~$2,661.21."""
    payment = monthly_payment(40000000, "7.000", 360)
    assert 266100 <= payment <= 266200, payment


def test_monthly_payment_zero_rate():
    """Zero rate -> principal / term."""
    payment = monthly_payment(12000000, "0", 360)
    assert payment == 33333, payment


def test_monthly_payment_rounds_to_cents():
    """Payment should be an integer number of cents."""
    payment = monthly_payment(10000000, "5.250", 360)
    assert isinstance(payment, int)


def test_total_interest():
    """Total interest = total payments - principal."""
    principal = 10000000
    payment = monthly_payment(principal, "5.000", 360)
    interest = total_interest(principal, payment, 360)
    assert interest == payment * 360 - principal


def test_balance_after_months():
    """Balance after full term should be 0."""
    principal = 10000000
    payment = monthly_payment(principal, "5.000", 360)
    balance = balance_after_months(principal, "5.000", 360, 360)
    assert balance == 0, balance

    """Balance after 0 months should be principal."""
    balance0 = balance_after_months(principal, "5.000", 360, 0)
    assert balance0 == principal


def test_balance_decreases():
    """Balance should decrease over time for amortizing loan."""
    principal = 10000000
    b1 = balance_after_months(principal, "5.000", 360, 12)
    b2 = balance_after_months(principal, "5.000", 360, 24)
    assert b2 < b1 < principal


def test_interest_in_period():
    """Interest in first month should be principal * rate / 12."""
    principal = 10000000
    rate = "5.000"
    first_month_interest = interest_in_period(principal, rate, 360, 0, 1)
    expected = _cents(Decimal(principal) * Decimal(rate) / Decimal(1200))
    assert first_month_interest == expected


def test_cash_required_at_closing():
    """Cash = down_payment + costs + points - credits."""
    result = cash_required_at_closing(
        principal_minor=40000000,
        upfront_costs_minor=500000,
        discount_points_pct="1.000",
        lender_credits_minor=200000,
        down_payment_minor=8000000,
    )
    # 40000000 * 1% = 400000 points
    # 8000000 + 500000 + 400000 - 200000 = 8700000
    assert result == 8700000, result


def test_offer_summary():
    """Complete summary includes all key figures."""
    result = offer_summary(
        principal_minor=40000000,
        note_rate_pct="6.500",
        term_months=360,
        upfront_costs_minor=500000,
        discount_points_pct="0.500",
        lender_credits_minor=100000,
        down_payment_minor=8000000,
        holding_period_months=60,
    )
    assert result["principal_minor"] == 40000000
    assert result["note_rate_pct"] == "6.500"
    assert result["monthly_payment_minor"] > 0
    assert result["total_interest_minor"] > 0
    assert result["cash_required_at_closing_minor"] > 0
    assert result["holding_period_months"] == 60
    assert result["remaining_principal_minor"] > 0
    assert result["interest_paid_in_period_minor"] > 0
    assert len(result["assumptions"]) > 0


def test_compare_offers():
    """Comparison highlights differences between offers."""
    summary_a = offer_summary(
        principal_minor=40000000, note_rate_pct="6.500", term_months=360,
        upfront_costs_minor=500000, discount_points_pct="0.000",
        lender_credits_minor=0, down_payment_minor=8000000,
    )
    summary_b = offer_summary(
        principal_minor=40000000, note_rate_pct="6.000", term_months=360,
        upfront_costs_minor=700000, discount_points_pct="1.000",
        lender_credits_minor=0, down_payment_minor=8000000,
    )
    comparison = compare_offers(summary_a, summary_b)
    assert "differences" in comparison
    assert "break_even_months" in comparison
    assert comparison["break_even_months"] is not None
    assert comparison["break_even_months"] > 0


def test_break_even_same_rate():
    """Same rate -> no break-even."""
    result = break_even_months(40000000, "5.000", "5.000", 360, 100000)
    assert result is None


def test_break_even_lower_rate_costs_nothing():
    """Lower rate with no extra upfront cost -> breaks even immediately."""
    result = break_even_months(40000000, "5.000", "6.000", 360, 0)
    assert result == 0
