"""Integration tests for transaction-workspace authz, loan scoping, and body validation."""

from __future__ import annotations

import pytest

from tests.conftest import APPROVER, AUDITOR, CLOSER, auth

SERVICING = auth("specialist-sam")
LOAN_A = "loan-demo-001"
LOAN_B = "loan-demo-002"


def _offer_body() -> dict:
    return {
        "lender_name": "Acme Bank",
        "external_ref": "OFR-001",
        "note_rate_pct": "6.500",
        "principal_minor": 40000000,
        "term_months": 360,
        "monthly_payment_minor": 252827,
    }


def _seed_workspace(env):
    art = env.upload(LOAN_A, "scenario_a/closing_disclosure.json", "closing_disclosure")
    offer = env.client.post(f"/v1/loans/{LOAN_A}/offers", headers=CLOSER, json=_offer_body())
    assert offer.status_code == 201, offer.text
    doc = env.client.post(
        f"/v1/loans/{LOAN_A}/documents/history",
        headers=CLOSER,
        json={"artifact_id": art["artifact_id"], "document_kind": "closing_disclosure"},
    )
    assert doc.status_code == 201, doc.text
    question = env.client.post(
        f"/v1/loans/{LOAN_A}/questions",
        headers=CLOSER,
        json={"explanation": "Fee increased", "question_text": "Why did this fee increase?"},
    )
    assert question.status_code == 201, question.text
    qid = question.json()["question_id"]
    explanation = env.client.post(
        f"/v1/loans/{LOAN_A}/questions/{qid}/explanations",
        headers=CLOSER,
        json={"explanation_text": "Updated title quote"},
    )
    assert explanation.status_code == 201, explanation.text
    return art["artifact_id"], offer.json()["offer_id"], qid, explanation.json()["explanation_id"]


@pytest.mark.parametrize("who", [AUDITOR, APPROVER, SERVICING], ids=["auditor", "approver", "servicing"])
def test_transaction_write_routes_forbid_non_writers(env, who):
    artifact_id, offer_id, qid, eid = _seed_workspace(env)
    calls = [
        ("POST", f"/v1/loans/{LOAN_A}/offers", _offer_body()),
        ("POST", f"/v1/loans/{LOAN_A}/offers/{offer_id}/select", {"reason": "lowest rate"}),
        ("POST", f"/v1/loans/{LOAN_A}/documents/history", {"artifact_id": artifact_id, "document_kind": "closing_disclosure"}),
        ("POST", f"/v1/loans/{LOAN_A}/questions", {"explanation": "x", "question_text": "y?"}),
        ("PATCH", f"/v1/loans/{LOAN_A}/questions/{qid}/status", {"status": "confirmed"}),
        ("POST", f"/v1/loans/{LOAN_A}/questions/{qid}/explanations", {"explanation_text": "note"}),
        ("PATCH", f"/v1/loans/{LOAN_A}/explanations/{eid}/assess", {"assessment": "accepted"}),
        ("POST", f"/v1/loans/{LOAN_A}/discrepancies", {"question_id": qid, "field_id": "fld_x", "artifact_id": artifact_id}),
    ]
    for method, path, payload in calls:
        r = env.client.request(method, path, headers=who, json=payload)
        assert r.status_code == 403, f"{method} {path} returned {r.status_code}: {r.text}"


def test_closer_keeps_transaction_write_access(env):
    _, offer_id, qid, eid = _seed_workspace(env)
    sel = env.client.post(f"/v1/loans/{LOAN_A}/offers/{offer_id}/select", headers=CLOSER, json={"reason": "preferred"})
    assert sel.status_code == 200, sel.text
    st = env.client.patch(f"/v1/loans/{LOAN_A}/questions/{qid}/status", headers=CLOSER, json={"status": "confirmed"})
    assert st.status_code == 200 and st.json()["status"] == "confirmed", st.text
    assess = env.client.patch(f"/v1/loans/{LOAN_A}/explanations/{eid}/assess", headers=CLOSER, json={"assessment": "accepted"})
    assert assess.status_code == 200 and assess.json()["user_assessment"] == "accepted", assess.text


