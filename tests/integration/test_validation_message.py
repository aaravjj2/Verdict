"""Validation failures name fields and reasons without echoing submitted values."""

from tests.conftest import CLOSER


def test_validation_message_names_fields_without_values(env):
    r = env.client.post("/v1/loans/loan-demo-001/evaluations", headers=CLOSER,
                        json={"expected_version": "SENTINEL-LEAK-CHECK"})
    assert r.status_code == 422
    body = r.json()
    assert body["code"] == "INVALID"
    assert body["message"].startswith("request failed schema validation: expected_version: Input should be a valid integer")
    assert "body" not in body["message"]
    assert "SENTINEL-LEAK-CHECK" not in body["message"]
    assert body["details"]["errors"][0]["loc"] == ["body", "expected_version"]

    q = env.client.get("/v1/loans?limit=not-a-number", headers=CLOSER)
    assert q.status_code == 422
    assert q.json()["message"].startswith("request failed schema validation: limit: Input should be a valid integer")

    many = env.client.post("/v1/loans", headers={**CLOSER, "Idempotency-Key": "val-msg"}, json={"terms": {}})
    assert many.status_code == 422
    message = many.json()["message"]
    assert message.startswith("request failed schema validation: external_ref: Field required")
    assert "terms.payment_minor" not in message
    assert len(many.json()["details"]["errors"]) > 3
