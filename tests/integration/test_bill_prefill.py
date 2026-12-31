"""The public fee importer reads two PDFs in memory without opening a case."""

import io
import json
import subprocess
from concurrent.futures import ThreadPoolExecutor
from threading import Event

import pytest
from fastapi.testclient import TestClient

from mortgage.db import ROOT
from mortgage.services import artifacts, bill_check, bill_prefill
from tests.conftest import FIX
from tools.make_disclosure_pdf import build

URL = "/v1/public/bill-prefill"
FORMS = ROOT / "benchmark/source-documents/cfpb"


def pdf(kind, *, ref="SYN-PRIVATE-123", fees=None):
    if kind == "loan_estimate":
        body = json.loads((FIX / "scenario_a/loan.json").read_text())["disclosures"]["le"]
    else:
        body = json.loads((FIX / "scenario_a/closing_disclosure.json").read_text())[kind]
    if fees is not None:
        body["fees"] = [dict(body["fees"][0], **fields) for fields in fees]
    out = io.BytesIO()
    build({"artifact_kind": kind, "synthetic": True, "loan_external_ref": ref, kind: body}, out)
    return out.getvalue()


def upload(env, le, cd, **headers):
    return env.client.post(URL, content=le + cd, headers={
        "Content-Type": "application/octet-stream", "X-Estimate-Bytes": str(len(le)), **headers,
    })


def test_prefill_matches_keys_not_positions_and_never_checks_or_stores(env, monkeypatch, capfd):
    def unexpected(*args, **kwargs):
        pytest.fail("the importer must not read case data, store PDFs or run the bill checker")

    monkeypatch.setattr(env.db, "read", unexpected)
    monkeypatch.setattr(env.client.app.state.cp.store, "put", unexpected)
    monkeypatch.setattr("mortgage.services.bill_check.check_bill", unexpected)
    capfd.readouterr()
    result = upload(env, pdf("loan_estimate"), pdf("closing_disclosure"))
    assert result.status_code == 200
    assert result.headers["cache-control"] == "no-store"
    assert not "".join(capfd.readouterr())
    assert set(result.json()) == {"lines", "payers_known", "stored", "lender_credit_estimate", "lender_credit_final",
                                  "cure_in_credit"}
    assert result.json()["payers_known"] is True and result.json()["stored"] is False
    # These forms carry no credit, which is not the same as a printed $0.
    assert [result.json()[k] for k in ("lender_credit_estimate", "lender_credit_final", "cure_in_credit")] == [None, None, ""]
    assert "PRIVATE" not in result.text and "disclosed" not in result.text
    lines = result.json()["lines"]
    assert len(lines) == 8
    assert {"name": "Processing fee (new on CD)", "estimate": "", "final": "495.00", "kind": "lender"} in lines
    assert {"name": "Title – settlement agent fee", "estimate": "900.00", "final": "1080.00", "kind": "", "ask_provider": True} in lines
    assert {"name": "Underwriting fee", "estimate": "1150.68", "final": "1150.68", "kind": "lender"} in lines


def test_one_sided_fees_zero_cents_and_known_payers(env):
    le = pdf("loan_estimate", fees=[dict(fee_key="old", label="Old fee", amount_minor=0),
                                    dict(fee_key="other", label="Other", payer="SELLER")])
    cd = pdf("closing_disclosure", fees=[dict(fee_key="new", label="New fee", amount_minor=1, section="C"),
                                         dict(fee_key="other", label="Other", payer="LENDER")])
    assert upload(env, le, cd).json()["lines"] == [
        {"name": "Old fee", "estimate": "0.00", "final": "", "kind": "lender"},
        {"name": "New fee", "estimate": "", "final": "0.01", "kind": "", "ask_provider": True},
    ]


def test_standard_pdfs_pair_unique_section_names_and_abstain_on_unclear_amounts(env):
    response = upload(env, *( (FORMS / f"{kind}_fixed_rate_sample.pdf").read_bytes() for kind in ("le", "cd")))
    assert response.status_code == 200
    lines = response.json()["lines"]
    assert response.json()["payers_known"] is True
    assert {"name": "Credit Report Fee", "estimate": "30.00", "final": "29.80", "kind": "no_shop"} in lines
    assert {"name": "Title – Settlement Agent Fee", "estimate": "502.00", "final": "500.00", "kind": "", "ask_provider": True} in lines
    # Only the buyer's column: what the seller or anyone else paid is not the buyer's to claim back.
    assert any(row["name"].startswith("Home Inspection Fee") and row["final"] == "750.00" for row in lines)
    assert not any(row["name"].startswith(("Real Estate Commission", "Transfer Tax", "Home Warranty")) for row in lines)
    assert {"name": "Appraisal Fee", "estimate": "405.00", "final": "", "kind": "no_shop"} in lines  # paid by others
    # One fee under the two forms' own words for it, and the amount from the column, not the two it is made of.
    assert {"name": "Title – Lender’s Title Policy", "estimate": "535.00", "final": "500.00", "kind": "", "ask_provider": True} in lines
    assert {"name": "Recording Fees and Other Taxes", "estimate": "85.00", "final": "85.00", "kind": "recording"} in lines
    # Section H: the person says whether the lender required it. The form's own "(optional)" needs no question.
    assert [row["name"].split()[0] for row in lines if row.get("ask_required")] == ["HOA", "HOA", "Home"]
    # Page 1 reads "- $0 in Lender Credits" and Section J is empty: a printed zero, not a blank.
    assert response.json()["lender_credit_estimate"] == response.json()["lender_credit_final"] == "0.00"
    assert not any(row["name"] == "Aggregate Adjustment" for row in lines)
    assert "123456789" not in response.text and "borrower" not in response.text


