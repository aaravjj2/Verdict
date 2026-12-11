"""Deterministic cross-document contradiction analysis.

Compares canonical fields extracted from disclosure artifacts and classifies what the
difference means. It never decides a financial outcome: the arbiter owns money and
tolerance results, and every item keeps its source artifact, version, page and field id.
"""

from __future__ import annotations

import re
from decimal import Decimal, InvalidOperation
from typing import Any

from ..canonical import sha256_bytes
from ..db import dumps
from . import artifacts, queries

KIND_LABEL = {"loan_estimate": "Loan Estimate", "closing_disclosure": "Closing Disclosure"}
# Canonical scalar pointers emitted by standard_disclosure extraction, with display kind.
CANONICAL: dict[str, tuple[str, str]] = {
    "/loan_amount_minor": ("Loan amount", "money"),
    "/note_rate_pct": ("Note rate", "rate"),
    "/loan_term_months": ("Loan term", "months"),
    "/apr_pct": ("APR", "rate"),
    "/finance_charge_minor": ("Finance charge", "money"),
    "/amount_financed_minor": ("Amount financed", "money"),
    "/cash_to_close_minor": ("Cash to close", "money"),
    "/estimated_cash_to_close_minor": ("Estimated cash to close", "money"),
    "/estimated_closing_costs_minor": ("Estimated closing costs", "money"),
    "/closing_costs_minor": ("Closing costs", "money"),
    "/lender_credits_minor": ("Lender credits", "money"),
    "/seller_credits_minor": ("Seller credits", "money"),
    "/principal_interest_payment_minor": ("Principal and interest", "money"),
    "/estimated_total_monthly_payment_minor": ("Total monthly payment", "money"),
    "/issue_date": ("Issue date", "date"),
    "/closing_date": ("Closing date", "date"),
}
# Values a disclosure of the same kind should keep stable across its own revisions.
EQUALITY_ACROSS_KINDS = ("/loan_amount_minor", "/note_rate_pct", "/loan_term_months")
REQUIRED_CD = ("/loan_amount_minor", "/note_rate_pct", "/loan_term_months", "/apr_pct",
               "/finance_charge_minor", "/cash_to_close_minor")
FEE_RE = re.compile(r"^/(loan_estimate|closing_disclosure)/fees/(\d+)/(amount_minor|label|fee_key)$")


def _canonical_pointer(pointer: str) -> str:
    """Normalize the JSON fixture and PDF extraction pointer shapes to one canonical key."""
    for prefix in ("/loan_estimate/disclosed", "/closing_disclosure/disclosed"):
        if pointer.startswith(prefix + "/"):
            return pointer[len(prefix):]
    return pointer


def _decimal(value: Any) -> Decimal | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        return Decimal(str(value).strip().replace(",", "").replace("$", "").replace("%", ""))
    except (InvalidOperation, ValueError):
        return None


def _same(kind: str, left: Any, right: Any) -> bool:
    if kind == "money" or kind == "months":
        a, b = _decimal(left), _decimal(right)
        return a is not None and b is not None and a == b
    if kind == "rate":
        a, b = _decimal(left), _decimal(right)
        return a is not None and b is not None and a == b
    return str(left).strip().lower() == str(right).strip().lower()


def _delta_minor(left: Any, right: Any) -> int | None:
    a, b = _decimal(left), _decimal(right)
    if a is None or b is None:
        return None
    return int(abs(a - b))


