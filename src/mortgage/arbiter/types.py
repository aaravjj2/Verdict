"""Typed inputs and outputs for the deterministic arbiter.

The arbiter is pure: no network, no database, no clock reads, no model calls.
All money is integer minor units (cents). Rates are `Decimal`, rendered as
strings at the boundary. Floats are never accepted.
"""

from __future__ import annotations

import re
from dataclasses import asdict, dataclass, field
from decimal import Decimal, InvalidOperation
from enum import StrEnum
from typing import Any


class Status(StrEnum):
    PASS = "PASS"
    FAIL = "FAIL"
    UNKNOWN = "UNKNOWN"
    NOT_APPLICABLE = "NOT_APPLICABLE"


class Severity(StrEnum):
    BLOCKING = "BLOCKING"
    REVIEW = "REVIEW"
    INFO = "INFO"


TOLERANCE_CATEGORIES = {"ZERO", "TEN_PERCENT", "UNLIMITED"}
PAYERS = {"BORROWER", "SELLER", "LENDER", "OTHER"}
PROVIDER_CHOICES = {"NOT_SHOPPABLE", "SHOPPED_FROM_LIST", "BORROWER_SELECTED"}
MAX_MINOR = 999_999_999_999  # the same limit the request schema sets on a typed amount


class InputError(ValueError):
    """Raised when typed input cannot be constructed; callers map to UNKNOWN."""


def require_minor(value: Any, name: str, *, allow_negative: bool = False) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise InputError(f"{name} must be an integer amount in minor units")
    if value < 0 and not allow_negative:
        raise InputError(f"{name} must not be negative")
    if abs(value) > MAX_MINOR:
        raise InputError(f"{name} is larger than any supported amount")
    return value


def require_decimal(value: Any, name: str) -> Decimal:
    if not isinstance(value, str):
        raise InputError(f"{name} must be a decimal string")
    try:
        d = Decimal(value)
    except InvalidOperation as exc:
        raise InputError(f"{name} is not a valid decimal") from exc
    if not d.is_finite():
        raise InputError(f"{name} must be finite")
    return d


def require_rate(value: Any, name: str) -> Decimal:
    """A yearly rate as the request schema accepts it: a typed rate and one read from a document obey one rule."""
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{1,3}(\.[0-9]{1,8})?", value):
        raise InputError(f"{name} must be a percentage such as 7.1288")
    return Decimal(value)


def section(parent: Any, key: Any) -> dict[str, Any]:
    """A named part of a case, or an empty one when it is missing or is not a group of fields."""
    value = parent.get(key) if isinstance(parent, dict) else None
    return value if isinstance(value, dict) else {}


def one_of(value: Any, allowed: set[str]) -> bool:
    return isinstance(value, str) and value in allowed


@dataclass(frozen=True)
class Fee:
    """One disclosed fee line. Unclassified attributes stay None (never guessed)."""

    fee_key: str
    amount_minor: int | None
    tolerance_category: str | None
    payer: str | None
    provider_choice: str | None
    finance_charge: bool | None
    section: str | None = None
    label: str | None = None

    @staticmethod
    def from_dict(d: dict[str, Any]) -> "Fee":
        if not isinstance(d, dict):
            raise InputError("a fee must be a group of fields")
        key = d.get("fee_key")
        if not isinstance(key, str) or not key:
            raise InputError("fee_key is required")
        amount = d.get("amount_minor")
        if amount is not None:
            amount = require_minor(amount, f"fee {key}.amount_minor")
        cat = d.get("tolerance_category")
        if cat is not None and not one_of(cat, TOLERANCE_CATEGORIES):
            raise InputError(f"fee {key}: unsupported tolerance_category {cat!r}")
        payer = d.get("payer")
        if payer is not None and not one_of(payer, PAYERS):
            raise InputError(f"fee {key}: unsupported payer {payer!r}")
        pc = d.get("provider_choice")
        if pc is not None and not one_of(pc, PROVIDER_CHOICES):
            raise InputError(f"fee {key}: unsupported provider_choice {pc!r}")
        fc = d.get("finance_charge")
        if fc is not None and not isinstance(fc, bool):
            raise InputError(f"fee {key}: finance_charge must be boolean or null")
        return Fee(key, amount, cat, payer, pc, fc, d.get("section"), d.get("label"))

    def missing_classification(self) -> list[str]:
        missing = []
        if self.amount_minor is None:
            missing.append("amount_minor")
        if self.tolerance_category is None:
            missing.append("tolerance_category")
        if self.payer is None:
            missing.append("payer")
        if self.provider_choice is None:
            missing.append("provider_choice")
        return missing


def normalize_disclosure(cd: Any) -> dict[str, Any]:
    if not isinstance(cd, dict) or not isinstance(cd.get("fees"), list) or not isinstance(cd.get("disclosed"), dict):
        raise InputError("disclosure requires fees and disclosed terms")
    fees = []
    for raw in cd["fees"]:
        if not isinstance(raw, dict) or any(
            raw.get(key) is not None and not isinstance(raw[key], str)
            for key in ("tolerance_category", "payer", "provider_choice", "label", "section")
        ):
            raise InputError("invalid fee field type")
        fees.append(asdict(Fee.from_dict(raw)))
    if len({fee["fee_key"] for fee in fees}) != len(fees):
        raise InputError("duplicate fee key")
    disclosed = {}
    for key in ("apr_pct", "finance_charge_minor", "amount_financed_minor"):
        value = cd["disclosed"].get(key)
        if value is not None:
            if key == "apr_pct":
                require_rate(value, key)
            else:
                require_minor(value, key)
            disclosed[key] = value
    result = {"fees": fees, "disclosed": disclosed}
    if cd.get("revision") is not None:
        result["revision"] = require_minor(cd["revision"], "revision")
    if isinstance(cd.get("issued_on"), str):
        result["issued_on"] = cd["issued_on"]
    return result


@dataclass(frozen=True)
class RuleResult:
    rule_id: str
    rule_version: str
    status: Status
    severity: Severity
    blocking: bool
    summary: str
    amount_minor: int | None = None
    applicability: dict[str, Any] = field(default_factory=dict)
    inputs: dict[str, Any] = field(default_factory=dict)
    intermediates: dict[str, Any] = field(default_factory=dict)
    evidence_refs: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "rule_id": self.rule_id,
            "rule_version": self.rule_version,
            "status": self.status.value,
            "severity": self.severity.value,
            "blocking": self.blocking,
            "summary": self.summary,
            "amount_minor": self.amount_minor,
            "applicability": self.applicability,
            "inputs": self.inputs,
            "intermediates": self.intermediates,
            "evidence_refs": list(self.evidence_refs),
        }


def unknown(rule_id: str, version: str, reason: str, *, refs: list[str] | None = None) -> RuleResult:
    """UNKNOWN is always blocking. UNKNOWN never becomes PASS."""
    return RuleResult(
        rule_id=rule_id,
        rule_version=version,
        status=Status.UNKNOWN,
        severity=Severity.BLOCKING,
        blocking=True,
        summary=reason,
        applicability={"applicable": None, "reason": reason},
        evidence_refs=refs or [],
    )
