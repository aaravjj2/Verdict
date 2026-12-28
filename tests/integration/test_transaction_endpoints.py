"""Transaction workspace endpoints: questions, discrepancies, financial outcome.

Regression guard for the mutating transaction functions, which previously passed
the Database object where an open Connection was required.
"""

import base64

from fastapi.testclient import TestClient

from mortgage.api.app import create_app
from mortgage.db import ROOT, Database, Settings
from tests.conftest import AUDITOR, CLOSER, FIX, auth


def _closer(session):
    return next(i for i in session["identities"] if i["role"] == "closer" and i.get("token"))


def test_question_lifecycle_and_financial_outcome(tmp_path):
    settings = Settings(f"sqlite:///{tmp_path / 'tx.db'}", tmp_path / "artifacts", True, b"test-only")
    app = create_app(settings)
    Database(settings.database_url)  # ensure the schema is created by the app startup
    with TestClient(app) as client:
        session = client.post("/v1/demo/sessions").json()
        closer = _closer(session)
        headers = {"Authorization": f"Bearer {closer['token']}"}
        loan = client.post(
            "/v1/loans",
            headers={**headers, "Idempotency-Key": "tx-loan"},
            json={
                "external_ref": "SYN-TX-QUESTIONS",
                "terms": {
                    "closing_date": "2026-12-20",
                    "principal_minor": 40000000,
                    "note_rate_pct": "6.500",
                    "payment_minor": 252853,
                    "term_months": 360,
                },
            },
        )
        assert loan.status_code == 201, loan.text
        loan_id = loan.json()["loan_id"]

        created = client.post(
            f"/v1/loans/{loan_id}/questions",
            headers=headers,
            json={
                "explanation": "Origination charges increased after the Loan Estimate.",
                "question_text": "Why did the origination charges increase?",
                "status": "question_prepared",
            },
        )
        assert created.status_code == 201, created.text
        question = created.json()
        assert question["question_id"]

        listed = client.get(f"/v1/loans/{loan_id}/questions", headers=headers)
        assert listed.status_code == 200, listed.text
        assert [q["question_id"] for q in listed.json()["items"]] == [question["question_id"]]

        updated = client.patch(
            f"/v1/loans/{loan_id}/questions/{question['question_id']}/status",
            headers=headers,
            json={"status": "requires_review"},
        )
        assert updated.status_code == 200, updated.text
        assert updated.json()["status"] == "requires_review"

        outcome = client.get(f"/v1/loans/{loan_id}/financial-outcome", headers=headers)
        assert outcome.status_code == 200, outcome.text


def test_question_and_selected_field_are_linked_atomically(env):
    loan = "/v1/loans/loan-demo-001"
    artifact = env.client.post(loan + "/artifacts", headers=CLOSER, json={
        "kind": "closing_disclosure", "mime": "application/json", "filename": "synthetic.json",
        "content_base64": base64.b64encode((FIX / "scenario_a" / "closing_disclosure.json").read_bytes()).decode(),
    })
    assert artifact.status_code == 202
    env.worker.run_until_idle()
    artifact_id = artifact.json()["artifact_id"]
    evidence = env.client.get(f"/v1/artifacts/{artifact_id}/evidence", headers=CLOSER).json()
    field = next(item for item in evidence["fields"]
                 if item["source_region"]["json_pointer"] == "/closing_disclosure/fees/2/amount_minor")
    link = {"artifact_id": artifact_id, "field_id": field["field_id"],
            "original_value": "0", "revised_value": "49500", "difference_minor": 49500, "discrepancy_type": "amount"}
    payload = {"explanation": "Disclosed fee changed.", "question_text": "Why was the fee added?", "evidence_link": link}
    wrong = {**payload, "evidence_link": {**link, "field_id": "unrelated-field"}}
    assert env.client.post(loan + "/questions", headers=CLOSER, json=wrong).status_code == 404
    assert env.client.post(loan + "/questions", headers=AUDITOR, json=payload).status_code == 403
    assert env.client.get(loan + "/questions", headers=CLOSER).json()["items"] == []

    response = env.client.post(loan + "/questions", headers=CLOSER, json=payload)
    assert response.status_code == 201, response.text
    result = response.json()
    discrepancy = result["discrepancy"]
    assert discrepancy["question_id"] == result["question_id"]
    assert {key: discrepancy[key] for key in link} == link
    assert env.client.get(loan + "/discrepancies", headers=CLOSER).json()["items"] == [discrepancy]


