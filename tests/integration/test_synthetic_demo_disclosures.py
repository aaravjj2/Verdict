"""PDF-only seeding for the demonstration's examine case (SYN-DEMO-0001).

The Loan Estimate is evidence the closer reads, not a new loan version. The Closing Disclosure is
the document of record and applies version 2, so the real fee changes become a held evaluation.
"""

import base64
import io
import json

from tests.conftest import FIX

DEMO = FIX / "demonstration"
TERMS = ("closing_date", "principal_minor", "note_rate_pct", "payment_minor", "term_months")


def _closer(env):
    response = env.client.post("/v1/demo/sessions")
    assert response.status_code == 201, response.text
    token = next(item["token"] for item in response.json()["identities"] if item["role"] == "closer")
    return {"Authorization": f"Bearer {token}"}


def _create_case(env, closer):
    baseline = json.loads((FIX / "scenario_a" / "loan.json").read_text(encoding="utf-8"))
    response = env.client.post("/v1/loans", headers={**closer, "Idempotency-Key": "demo-pdf-case"}, json={
        "external_ref": "SYN-DEMO-0001",
        "terms": {key: baseline["loan"][key] for key in TERMS},
        "loan_estimate": baseline["disclosures"]["le"],
    })
    assert response.status_code == 201, response.text
    return response.json()


def _upload(env, closer, loan_id, path, kind):
    response = env.client.post(f"/v1/loans/{loan_id}/artifacts", headers=closer, json={
        "kind": kind, "mime": "application/pdf", "filename": path.name,
        "content_base64": base64.b64encode(path.read_bytes()).decode(),
    })
    assert response.status_code == 202, response.text
    return response.json()


def _evidence(env, closer, artifact_id):
    response = env.client.get(f"/v1/artifacts/{artifact_id}/evidence", headers=closer)
    assert response.status_code == 200, response.text
    return response.json()


def test_loan_estimate_is_evidence_only_and_the_disclosure_pdf_applies(env):
    closer = _closer(env)
    loan = _create_case(env, closer)
    assert loan["version"] == 1

    estimate = _upload(env, closer, loan["loan_id"], DEMO / "loan_estimate.pdf", "loan_estimate")
    env.worker.run_until_idle()
    evidence = _evidence(env, closer, estimate["artifact_id"])
    assert evidence["processing"]["state"] == "EVIDENCE_ONLY"
    assert "evidence only" in evidence["processing"]["reason"]
    fields = {field["source_region"]["json_pointer"]: field for field in evidence["fields"]}
    assert fields["/loan_external_ref"]["normalized_value"] == "SYN-DEMO-0001"
    assert fields["/loan_estimate/revision"]["normalized_value"] == 1
    assert fields["/loan_estimate/fees/0/amount_minor"]["normalized_value"] == 350000
    assert fields["/loan_estimate/fees/2/amount_minor"]["normalized_value"] == 65000
    assert fields["/loan_estimate/disclosed/apr_pct"]["normalized_value"] == "7.1163"
    assert all(field["source_region"]["page"] == 1 for field in evidence["fields"])
    assert all(field["taint"]["integrity"] == "untrusted" and field["taint"]["source_identity"].startswith("lender-closer:")
               for field in evidence["fields"])
    # Authority: an estimate never changes the loan or its typed terms.
    assert env.loan(loan["loan_id"], who=closer)["version"] == 1

    disclosure = _upload(env, closer, loan["loan_id"], DEMO / "closing_disclosure.pdf", "closing_disclosure")
    env.worker.run_until_idle()
    applied = _evidence(env, closer, disclosure["artifact_id"])
    assert applied["processing"]["state"] == "APPLIED"
    cd_fields = {field["source_region"]["json_pointer"]: field for field in applied["fields"]}
    assert cd_fields["/closing_disclosure/fees/2/amount_minor"]["normalized_value"] == 49500
    assert cd_fields["/closing_disclosure/fees/5/amount_minor"]["normalized_value"] == 170000
    assert env.loan(loan["loan_id"], who=closer)["version"] == 2

    # The two forms number their fees differently: a fee is compared with itself, never with its neighbour.
    compared = env.client.get(f"/v1/loans/{loan['loan_id']}/documents/compare", headers=closer, params={
        "artifact1": estimate["artifact_id"], "artifact2": disclosure["artifact_id"]}).json()
    money = [(row["label"], row["before"], row["after"]) for row in compared["changed"] if row["json_pointer"].endswith("_minor")]
    assert money == [("Title – lender's title policy · Amount", 150000, 170000), ("Title – settlement agent fee · Amount", 90000, 108000)]
    assert {row["json_pointer"] for row in compared["changed"]} == {
        "/closing_disclosure/issued_on", "/closing_disclosure/fees/5/amount_minor", "/closing_disclosure/fees/6/amount_minor"}
    assert {row["label"].split(" · ")[0] for row in compared["added"]} == {"Processing fee (new on CD)"}
    assert [row["value"] for row in compared["added"] if row["json_pointer"].endswith("/amount_minor")] == [49500]
    assert compared["removed"] == []
    assert compared["summary"] == {"added": len(compared["added"]), "removed": 0, "changed": 3}

    current = env.loan(loan["loan_id"], who=closer)
    response = env.client.post(f"/v1/loans/{loan['loan_id']}/evaluations",
                               headers=closer, json={"expected_version": current["version"]})
    assert response.status_code == 200, response.text
    evaluation = response.json()
    assert evaluation["status"] == "HELD"
    assert evaluation["amounts"]["trid_cure_minor"] == 61500


def test_schema_invalid_estimate_pdf_is_rejected_not_promoted(env):
    from tools.make_disclosure_pdf import build

    closer = _closer(env)
    loan = _create_case(env, closer)
    baseline = json.loads((FIX / "scenario_a" / "loan.json").read_text(encoding="utf-8"))
    document = {"artifact_kind": "loan_estimate", "synthetic": True, "loan_external_ref": "SYN-DEMO-0001",
                "loan_estimate": json.loads(json.dumps(baseline["disclosures"]["le"]))}
    document["loan_estimate"]["fees"][0]["tolerance_category"] = "NOT_A_TOLERANCE"
    buffer = io.BytesIO()
    build(document, buffer)
    response = env.client.post(f"/v1/loans/{loan['loan_id']}/artifacts", headers=closer, json={
        "kind": "loan_estimate", "mime": "application/pdf", "filename": "invalid-estimate.pdf",
        "content_base64": base64.b64encode(buffer.getvalue()).decode(),
    })
    assert response.status_code == 202, response.text

    env.worker.run_until_idle()
    evidence = _evidence(env, closer, response.json()["artifact_id"])
    assert evidence["processing"]["state"] == "REJECTED"
    assert "schema validation" in evidence["processing"]["reason"]
    assert not evidence["fields"]
    assert env.loan(loan["loan_id"], who=closer)["version"] == 1


def test_estimate_pdf_for_another_case_is_refused(env):
    closer = _closer(env)
    artifact = _upload(env, closer, "loan-demo-001", DEMO / "loan_estimate.pdf", "loan_estimate")
    env.worker.run_until_idle()
    evidence = _evidence(env, closer, artifact["artifact_id"])
    assert evidence["processing"]["state"] == "REJECTED"
    assert "different loan" in evidence["processing"]["reason"]
    assert not evidence["fields"]
