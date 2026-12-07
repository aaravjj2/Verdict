"""Transaction workspace endpoints: questions, discrepancies, financial outcome.

Regression guard for the mutating transaction functions, which previously passed
the Database object where an open Connection was required.
"""

from fastapi.testclient import TestClient

from mortgage.api.app import create_app
from mortgage.db import Database, Settings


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
