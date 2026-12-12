"""Deterministic contradiction classification over extracted disclosure fields."""

from __future__ import annotations

from mortgage.services import contradictions


def field(pointer: str, value, status: str = "extracted", page: int = 1, field_id: str | None = None) -> dict:
    return {
        "field_id": field_id or "fld-" + pointer.replace("/", "").replace("_", ""),
        "source_region": {"json_pointer": pointer, "page": page},
        "display_text_escaped": str(value),
        "normalized_value": value,
        "extraction_status": status,
        "review_status": "PENDING",
    }


def doc(kind: str, artifact_id: str, version: int, state: str, scalars: dict, fees: dict | None = None,
        received_at: str = "2026-01-01T00:00:00Z") -> dict:
    return {
        "artifact": {"artifact_id": artifact_id, "kind": kind, "state": state,
                     "applied_to_version": version, "sha256": "sha256:" + "a" * 64, "received_at": received_at},
        "scalars": scalars,
        "fees": fees or {},
    }


def analyze(monkeypatch, docs):
    monkeypatch.setattr(contradictions, "_collect", lambda conn, ctx, loan_id: docs)
    return contradictions.analyze(None, None, "loan-synthetic")


def test_pointer_shapes_normalize_to_one_canonical_key():
    assert contradictions._canonical_pointer("/closing_disclosure/disclosed/apr_pct") == "/apr_pct"
    assert contradictions._canonical_pointer("/loan_estimate/disclosed/apr_pct") == "/apr_pct"
    assert contradictions._canonical_pointer("/apr_pct") == "/apr_pct"


def test_same_revision_disagreement_is_a_confirmed_conflict(monkeypatch):
    out = analyze(monkeypatch, [
        doc("closing_disclosure", "art-1", 2, "APPLIED", {"/apr_pct": field("/closing_disclosure/disclosed/apr_pct", "7.1163")}),
        doc("closing_disclosure", "art-2", 2, "EVIDENCE_ONLY", {"/apr_pct": field("/closing_disclosure/disclosed/apr_pct", "7.9999")}),
    ])
    item = out["items"][0]
    assert item["classification"] == "CONFIRMED_CONFLICT" and item["severity"] == "high"
    assert item["requires_human_review"] is True
    assert [source["artifact_id"] for source in item["sources"]] == ["art-1", "art-2"]
    assert item["sources"][1]["json_pointer"].endswith("/disclosed/apr_pct")
    assert out["release_allowed"] is False


def test_applied_later_revision_is_a_legitimate_change(monkeypatch):
    out = analyze(monkeypatch, [
        doc("closing_disclosure", "art-1", 2, "APPLIED", {"/finance_charge_minor": field("/closing_disclosure/disclosed/finance_charge_minor", 56268628)}),
        doc("closing_disclosure", "art-2", 3, "APPLIED", {"/finance_charge_minor": field("/closing_disclosure/disclosed/finance_charge_minor", 56268600)}),
    ])
    item = out["items"][0]
    assert item["classification"] == "LEGITIMATE_REVISION" and item["resolution_status"] == "SUPERSEDED_REVISION"
    assert item["requires_human_review"] is False


def test_fee_key_identity_and_exact_cents(monkeypatch):
    out = analyze(monkeypatch, [
        doc("closing_disclosure", "art-1", 2, "APPLIED", {},
            fees={"/closing_disclosure/fees/0": {"identity": "origination_fee", "label": "Origination fee",
                                                 "field": field("/closing_disclosure/fees/0/amount_minor", 350000)}}),
        doc("closing_disclosure", "art-2", 2, "EVIDENCE_ONLY", {},
            fees={"/closing_disclosure/fees/0": {"identity": "origination_fee", "label": "Origination fee",
                                                 "field": field("/closing_disclosure/fees/0/amount_minor", 372000)}}),
    ])
    item = next(i for i in out["items"] if i["canonical_field"] == "/fees/origination_fee")
    assert item["financial_impact_minor"] == 22000 and item["severity"] == "high"
    assert item["label"] == "Fee · Origination fee"


def test_matching_values_produce_no_conflict(monkeypatch):
    same = {"/loan_amount_minor": field("/loan_amount_minor", 40000000)}
    out = analyze(monkeypatch, [
        doc("loan_estimate", "art-1", 1, "APPLIED", same),
        doc("closing_disclosure", "art-2", 2, "APPLIED", same),
    ])
    assert out["items"] == [] and out["summary"]["total"] == 0


def test_cross_document_term_difference_is_a_potential_discrepancy(monkeypatch):
    out = analyze(monkeypatch, [
        doc("loan_estimate", "art-1", 1, "APPLIED", {"/loan_amount_minor": field("/loan_amount_minor", 40000000)}),
        doc("closing_disclosure", "art-2", 2, "APPLIED", {"/loan_amount_minor": field("/loan_amount_minor", 40100000)}),
    ])
    item = out["items"][0]
    assert item["classification"] == "POTENTIAL_DISCREPANCY"
    assert item["comparison_method"] == "cross_document_equality"
    assert item["financial_impact_minor"] == 100000