def test_cash_to_close_uses_accepted_standard_pdfs_and_keeps_exact_source(env):
    loan_id = "loan-demo-001"
    loan = f"/v1/loans/{loan_id}"
    outcome_url = loan + "/financial-outcome"
    original_version = env.loan(loan_id)["version"]

    def upload(filename, kind, pointer):
        source = ROOT / "benchmark" / filename
        response = env.client.post(loan + "/artifacts", headers=CLOSER, json={
            "kind": kind, "mime": "application/pdf", "filename": source.name,
            "content_base64": base64.b64encode(source.read_bytes()).decode(),
        })
        assert response.status_code == 202, response.text
        env.worker.run_until_idle()
        artifact_id = response.json()["artifact_id"]
        evidence = env.client.get(f"/v1/artifacts/{artifact_id}/evidence", headers=CLOSER).json()
        field = next(item for item in evidence["fields"] if item["source_region"]["json_pointer"] == pointer)
        return artifact_id, field["field_id"]

    le = upload("source-documents/cfpb/le_fixed_rate_sample.pdf", "loan_estimate", "/estimated_cash_to_close_minor")
    cd = upload("source-documents/cfpb/cd_fixed_rate_sample.pdf", "closing_disclosure", "/cash_to_close_minor")
    outcome = env.client.get(outcome_url, headers=CLOSER).json()
    assert outcome["document_history"] == []
    assert (outcome["initial_cash_to_close_minor"], outcome["latest_cash_to_close_minor"],
            outcome["cash_to_close_change_minor"]) == (1605400, 1414726, -190674)
    assert env.loan(loan_id)["version"] == original_version
    for key, expected in (("initial", le), ("latest", cd)):
        source = outcome["cash_to_close_sources"][key]
        assert (source["artifact_id"], source["field_id"]) == expected

    protected = env.client.get(outcome_url, headers=auth("specialist-sam"))
    assert protected.status_code == 200
    assert protected.json()["cash_to_close_sources"] == {"initial": None, "latest": None}
    assert protected.json()["initial_cash_to_close_minor"] is None
    assert protected.json()["latest_cash_to_close_minor"] is None

    revised_id, field_id = upload("variants/cd_fixed_rate_corrected_01.pdf", "closing_disclosure", "/cash_to_close_minor")
    latest = env.client.get(outcome_url, headers=CLOSER).json()["cash_to_close_sources"]["latest"]
    assert (latest["artifact_id"], latest["field_id"]) == (revised_id, field_id)
    response = env.client.patch(f"/v1/artifacts/{revised_id}/fields/{field_id}", headers=CLOSER,
                                json={"extraction_status": "ambiguous"})
    assert response.status_code == 200, response.text
    unavailable = env.client.get(outcome_url, headers=CLOSER).json()
    assert unavailable["latest_cash_to_close_minor"] is None
    assert unavailable["cash_to_close_change_minor"] is None
    assert unavailable["cash_to_close_sources"]["latest"] is None


def test_explanation_supporting_evidence_ids_returned_as_list(env):
    loan = "/v1/loans/loan-demo-001"
    question = env.client.post(
        f"{loan}/questions",
        headers=CLOSER,
        json={"explanation": "Fee increased.", "question_text": "Why did this fee increase?"},
    )
    assert question.status_code == 201, question.text
    qid = question.json()["question_id"]

    with_ids = env.client.post(
        f"{loan}/questions/{qid}/explanations",
        headers=CLOSER,
        json={"explanation_text": "See attached.", "supporting_evidence_ids": ["art-1", "art-2"]},
    )
    assert with_ids.status_code == 201, with_ids.text
    assert with_ids.json()["supporting_evidence_ids"] == ["art-1", "art-2"]
    eid = with_ids.json()["explanation_id"]

    without_ids = env.client.post(
        f"{loan}/questions/{qid}/explanations",
        headers=CLOSER,
        json={"explanation_text": "No attachments."},
    )
    assert without_ids.status_code == 201, without_ids.text
    assert without_ids.json()["supporting_evidence_ids"] == []

    listed = env.client.get(f"{loan}/questions/{qid}/explanations", headers=CLOSER)
    assert listed.status_code == 200, listed.text
    by_id = {item["explanation_id"]: item["supporting_evidence_ids"] for item in listed.json()["items"]}
    assert by_id[eid] == ["art-1", "art-2"]
    assert by_id[without_ids.json()["explanation_id"]] == []

    assessed = env.client.patch(
        f"{loan}/explanations/{eid}/assess",
        headers=CLOSER,
        json={"assessment": "accepted"},
    )
    assert assessed.status_code == 200, assessed.text
    assert assessed.json()["supporting_evidence_ids"] == ["art-1", "art-2"]

    assessed_empty = env.client.patch(
        f"{loan}/explanations/{without_ids.json()['explanation_id']}/assess",
        headers=CLOSER,
        json={"assessment": "rejected"},
    )
    assert assessed_empty.status_code == 200, assessed_empty.text
    assert assessed_empty.json()["supporting_evidence_ids"] == []
