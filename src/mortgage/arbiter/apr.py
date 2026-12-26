"""Regular-payment APR solver (equal monthly periods only).

This is the regular, equal-period subset of Regulation Z Appendix J — NOT a
general implementation. Odd first periods, irregular cash flows, ARMs,
construction loans and multiple advances are rejected as unsupported.

Solve for periodic rate i such that
    amount_financed = sum_{k=1..n} payment / (1 + i)^k
using bounded bisection in Decimal arithmetic. APR (percent) = 12 * i * 100.
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal, localcontext

PRECISION = 50
MAX_ITERATIONS = 400
# Stop when the bracket on the *monthly* rate is narrower than this.
CONVERGENCE = Decimal("1e-22")
UPPER_MONTHLY_RATE = Decimal("1")  # 100%/month is far outside any real mortgage


class AprInputError(ValueError):
    pass


@dataclass(frozen=True)
class AprResult:
    apr_pct: Decimal  # unrounded, percentage points
    periodic_rate: Decimal
    iterations: int
    converged: bool
    branch: str  # "bisection" | "zero_rate"
    residual_minor: Decimal  # PV(i) - amount_financed, in minor units

    def trace(self) -> dict[str, str | int | bool]:
        return {
            "method": "bounded_bisection_regular_monthly",
            "branch": self.branch,
            "iterations": self.iterations,
            "converged": self.converged,
            "periodic_rate": f"{self.periodic_rate:.20f}",
            "apr_pct_unrounded": f"{self.apr_pct:.10f}",
            "residual_minor": f"{self.residual_minor:.10f}",
            "precision_digits": PRECISION,
        }


def present_value(payment_minor: int, n: int, i: Decimal) -> Decimal:
    if i == 0:
        return Decimal(payment_minor) * n
    one_plus = Decimal(1) + i
    return Decimal(payment_minor) * (Decimal(1) - one_plus ** (-n)) / i


def level_payment(principal_minor: int, annual_rate_pct: Decimal, n_periods: int) -> Decimal:
    """The unrounded monthly payment that repays the principal at the note rate, in minor units."""
    with localcontext() as ctx:
        ctx.prec = PRECISION
        i = annual_rate_pct / 1200
        if i == 0:
            return Decimal(principal_minor) / n_periods
        return principal_minor * i / (1 - (1 + i) ** -n_periods)


def solve_regular_apr(
    amount_financed_minor: int,
    payment_minor: int,
    n_periods: int,
    periods_per_year: int = 12,
) -> AprResult:
    for name, v in (("amount_financed_minor", amount_financed_minor), ("payment_minor", payment_minor), ("n_periods", n_periods)):
        if isinstance(v, bool) or not isinstance(v, int):
            raise AprInputError(f"{name} must be an integer")
    if periods_per_year != 12:
        raise AprInputError("only monthly regular schedules are supported")
    if n_periods <= 0 or n_periods > 1200:
        raise AprInputError("n_periods must be in 1..1200")
    if payment_minor <= 0:
        raise AprInputError("payment must be positive")
    if amount_financed_minor <= 0:
        raise AprInputError("amount financed must be positive")

    with localcontext() as ctx:
        ctx.prec = PRECISION
        af = Decimal(amount_financed_minor)
        total = Decimal(payment_minor) * n_periods
        if total < af:
            # Payments do not repay the amount financed: negative rate. Reject.
            raise AprInputError("schedule implies a negative rate (payments < amount financed)")
        if total == af:
            return AprResult(Decimal(0), Decimal(0), 0, True, "zero_rate", Decimal(0))

        lo, hi = Decimal(0), UPPER_MONTHLY_RATE
        if present_value(payment_minor, n_periods, hi) > af:
            raise AprInputError("rate exceeds solver upper bound")
        iterations = 0
        # PV is strictly decreasing in i, so the root is bracketed in [lo, hi].
        while hi - lo > CONVERGENCE and iterations < MAX_ITERATIONS:
            mid = (lo + hi) / 2
            if present_value(payment_minor, n_periods, mid) > af:
                lo = mid
            else:
                hi = mid
            iterations += 1
        i = (lo + hi) / 2
        converged = hi - lo <= CONVERGENCE
        residual = present_value(payment_minor, n_periods, i) - af
        apr_pct = i * periods_per_year * 100
        return AprResult(apr_pct, i, iterations, converged, "bisection", residual)


def round_pct(value: Decimal, places: int = 4) -> Decimal:
    return value.quantize(Decimal(1).scaleb(-places), rounding=ROUND_HALF_UP)