def test_a_lender_credit_that_shrank_between_the_forms_is_owed(env):
    # The regulator's two samples share a made-up loan number: $500 of credit on one, $0 on the other.
    out = upload(env, (FORMS / "le_refinance_sample.pdf").read_bytes(), (FORMS / "cd_fixed_rate_sample.pdf").read_bytes()).json()
    assert (out["lender_credit_estimate"], out["lender_credit_final"]) == ("500.00", "0.00")
    checked = bill_check.check_bill([{"name": "Fee", "kind": "lender", "estimate": "1", "final": "1"}],
                                    credit_estimate=out["lender_credit_estimate"], credit_final=out["lender_credit_final"])
    assert checked["owed_minor"] == 50000


@pytest.mark.parametrize("label, kind", [("Recording Fees", "recording"), ("Recording Fees and Other Taxes", "")])
def test_one_recording_line_is_recording_fees_only_beside_a_final_line_of_recording_fees(env, label, kind):
    fee = dict(fee_key="r", section="E", label="Recording Fees and Other Taxes")
    le = pdf("loan_estimate", fees=[fee, dict(fee, fee_key="alone")])
    cd = pdf("closing_disclosure", fees=[dict(fee, label=label)])
    assert [row["kind"] for row in upload(env, le, cd).json()["lines"]] == [kind, ""]


def test_rejects_wrong_forms_different_loans_invalid_and_unreadable_pdfs(env, capfd):
    le, cd = pdf("loan_estimate"), pdf("closing_disclosure")
    capfd.readouterr()
    for left, right in [(cd, le), (le, le), (le, pdf("closing_disclosure", ref="SYN-OTHER")),
                        (le, pdf("closing_disclosure", fees=[dict(payer="PRIVATE")])),
                        (le, b"%PDF-1.4\nPRIVATE"), (le, (FORMS / "cd_blank_model.pdf").read_bytes())]:
        result = upload(env, left, right)
        assert result.status_code == 422
        assert result.headers["cache-control"] == "no-store"
        assert "PRIVATE" not in result.text and "lines" not in result.json()
    assert not "".join(capfd.readouterr())


def test_both_files_are_bounded_and_screened_before_starting_either_parser(env, monkeypatch):
    monkeypatch.setattr(artifacts, "_extract_pdf", lambda data, **kw: pytest.fail("started a parser"))
    good = b"%PDF-1.4"
    for bad in [b"", b"not PDF", b"%PDF-/Java#53cript", b"%PDF-/Launch", b"PK\x03\x04"]:
        assert upload(env, good, bad).status_code == 422
    huge = good + bytes(bill_prefill.MAX_BYTES + 1 - len(good))
    assert upload(env, huge, good).status_code == 413
    assert upload(env, good, huge).status_code == 413
    assert upload(env, good, good, **{"Content-Type": "application/json"}).status_code == 415
    assert upload(env, good, good, **{"X-Estimate-Bytes": "-1"}).status_code == 422
    # An absent or dishonest Content-Length must not bypass the streaming limit.
    for length in ({}, {"Content-Length": "16"}):
        result = env.client.post(URL, content=iter([good, huge]), headers={
            "Content-Type": "application/octet-stream", "X-Estimate-Bytes": str(len(good)), **length})
        assert result.status_code == 413


def test_timeout_and_busy_are_safe_and_release_the_parser(env, monkeypatch):
    started, finish = Event(), Event()
    extract = artifacts._extract_pdf

    def slow(data, **kw):
        if started.is_set():
            return extract(data, **kw)
        started.set()
        assert finish.wait(5)
        raise subprocess.TimeoutExpired("PRIVATE", 6)

    le, cd = pdf("loan_estimate"), pdf("closing_disclosure")
    with ThreadPoolExecutor(1) as pool, monkeypatch.context() as patch:
        patch.setattr(artifacts, "_extract_pdf", slow)
        pending = pool.submit(upload, env, le, cd)
        try:
            assert started.wait(5)
            busy = upload(env, le, cd)
            assert busy.status_code == 429 and busy.json()["code"] == "BUSY"
            with TestClient(env.client.app, client=("192.0.2.2", 50000)) as other:
                response = other.post(URL, content=le + cd, headers={
                    "Content-Type": "application/octet-stream", "X-Estimate-Bytes": str(len(le)),
                })
            assert response.status_code == 200
        finally:
            finish.set()
        response = pending.result()
        assert response.status_code == 504 and "PRIVATE" not in response.text
    assert upload(env, le, cd).status_code == 200