def test_uncertain_extraction_is_ambiguous_not_confirmed(monkeypatch):
    out = analyze(monkeypatch, [
        doc("closing_disclosure", "art-1", 2, "APPLIED", {"/apr_pct": field("/apr_pct", "7.1", status="ambiguous")}),
        doc("closing_disclosure", "art-2", 2, "EVIDENCE_ONLY", {"/apr_pct": field("/apr_pct", "7.9")}),
    ])
    assert out["items"][0]["classification"] == "AMBIGUOUS_EXTRACTION"
    assert out["items"][0]["requires_human_review"] is True


def test_missing_required_value_is_reported_only_when_extractor_expects_it(monkeypatch):
    out = analyze(monkeypatch, [
        doc("closing_disclosure", "art-1", 2, "APPLIED", {
            "/apr_pct": field("/apr_pct", None, status="missing"),
            "/finance_charge_minor": field("/finance_charge_minor", 56268628),
        }),
    ])
    labels = [i["label"] for i in out["items"] if i["classification"] == "MISSING_EVIDENCE"]
    assert labels == ["APR"]
    assert all(i["sources"] for i in out["items"])


def test_ordinary_estimate_to_close_changes_are_not_same_kind_conflicts(monkeypatch):
    def disclosure(kind, value):
        return doc(kind, "art-" + kind, None, "EVIDENCE_ONLY", {
            "/issue_date": field("/issue_date", f"2026-10-{value}"),
            "/apr_pct": field("/apr_pct", f"7.{value}"),
        }, fees={"fee": {"identity": "title", "label": "Title", "field": field("/amount_minor", value)}})

    estimate = disclosure("loan_estimate", 10)
    close = disclosure("closing_disclosure", 12)
    assert analyze(monkeypatch, [estimate, close])["items"] == []
    second = disclosure("loan_estimate", 13)
    second["artifact"].update(artifact_id="revised", received_at="2026-02-01T00:00:00Z")
    out = analyze(monkeypatch, [estimate, close, second])
    assert out["summary"]["confirmed_conflicts"] == 3
    for item in out["items"]:
        assert [source["artifact_id"] for source in item["sources"]] == ["art-loan_estimate", "revised"]


def test_term_change_compares_same_kind_and_latest_pair(monkeypatch):
    out = analyze(monkeypatch, [
        doc("loan_estimate", "estimate", None, "EVIDENCE_ONLY", {"/note_rate_pct": field("/note_rate_pct", "7")}),
        doc("closing_disclosure", "closing-a", 2, "APPLIED", {"/note_rate_pct": field("/note_rate_pct", "7")}),
        doc("closing_disclosure", "closing-b", 3, "APPLIED", {"/note_rate_pct": field("/note_rate_pct", "7.125")}),
    ])
    assert {i["classification"] for i in out["items"]} == {"LEGITIMATE_REVISION", "POTENTIAL_DISCREPANCY"}
    assert all(i["sources"][-1]["artifact_id"] == "closing-b" for i in out["items"])


def test_uncertain_terms_never_create_a_financial_impact(monkeypatch):
    out = analyze(monkeypatch, [
        doc("loan_estimate", "estimate", None, "EVIDENCE_ONLY", {
            "/note_rate_pct": field("/note_rate_pct", None, status="missing"),
            "/loan_amount_minor": field("/loan_amount_minor", 20000000, status="ambiguous"),
            "/apr_pct": field("/apr_pct", None, status="missing"),
        }),
        doc("closing_disclosure", "closing", 2, "APPLIED", {
            "/note_rate_pct": field("/note_rate_pct", "7.125"),
            "/loan_amount_minor": field("/loan_amount_minor", 40000000, status="confirmed"),
        }),
    ])
    assert out["summary"]["ambiguous_extractions"] == 2
    assert out["summary"]["missing_evidence"] == 0
    assert all(i["financial_impact_minor"] is None for i in out["items"])


def test_unapplied_copy_is_not_superseded_by_unrelated_version(monkeypatch):
    out = analyze(monkeypatch, [
        doc("closing_disclosure", "copy", None, "EVIDENCE_ONLY", {"/apr_pct": field("/apr_pct", "7.21")}),
        doc("closing_disclosure", "closing", 2, "APPLIED", {"/apr_pct": field("/apr_pct", "7.26")}),
    ])
    assert out["items"][0]["classification"] == "CONFIRMED_CONFLICT"


def test_repeated_fee_label_in_one_document_never_conflicts_with_itself(monkeypatch):
    out = analyze(monkeypatch, [
        doc("loan_estimate", "estimate", None, "EVIDENCE_ONLY", {},
            fees={str(i): {"identity": "Title", "label": "Title", "field": field("/amount_minor", i)}
                  for i in (100, 200)}),
    ])
    assert out["items"] == []
