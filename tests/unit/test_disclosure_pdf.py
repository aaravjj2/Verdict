"""The synthetic text PDF format for both disclosure kinds.

The closing-disclosure header and pointer shape predate this batch and must not move; the loan
estimate gets its own explicit header and prefixes every pointer with its document kind.
"""

from pathlib import Path

from mortgage.services import artifacts
from mortgage.services.disclosure_pdf import parse

FIXTURES = Path(__file__).resolve().parents[2] / "fixtures" / "synthetic" / "demonstration"


def test_closing_disclosure_keeps_its_original_header_and_pointers():
    result = parse((FIXTURES / "closing_disclosure.pdf").read_bytes())
    document = result["document"]
    assert document["artifact_kind"] == "closing_disclosure"
    assert document["loan_external_ref"] == "SYN-DEMO-0001"
    assert result["regions"]["/closing_disclosure/fees/2/amount_minor"] == [1, "49500"]
    assert result["regions"]["/closing_disclosure/disclosed/apr_pct"] == [1, "7.1163"]
    assert not any(pointer.startswith("/loan_estimate/") for pointer in result["regions"])


def test_loan_estimate_uses_its_own_header_and_dynamic_prefix():
    result = parse((FIXTURES / "loan_estimate.pdf").read_bytes())
    document = result["document"]
    assert document["artifact_kind"] == "loan_estimate"
    assert document["loan_external_ref"] == "SYN-DEMO-0001"
    assert document["loan_estimate"]["revision"] == 1
    assert document["loan_estimate"]["disclosed"]["apr_pct"] == "7.1163"
    assert result["regions"]["/loan_estimate/fees/2/amount_minor"] == [1, "65000"]
    assert all(pointer == "/loan_external_ref" or pointer.startswith("/loan_estimate/")
               for pointer in result["regions"])


def test_a_refused_synthetic_header_never_falls_back_to_the_standard_parser(monkeypatch):
    calls = []

    def fake(parser_name, data):
        calls.append(parser_name)
        if parser_name == "disclosure_pdf.py":
            return {"reason": "missing or invalid fields", "rejected": True}
        return {"document": {"artifact_kind": "loan_estimate"}}

    monkeypatch.setattr(artifacts, "_run_parser", fake)
    assert artifacts._extract_pdf(b"malformed") == {"reason": "missing or invalid fields", "rejected": True}
    assert calls == ["disclosure_pdf.py"]