def _classify(kind: str, newest: dict[str, Any], previous: dict[str, Any],
              *, cross_document: bool = False) -> tuple[str, str, str]:
    """Return (classification, severity, resolution) for two samples of one canonical field."""
    if cross_document:
        delta = _delta_minor(newest["normalized_value"], previous["normalized_value"]) if kind == "money" else None
        high = (kind == "money" and (delta or 0) >= 10_000) or (
            kind == "rate" and abs(_decimal(newest["normalized_value"]) - _decimal(previous["normalized_value"])) >= Decimal("0.125"))
        return "POTENTIAL_DISCREPANCY", ("high" if high else "medium"), "NEEDS_REVIEW"
    if newest.get("extraction_status") != "extracted" or previous.get("extraction_status") != "extracted":
        return "AMBIGUOUS_EXTRACTION", "medium", "NEEDS_REVIEW"
    if (newest.get("applied_to_version") or 0) > (previous.get("applied_to_version") or 0) and newest.get("state") == "APPLIED":
        return "LEGITIMATE_REVISION", "none", "SUPERSEDED_REVISION"
    delta = _delta_minor(newest["normalized_value"], previous["normalized_value"]) if kind == "money" else None
    high = (kind == "money" and (delta or 0) >= 10_000) or kind == "date"
    if kind == "rate":
        a, b = _decimal(newest["normalized_value"]), _decimal(previous["normalized_value"])
        high = a is not None and b is not None and abs(a - b) >= Decimal("0.125")
    return "CONFIRMED_CONFLICT", ("high" if high else "medium"), "UNRESOLVED"


def _sample(doc: dict[str, Any], field: dict[str, Any], *, canonical: str, label: str) -> dict[str, Any]:
    item = doc["artifact"]
    return {
        "artifact_id": item["artifact_id"], "document_kind": item["kind"],
        "document_label": KIND_LABEL.get(item["kind"], item["kind"]),
        "applied_to_version": item.get("applied_to_version"), "state": item["state"],
        "sha256": item["sha256"], "received_at": item.get("received_at"),
        "page": field["source_region"].get("page"),
        "json_pointer": field["source_region"].get("json_pointer"),
        "field_id": field["field_id"], "canonical_field": canonical, "label": label,
        "raw_value": (field.get("display_text_escaped") or "")[:200],
        "normalized_value": field.get("normalized_value"),
        "extraction_status": field.get("extraction_status"),
        "review_status": field.get("review_status"),
    }


def _collect(conn, ctx, loan_id: str) -> list[dict[str, Any]]:
    docs = []
    for item in queries.loan_artifacts(conn, ctx.principal, loan_id)["items"]:
        if item["kind"] not in KIND_LABEL or item["state"] not in {"APPLIED", "EVIDENCE_ONLY"} or not item["field_count"]:
            continue
        evidence = artifacts.read_evidence(conn, ctx, item["artifact_id"])
        scalars, by_pointer = {}, {}
        for field in evidence["fields"]:
            pointer = field["source_region"].get("json_pointer") or ""
            by_pointer[pointer] = field
            canonical = _canonical_pointer(pointer)
            if canonical in CANONICAL:
                scalars[canonical] = field
        fees = {}
        for pointer in by_pointer:
            match = FEE_RE.match(pointer)
            if not match:
                continue
            base = pointer[: -len("/" + match.group(3))]
            amount = by_pointer.get(base + "/amount_minor")
            key = by_pointer.get(base + "/fee_key")
            label = by_pointer.get(base + "/label")
            identity = (key or {}).get("normalized_value") or (label or {}).get("normalized_value")
            if amount is not None and identity:
                fees[base] = {"identity": str(identity),
                              "label": str((label or {}).get("normalized_value") or identity), "field": amount}
        docs.append({"artifact": item, "scalars": scalars, "fees": fees})
    docs.sort(key=lambda d: (d["artifact"].get("applied_to_version") or 0, d["artifact"].get("received_at") or ""))
    return docs


