import base64
import io
import json
from hashlib import sha256

import pytest
from pypdf import PdfWriter
from sqlalchemy import event

from mortgage.db import execute
from tests.conftest import AUDITOR, CLOSER, FIX


FIXTURE = FIX / "scenario_a"
LOAN = "loan-demo-001"


def upload(env, data, mime, loan=LOAN):
    response = env.client.post(f"/v1/loans/{loan}/artifacts", headers=CLOSER, json={
        "kind": "closing_disclosure", "mime": mime, "filename": "synthetic-test",
        "content_base64": base64.b64encode(data).decode(),
    })
    assert response.status_code == 202, response.text
    return response.json()


def evidence(env, artifact):
    response = env.client.get(f"/v1/artifacts/{artifact['artifact_id']}/evidence", headers=CLOSER)
    assert response.status_code == 200, response.text
    return response.json()


def current_evaluation(env, loan_id=LOAN):
    loan = env.loan(loan_id)
    response = env.client.get(f"/v1/evaluations/{loan['latest_evaluation_id']}", headers=CLOSER)
    assert response.status_code == 200, response.text
    assert response.json()["loan_version"] == loan["version"]
    return response.json()


@pytest.mark.parametrize(("extension", "page"), [("json", None), ("pdf", 1)])
def test_same_fixture_in_both_formats_yields_the_same_findings(env, extension, page):
    data = (FIXTURE / f"closing_disclosure.{extension}").read_bytes()
    artifact = upload(env, data, f"application/{extension}")
    env.worker.run_until_idle()
    extracted = evidence(env, artifact)
    assert extracted["processing"]["state"] == "APPLIED", extracted["processing"]
    assert extracted["sha256"] == sha256(data).hexdigest()
    assert all(field["source_region"]["page"] == page for field in extracted["fields"])
    fields = {field["source_region"]["json_pointer"]: field for field in extracted["fields"]}
    assert fields["/closing_disclosure/fees/2/amount_minor"]["normalized_value"] == 49500
    assert fields["/closing_disclosure/fees/2/tolerance_category"]["normalized_value"] == "ZERO"
    assert fields["/closing_disclosure/disclosed/apr_pct"]["normalized_value"] == "7.1163"
    ev = current_evaluation(env)
    assert ev["status"] == "HELD"
    assert ev["amounts"]["trid_cure_minor"] == 61500
    assert ev["amounts"]["finance_charge_understatement_minor"] == 49500
    cure = next(finding["intermediates"] for finding in ev["findings"] if finding["rule_id"] == "TRID_CURE")
    assert (cure["zero_tolerance_minor"], cure["ten_percent_excess_minor"]) == (49500, 12000)
    again = upload(env, data, f"application/{extension}")
    assert again["duplicate"] and again["artifact_id"] == artifact["artifact_id"]
    assert env.loan(LOAN)["version"] == 2 and env.loan(LOAN)["release_allowed"] is False


def test_new_json_values_are_evaluated(env):
    document = json.loads((FIXTURE / "closing_disclosure.json").read_text(encoding="utf-8"))
    document["closing_disclosure"]["fees"][2]["amount_minor"] += 100
    upload(env, json.dumps(document).encode(), "application/json")
    env.worker.run_until_idle()
    assert current_evaluation(env)["amounts"]["trid_cure_minor"] == 61600


def test_intake_batches_evidence_and_findings_without_dropping_rows(env):
    batches = {}

    @event.listens_for(env.db.engine, "before_cursor_execute")
    def capture(conn, cursor, statement, parameters, context, executemany):
        for table in ("field_evidence", "finding"):
            if statement.startswith(f"INSERT INTO {table} "):
                batches.setdefault(table, []).append(len(parameters) if executemany else 1)

    artifact = upload(env, (FIXTURE / "closing_disclosure.json").read_bytes(), "application/json")
    env.worker.run_until_idle()
    assert batches == {"field_evidence": [len(evidence(env, artifact)["fields"])],
                       "finding": [len(current_evaluation(env)["findings"])]}


def test_pdf_reference_must_match_loan(env):
    other_loan = "loan-demo-002"
    artifact = upload(env, (FIXTURE / "closing_disclosure.pdf").read_bytes(), "application/pdf", other_loan)
    env.worker.run_until_idle()
    result = evidence(env, artifact)
    assert result["processing"]["state"] == "REJECTED"
    assert "different loan" in result["processing"]["reason"]
    assert not result["fields"] and env.loan(other_loan)["version"] == 1


def test_unsupported_pdf_stays_unapplied_and_holds_case(env):
    writer = PdfWriter()
    writer.add_blank_page(width=612, height=792)
    pdf = io.BytesIO()
    writer.write(pdf)
    artifact = upload(env, pdf.getvalue(), "application/pdf")
    env.worker.run_until_idle()
    result = evidence(env, artifact)
    assert result["processing"]["state"] == "EVIDENCE_ONLY"
    assert "manual review" in result["processing"]["reason"]
    assert not result["fields"]
    loan = env.loan(LOAN)
    assert loan["version"] == 1 and loan["readiness"] == "HELD" and loan["latest_evaluation_id"] is None


def test_marked_pdf_without_required_term_is_rejected(env):
    original = (FIXTURE / "closing_disclosure.pdf").read_bytes()
    edited = original.replace(b"APR ", b"XYZ ", 1)
    assert edited != original and len(edited) == len(original)
    artifact = upload(env, edited, "application/pdf")
    env.worker.run_until_idle()
    result = evidence(env, artifact)
    assert result["processing"]["state"] == "REJECTED"
    assert "missing or invalid fields" in result["processing"]["reason"]
    assert env.loan(LOAN)["version"] == 1


def test_document_comparison_is_case_bound_and_omits_restricted_fields(env):
    original = (FIXTURE / "closing_disclosure.json").read_bytes()
    doc = json.loads(original)
    doc["closing_disclosure"]["fees"][2]["amount_minor"] += 49500
    left = upload(env, original, "application/json")["artifact_id"]
    right = upload(env, json.dumps(doc).encode(), "application/json")["artifact_id"]
    foreign = upload(env, original, "application/json", loan="loan-demo-002")["artifact_id"]
    env.worker.run_until_idle()
    endpoint = f"/v1/loans/{LOAN}/documents/compare"
    params = {"artifact1": left, "artifact2": right}
    pointer = "/closing_disclosure/fees/2/amount_minor"

    response = env.client.get(endpoint, headers=CLOSER, params=params)
    assert response.status_code == 200
    change = next(row for row in response.json()["changed"] if row["json_pointer"] == pointer)
    assert (change["before"], change["after"]) == (49500, 99000)
    assert env.client.get(endpoint, headers=CLOSER, params={**params, "artifact2": foreign}).status_code == 404

    with env.db.tx() as conn:
        execute(conn, """UPDATE field_evidence SET sensitivity = 'restricted'
                        WHERE artifact_id IN (:a, :b) AND json_pointer = :p""", a=left, b=right, p=pointer)
    visible = env.client.get(endpoint, headers=CLOSER, params=params)
    assert visible.status_code == 200 and pointer not in visible.text
    field = next(item for item in evidence(env, {"artifact_id": right})["fields"]
                 if item["source_region"]["json_pointer"] == pointer)
    target = f"/v1/artifacts/{right}/fields/{field['field_id']}"
    assert env.client.patch(target, headers=AUDITOR, json={"review_status": "confirmed"}).status_code == 403
