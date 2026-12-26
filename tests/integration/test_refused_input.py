"""Refused uploads keep no bytes, and the transaction workspace refuses unbounded input."""

import base64
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace

import pytest
from fastapi.testclient import TestClient

from mortgage.api.app import create_app
from mortgage.db import Database, one
from tests.conftest import CLOSER

LOAN = "/v1/loans/loan-demo-001"


def _body(n: int) -> dict:
    data = f'{{"artifact_kind": "title_notice", "notes": "{n}"}}'.encode()
    return {"kind": "title_notice", "mime": "application/json", "filename": "n.json", "content_base64": base64.b64encode(data).decode()}


@pytest.mark.parametrize("backend", ["database", None])
def test_refused_uploads_store_nothing(env, backend):
    settings = replace(env.settings, artifact_store=backend, max_artifacts_per_tenant=1)
    db = Database(settings.database_url)
    client = TestClient(create_app(settings, db))

    def stored() -> int:
        if backend is None:
            return sum(path.is_file() for path in settings.artifact_dir.rglob("*"))
        with db.read() as conn:
            return one(conn, "SELECT COUNT(*) AS n FROM artifact_blob")["n"]

    session = client.post("/v1/demo/sessions").json()
    token = next(i["token"] for i in session["identities"] if i["role"] == "closer" and i.get("token"))
    headers = {"Authorization": f"Bearer {token}"}
    loan = client.post("/v1/loans", headers={**headers, "Idempotency-Key": "refused"}, json={
        "external_ref": "SYN-REFUSED", "terms": {"closing_date": "2026-12-20", "principal_minor": 40000000,
                                                 "note_rate_pct": "6.500", "payment_minor": 252853, "term_months": 360}})
    assert loan.status_code == 201, loan.text
    url = f"/v1/loans/{loan.json()['loan_id']}/artifacts"
    before = stored()

    assert client.post("/v1/loans/no-such-loan/artifacts", headers=headers, json=_body(0)).status_code == 404
    assert stored() == before
    # Two different documents race for the last quota slot: one is kept, the refused one leaves no bytes.
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda n: client.post(url, headers=headers, json=_body(n)), (1, 2)))
    assert sorted(r.status_code for r in results) == [202, 429], [r.text for r in results]
    assert stored() == before + 1
    accepted = next(n for n, r in zip((1, 2), results) if r.status_code == 202)
    again = client.post(url, headers=headers, json=_body(accepted))
    assert again.status_code == 202 and again.json()["duplicate"] is True, again.text
    assert stored() == before + 1
    db.engine.dispose()


OFFER = {"lender_name": "Acme Bank", "external_ref": "OFR-1", "note_rate_pct": "6.500", "principal_minor": 40000000,
         "term_months": 360, "monthly_payment_minor": 252827}
QUESTION = {"explanation": "x", "question_text": "y?"}


@pytest.mark.parametrize("path, body", [
    ("/offers", {**OFFER, "lender_name": "a" * 201}),
    ("/offers", {**OFFER, "note_rate_pct": "lots"}),
    ("/offers", {**OFFER, "apr_pct": "-1"}),
    ("/offers", {**OFFER, "principal_minor": 10**30}),
    ("/offers", {**OFFER, "monthly_payment_minor": -1}),
    ("/offers", {**OFFER, "total_interest_minor": 1_000_000_000_000}),
    ("/offers", {**OFFER, "term_months": 601}),
    ("/questions", {**QUESTION, "question_text": "a" * 4001}),
    ("/questions", {**QUESTION, "original_page": 10**30}),
    ("/questions", {**QUESTION, "evidence_link": {"field_id": "f", "artifact_id": "a", "difference_minor": 10**30}}),
    ("/questions/q/explanations", {"explanation_text": "a" * 4001}),
    ("/questions/q/explanations", {"explanation_text": "x", "supporting_evidence_ids": ["a"] * 101}),
    ("/discrepancies", {"question_id": "q", "field_id": "f", "artifact_id": "a", "difference_minor": -10**30}),
    ("/documents/history", {"artifact_id": "a", "document_kind": "closing_disclosure", "revision": 10**30}),
])
def test_transaction_input_is_bounded(env, path, body):
    response = env.client.post(LOAN + path, headers=CLOSER, json=body)
    assert response.status_code == 422 and response.json()["code"] == "INVALID", response.text


def test_transaction_limits_are_inclusive(env):
    offer = env.client.post(LOAN + "/offers", headers=CLOSER, json={
        **OFFER, "lender_name": "a" * 200, "principal_minor": 999_999_999_999, "term_months": 600,
        "monthly_payment_minor": 5_637_168_866})
    assert offer.status_code == 201, offer.text
    question = env.client.post(LOAN + "/questions", headers=CLOSER, json={**QUESTION, "question_text": "a" * 4000})
    assert question.status_code == 201, question.text


@pytest.mark.parametrize("path", [f"/audit?cursor={10**30}", f"/versions/{10**30}", f"/versions/-{10**30}"])
def test_unbounded_path_and_query_integers_are_refused(env, path):
    response = env.client.get(LOAN + path, headers=CLOSER)
    assert response.status_code == 422, response.text


@pytest.mark.parametrize("path,body", [
    ("/offers", {**OFFER, "source_artifact_id": "art-nope"}),
    ("/questions", {**QUESTION, "original_document_id": "nope"}),
    ("/questions", {**QUESTION, "revised_document_id": "nope"}),
])
def test_an_unknown_document_is_not_found(env, path, body):
    response = env.client.post(LOAN + path, headers=CLOSER, json=body)
    assert response.status_code == 404, response.text


def test_a_question_cannot_name_another_cases_document(env):
    artifact = env.client.post("/v1/loans/loan-demo-002/artifacts", headers=CLOSER, json={
        "kind": "title_notice", "mime": "application/json", "content_base64": "e30="}).json()
    other = env.client.post("/v1/loans/loan-demo-002/documents/history", headers=CLOSER, json={
        "artifact_id": artifact["artifact_id"], "document_kind": "closing_disclosure"})
    assert other.status_code == 201, other.text
    response = env.client.post(LOAN + "/questions", headers=CLOSER, json={**QUESTION, "original_document_id": other.json()["document_id"]})
    assert response.status_code == 404, response.text