def test_question_and_explanation_routes_enforce_loan_ownership(env):
    _, _, qid, eid = _seed_workspace(env)
    assert env.client.patch(f"/v1/loans/{LOAN_B}/questions/{qid}/status", headers=CLOSER, json={"status": "resolved"}).status_code == 404
    assert env.client.get(f"/v1/loans/{LOAN_B}/questions/{qid}/explanations", headers=CLOSER).status_code == 404
    assert env.client.post(f"/v1/loans/{LOAN_B}/questions/{qid}/explanations", headers=CLOSER, json={"explanation_text": "cross loan"}).status_code == 404
    assert env.client.patch(f"/v1/loans/{LOAN_B}/explanations/{eid}/assess", headers=CLOSER, json={"assessment": "accepted"}).status_code == 404

    questions = env.client.get(f"/v1/loans/{LOAN_A}/questions", headers=CLOSER).json()["items"]
    assert questions[0]["status"] == "detected"
    explanations = env.client.get(f"/v1/loans/{LOAN_A}/questions/{qid}/explanations", headers=CLOSER).json()["items"]
    assert len(explanations) == 1 and explanations[0]["user_assessment"] is None


def test_transaction_write_routes_reject_empty_and_malformed_bodies(env):
    _, offer_id, qid, eid = _seed_workspace(env)
    required_body_routes = [
        ("POST", f"/v1/loans/{LOAN_A}/offers"),
        ("POST", f"/v1/loans/{LOAN_A}/documents/history"),
        ("POST", f"/v1/loans/{LOAN_A}/questions"),
        ("PATCH", f"/v1/loans/{LOAN_A}/questions/{qid}/status"),
        ("POST", f"/v1/loans/{LOAN_A}/questions/{qid}/explanations"),
        ("PATCH", f"/v1/loans/{LOAN_A}/explanations/{eid}/assess"),
        ("POST", f"/v1/loans/{LOAN_A}/discrepancies"),
    ]
    for method, path in required_body_routes:
        r = env.client.request(method, path, headers=CLOSER, json={})
        assert r.status_code == 422 and r.json()["code"] == "INVALID", f"{method} {path}: {r.status_code} {r.text}"

    for method, path in [*required_body_routes, ("POST", f"/v1/loans/{LOAN_A}/offers/{offer_id}/select")]:
        r = env.client.request(method, path, headers={**CLOSER, "Content-Type": "application/json"}, content=b"")
        assert r.status_code == 422 and r.json()["code"] == "INVALID", f"raw empty {method} {path}: {r.status_code} {r.text}"

    malformed = [
        ("POST", f"/v1/loans/{LOAN_A}/offers", {**_offer_body(), "principal_minor": "bad"}),
        ("POST", f"/v1/loans/{LOAN_A}/offers", {**_offer_body(), "term_months": True}),
        ("POST", f"/v1/loans/{LOAN_A}/offers/{offer_id}/select", {"reason": 123}),
        ("POST", f"/v1/loans/{LOAN_A}/documents/history", {"artifact_id": 123, "document_kind": "closing_disclosure"}),
        ("POST", f"/v1/loans/{LOAN_A}/questions", {"explanation": "x", "question_text": "y?", "status": []}),
        ("PATCH", f"/v1/loans/{LOAN_A}/questions/{qid}/status", {"status": []}),
        ("POST", f"/v1/loans/{LOAN_A}/questions/{qid}/explanations", {"explanation_text": "ok", "supporting_evidence_ids": [123]}),
        ("PATCH", f"/v1/loans/{LOAN_A}/explanations/{eid}/assess", {"assessment": []}),
        ("POST", f"/v1/loans/{LOAN_A}/discrepancies", {"question_id": qid, "field_id": "f", "artifact_id": "a", "discrepancy_type": []}),
    ]
    for method, path, payload in malformed:
        r = env.client.request(method, path, headers=CLOSER, json=payload)
        assert r.status_code == 422 and r.json()["code"] == "INVALID", f"malformed {method} {path}: {r.status_code} {r.text}"