def analyze(conn, ctx, loan_id: str) -> dict[str, Any]:
    docs = _collect(conn, ctx, loan_id)
    groups: dict[tuple[str, str], dict[str, Any]] = {}

    def add(kind: str, canonical: str, label: str, sample: dict[str, Any]) -> None:
        key = (kind, canonical)
        entry = groups.setdefault(key, {"kind": kind, "canonical": canonical, "label": label, "samples": []})
        entry["samples"].append(sample)

    for doc in docs:
        for pointer, field in doc["scalars"].items():
            entry = CANONICAL.get(pointer)
            if entry is None:
                continue
            label, value_kind = entry
            add(value_kind, pointer, label, _sample(doc, field, canonical=pointer, label=label))
        for base, fee in doc["fees"].items():
            add("money", "/fees/" + fee["identity"], "Fee · " + fee["label"],
                _sample(doc, fee["field"], canonical="/fees/" + fee["identity"], label=fee["label"]))

    items: list[dict[str, Any]] = []
    for (kind, canonical), group in sorted(groups.items()):
        samples = sorted(group["samples"], key=lambda s: (s.get("applied_to_version") or 0, s.get("received_at") or ""))
        if len(samples) < 2:
            continue
        newest, previous = samples[-1], samples[-2]
        if _same(kind, newest["normalized_value"], previous["normalized_value"]):
            continue
        cross = canonical in EQUALITY_ACROSS_KINDS and newest["document_kind"] != previous["document_kind"]
        classification, severity, resolution = _classify(kind, newest, previous, cross_document=cross)
        delta = _delta_minor(newest["normalized_value"], previous["normalized_value"]) if kind == "money" else None
        explanation = {
            "CONFIRMED_CONFLICT": "Two disclosures of the same kind disagree on this value.",
            "POTENTIAL_DISCREPANCY": ("The Loan Estimate and Closing Disclosure differ on a term that should stay stable; "
                                      "confirm whether a revised estimate exists." if cross else
                                      "The value differs between sources and needs review."),
            "LEGITIMATE_REVISION": "A later, applied revision supersedes the earlier value.",
            "AMBIGUOUS_EXTRACTION": "At least one extraction is not certain, so the difference is not confirmed.",
        }[classification]
        items.append({
            "conflict_id": "cf-" + sha256_bytes(dumps({"k": canonical, "a": newest["artifact_id"],
                                                       "b": previous["artifact_id"]}).encode())[:12],
            "canonical_field": canonical, "label": group["label"], "value_kind": kind,
            "classification": classification, "severity": severity, "resolution_status": resolution,
            "requires_human_review": classification in {"CONFIRMED_CONFLICT", "POTENTIAL_DISCREPANCY", "AMBIGUOUS_EXTRACTION"},
            "comparison_method": "cross_document_equality" if cross else "same_document_kind_revision",
            "financial_impact_minor": delta if kind == "money" else None,
            "explanation": explanation, "sources": [previous, newest],
        })

    # Missing required values on the newest applied Closing Disclosure.
    cd_docs = [d for d in docs if d["artifact"]["kind"] == "closing_disclosure" and d["artifact"]["state"] == "APPLIED"]
    if cd_docs:
        latest = cd_docs[-1]
        for pointer in REQUIRED_CD:
            field = latest["scalars"].get(pointer)
            if field is None:
                continue  # the extractor never claimed this pointer for this document shape
            if field.get("extraction_status") == "extracted" and field.get("normalized_value") is not None:
                continue
            label, kind = CANONICAL[pointer]
            items.append({
                "conflict_id": "cf-" + sha256_bytes(dumps({"m": pointer, "a": latest["artifact"]["artifact_id"]}).encode())[:12],
                "canonical_field": pointer, "label": label, "value_kind": kind,
                "classification": "MISSING_EVIDENCE", "severity": "medium", "resolution_status": "NEEDS_EVIDENCE",
                "requires_human_review": True, "comparison_method": "required_field_presence",
                "financial_impact_minor": None,
                "explanation": "The newest applied Closing Disclosure does not carry a verified value for this required term.",
                "sources": [] if field is None else [_sample(latest, field, canonical=pointer, label=label)],
            })

    summary = {
        "total": len(items),
        "confirmed_conflicts": sum(1 for i in items if i["classification"] == "CONFIRMED_CONFLICT"),
        "potential_discrepancies": sum(1 for i in items if i["classification"] == "POTENTIAL_DISCREPANCY"),
        "legitimate_revisions": sum(1 for i in items if i["classification"] == "LEGITIMATE_REVISION"),
        "ambiguous_extractions": sum(1 for i in items if i["classification"] == "AMBIGUOUS_EXTRACTION"),
        "missing_evidence": sum(1 for i in items if i["classification"] == "MISSING_EVIDENCE"),
        "requires_human_review": any(i["requires_human_review"] for i in items),
    }
    return {"loan_id": loan_id, "items": items, "summary": summary,
            "method": "deterministic comparison of extracted disclosure fields; no model judgment",
            "release_allowed": False}


__all__ = ["analyze", "CANONICAL", "REQUIRED_CD"]
