"""Regression tests for the code audit of 2026-12-24. Each test names the claim it settles."""

from __future__ import annotations

import base64
import json
import subprocess
import sys
import zlib
from pathlib import Path

import pytest

from mortgage.arbiter.types import MAX_MINOR
from mortgage.db import all_rows, execute
from mortgage.policy.firewall import check_proposal
from mortgage.services import artifacts
from tests.conftest import ADMIN, CLOSER, FIX, TITLE, auth
from tests.integration.test_prd_backend import SAM, boarded, future_utc, intake, post

LOAN = "loan-demo-001"
OFFER = {"lender_name": "Acme Bank", "external_ref": "OFR-001", "note_rate_pct": "6.500", "principal_minor": 40000000,
         "term_months": 360, "monthly_payment_minor": 252827}


def _fields(env, loan_id=LOAN, fixture="scenario_a/closing_disclosure.json", kind="closing_disclosure"):
    artifact_id = env.upload(loan_id, fixture, kind)["artifact_id"]
    env.worker.run_until_idle()
    return artifact_id, env.client.get(f"/v1/artifacts/{artifact_id}/evidence", headers=CLOSER).json()["fields"]


def _pdf_with_stream(size: int) -> bytes:
    """A small valid PDF whose one page content stream inflates to ``size`` bytes."""
    packed = zlib.compress(b" " * size, 9)
    objects = [b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
               b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << >> >>",
               b"<< /Length %d /Filter /FlateDecode >>\nstream\n" % len(packed) + packed + b"\nendstream"]
    out, offsets = b"%PDF-1.7\n", []
    for n, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % n + body + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 5\n0000000000 65535 f \n" + b"".join(b"%010d 00000 n \n" % o for o in offsets)
    return out + b"trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % xref


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="memory use is read in kilobytes, as Linux reports it")
def test_standard_pdf_parser_bounds_decompression(tmp_path):
    """SEC-10: a small upload must not inflate to hundreds of megabytes in the parser."""
    bomb = tmp_path / "bomb.pdf"
    bomb.write_bytes(_pdf_with_stream(600_000_000))
    assert bomb.stat().st_size < 1_000_000
    parser = Path(artifacts.__file__).with_name("standard_disclosure.py")
    # A small process starts the parser: a child of this large one would be charged for this one's memory.
    measure = ("import resource, subprocess, sys; subprocess.run([sys.executable, '-I', sys.argv[1]], stdin=open(sys.argv[2], 'rb'), "
               "stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); print(resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss)")
    used = int(subprocess.run([sys.executable, "-c", measure, str(parser), str(bomb)], capture_output=True, text=True, check=True).stdout)
    assert used < 100_000, f"parser used {used // 1024} MB"


def test_field_confirmation_refuses_unknown_statuses_and_masked_fields(env):
    """AUTH-03: a review may use known statuses only, and never touches a masked field."""
    artifact_id, fields = _fields(env)
    field = next(f for f in fields if f["source_region"]["json_pointer"] == "/closing_disclosure/fees/2/amount_minor")
    url = f"/v1/artifacts/{artifact_id}/fields/{field['field_id']}"

    def patch(body):
        return env.client.patch(url, headers=CLOSER, json=body).status_code
    assert patch({"review_status": "anything"}) == 422
    assert patch({"review_status": "confirmed", "normalized_value": field["normalized_value"]}) == 200
    with env.db.tx() as conn:
        execute(conn, "UPDATE field_evidence SET sensitivity = 'restricted' WHERE field_id = :f", f=field["field_id"])
    assert patch({"review_status": "confirmed"}) == 403


def test_field_correction_refuses_inexact_numbers(env):
    """AUTH-03: corrected values are exact, like every other stored financial value."""
    artifact_id, fields = _fields(env)
    with env.db.tx() as conn:
        execute(conn, "UPDATE artifact_processing SET state = 'EVIDENCE_ONLY' WHERE artifact_id = :a", a=artifact_id)
    field = next(f for f in fields if f["source_region"]["json_pointer"].endswith("/apr_pct"))
    url = f"/v1/artifacts/{artifact_id}/fields/{field['field_id']}"
    assert env.client.patch(url, headers=CLOSER, json={"review_status": "corrected", "normalized_value": 7.125}).status_code == 422
    assert env.client.patch(url, headers=CLOSER, json={"review_status": "corrected", "normalized_value": "7.125"}).status_code == 200


def test_callbacks_need_an_open_case_and_stay_capped_without_one(env):
    """AUTH-04."""
    account = boarded(env)
    _, report = intake(env, account)
    case = post(env, "/v1/servicing/assistance-cases", {"hardship_report_id": report["hardship_report_id"],
                "trigger_type": "BORROWER_INITIATED_INBOUND", "contact_channel": "PHONE"}, key="case")
    with env.db.tx() as conn:
        execute(conn, "UPDATE assistance_case SET status = 'CLOSED' WHERE case_id = :c", c=case["case_id"])
    base = {"servicing_account_id": account["servicing_account_id"]}
    url = "/v1/servicing/callback-requests"
    post(env, url, {**base, "case_id": case["case_id"], "scheduled_for_utc": future_utc(2, 16)}, key="closed", expect=409)
    for n in range(3):
        post(env, url, {**base, "scheduled_for_utc": future_utc(2 + n, 16)}, key=f"free-{n}")
    assert post(env, url, {**base, "scheduled_for_utc": future_utc(6, 16)}, key="free-3", expect=409)["code"] == "RETRY_CAP_REACHED"


def test_recording_consent_does_not_claim_a_released_do_not_contact(env):
    """AUTH-05: the audit chain must not record a release that did not happen."""
    account = boarded(env)["servicing_account_id"]
    with env.db.tx() as conn:
        execute(conn, "UPDATE servicing_account SET do_not_contact = 1 WHERE servicing_account_id = :a", a=account)
    post(env, f"/v1/servicing/accounts/{account}/consents", {"channel": "PHONE", "category": "RECORDING", "source": "INBOUND_CALL"})
    items = env.client.get(f"/v1/loans/{LOAN}/audit?limit=100", headers=CLOSER).json()["items"]
    granted = [e for e in items if e["event_type"] == "servicing.consent.granted"][-1]
    assert granted["details"]["released_do_not_contact"] is False


def test_payment_schedule_refuses_a_payment_below_interest(env):
    """FIN-02."""
    account = boarded(env)["servicing_account_id"]
    with env.db.tx() as conn:
        execute(conn, "UPDATE servicing_account SET monthly_pi_minor = 100 WHERE servicing_account_id = :a", a=account)
    r = env.client.get(f"/v1/loans/{LOAN}/payment-schedule", headers=CLOSER)
    assert r.status_code == 409 and r.json()["code"] == "PAYMENT_BELOW_INTEREST", r.text


def test_offer_keeps_an_explicit_zero_cash_to_close(env):
    """FIN-04."""
    def cash(**extra):
        r = env.client.post(f"/v1/loans/{LOAN}/offers", headers=CLOSER, json={**OFFER, "down_payment_minor": 500, "upfront_costs_minor": 100, **extra})
        assert r.status_code == 201, r.text
        return r.json()["cash_required_at_closing_minor"]
    assert cash(cash_required_at_closing_minor=0) == 0
    assert cash() == 600


def test_workspace_events_carry_the_real_loan_version(env):
    """VAL-02."""
    _fields(env)
    version = env.loan(LOAN)["version"]
    assert version > 1
    assert env.client.post(f"/v1/loans/{LOAN}/offers", headers=CLOSER, json=OFFER).status_code == 201
    question = env.client.post(f"/v1/loans/{LOAN}/questions", headers=CLOSER, json={"explanation": "x", "question_text": "y?"})
    assert question.status_code == 201
    with env.db.read() as conn:
        rows = all_rows(conn, "SELECT loan_version FROM domain_event WHERE event_type IN ('offer.received', 'question.created')")
    assert [r["loan_version"] for r in rows] == [version, version]
    assert env.client.post("/v1/loans/loan-missing/offers", headers=CLOSER, json=OFFER).status_code == 404


def test_document_history_accepts_only_this_loans_documents(env):
    """VAL-01."""
    other, _ = _fields(env, "loan-demo-002", "scenario_a/closing_disclosure.json")
    mine, _ = _fields(env)
    def add(**body):
        return env.client.post(f"/v1/loans/{LOAN}/documents/history", headers=CLOSER, json={"document_kind": "closing_disclosure", **body}).status_code
    assert add(artifact_id="art-missing") == 404
    assert add(artifact_id=other) == 404
    assert add(artifact_id=mine, document_kind="napkin") == 422
    assert add(artifact_id=mine) == 201


def test_question_report_hides_document_text_from_roles_without_evidence_access(env):
    """SEC-08."""
    artifact_id, fields = _fields(env)
    field = next(f for f in fields if f["source_region"]["json_pointer"] == "/closing_disclosure/fees/2/amount_minor")
    link = {"artifact_id": artifact_id, "field_id": field["field_id"], "discrepancy_type": "amount"}
    r = env.client.post(f"/v1/loans/{LOAN}/questions", headers=CLOSER, json={"explanation": "x", "question_text": "y?", "evidence_link": link})
    assert r.status_code == 201, r.text

    def detail(who):
        r = env.client.get(f"/v1/loans/{LOAN}/lender-question-report", headers=who)
        assert r.status_code == 200, r.text
        return r.json()["questions"][0]["field_details"][0]
    assert detail(CLOSER)["normalized_value"] == 49500
    assert detail(SAM)["normalized_value"] is None and detail(SAM)["raw_text"] is None


@pytest.mark.parametrize("who", [ADMIN, SAM, auth("auditor-dee")])
def test_model_relay_needs_a_role_that_may_run_agents(env, who):
    """AUTH-02."""
    r = env.client.get("/v1/model-relay/models?base=https://not-allowed.example/v1", headers={**who, "X-Provider-Key": "synthetic-key"})
    assert r.status_code == 403 and r.json()["code"] != "RELAY_ORIGIN_NOT_ALLOWED", r.text


def test_financial_outcome_does_not_report_uncomputed_charge_changes_as_zero(env):
    """FIN-05."""
    outcome = env.client.get(f"/v1/loans/{LOAN}/financial-outcome", headers=CLOSER).json()
    assert not {"lender_charge_change_minor", "third_party_charge_change_minor", "credit_change_minor"} & set(outcome)


def test_proposal_refuses_amounts_the_engine_cannot_read_back(env):
    """Committing one would leave every later evaluation UNKNOWN and the case stuck."""
    env.upload(LOAN, "scenario_a/closing_disclosure.json", "closing_disclosure")
    env.worker.run_until_idle()
    env.evaluate(LOAN)
    refused = env.propose(LOAN, [{"op": "set_cure_credit", "amount_minor": MAX_MINOR + 1}], expect=403)
    assert refused["details"]["reasons"] == [f"CURE_ABOVE_SUPPORTED_AMOUNT:0:max={MAX_MINOR}"]
    env.propose(LOAN, [{"op": "set_cure_credit", "amount_minor": MAX_MINOR}])


@pytest.mark.parametrize("op, computed, reason", [
    ({"op": "set_fee_amount", "fee_key": "a", "amount_minor": MAX_MINOR + 1, "source_submission_id": "s"}, {},
     f"FEE_ABOVE_SUPPORTED_AMOUNT:0:max={MAX_MINOR}"),
    ({"op": "set_disclosed_terms", "apr_pct": "7.0000", "finance_charge_minor": MAX_MINOR + 1, "amount_financed_minor": 1},
     {"apr_pct": "7.0000", "finance_charge_minor": MAX_MINOR + 1, "amount_financed_minor": 1},
     "TERMS_UNSUPPORTED_AMOUNT:0:finance_charge_minor"),
    ({"op": "set_disclosed_terms", "apr_pct": "7.0000", "finance_charge_minor": 1, "amount_financed_minor": -1},
     {"apr_pct": "7.0000", "finance_charge_minor": 1, "amount_financed_minor": -1},
     "TERMS_UNSUPPORTED_AMOUNT:0:amount_financed_minor"),
])
def test_other_operations_refuse_figures_the_engine_cannot_read_back(op, computed, reason):
    snapshot = {"disclosures": {"cd": {"fees": [{"fee_key": "a", "amount_minor": 1}], "disclosed": {}}},
                "evidence": {"fee_revisions": {"a": {"submission_id": "s", "fields": {"amount_minor": MAX_MINOR + 1}}}}}
    result = check_proposal(action_type="CORRECTION", ops=[op], snapshot=snapshot, field_lookup={},
                            evaluation={"result": {"status": "BLOCKED", "computed": computed}},
                            rule_pack={"allowed_actions": ["CORRECTION"]})
    assert result.reasons == [reason] and result.new_snapshot is None


def _audit_details(env, event_type):
    items = env.client.get(f"/v1/loans/{LOAN}/audit", headers=CLOSER).json()["items"]
    return [e["details"] for e in items if e["event_type"] == event_type]


def test_a_changed_value_is_never_left_confirmed_and_an_empty_review_is_refused(env):
    artifact_id, fields = _fields(env)
    field = next(f for f in fields if f["source_region"]["json_pointer"] == "/closing_disclosure/fees/2/amount_minor")
    url = f"/v1/artifacts/{artifact_id}/fields/{field['field_id']}"

    def review(body):
        response = env.client.patch(url, headers=CLOSER, json=body)
        now = env.client.get(f"/v1/artifacts/{artifact_id}/evidence", headers=CLOSER).json()["fields"]
        return response.status_code, next(f["review_status"] for f in now if f["field_id"] == field["field_id"])
    assert review({"review_status": "confirmed"}) == (200, "confirmed")
    assert review({"normalized_value": field["normalized_value"]}) == (200, "confirmed")
    assert review({"normalized_value": field["normalized_value"] + 1}) == (200, "corrected")
    recorded = len(_audit_details(env, "artifact.field_confirmed"))
    assert review({}) == (422, "corrected")
    assert len(_audit_details(env, "artifact.field_confirmed")) == recorded


def test_field_correction_audit_traces_old_and_new_values(env):
    artifact_id, fields = _fields(env)
    field = next(f for f in fields if f["source_region"]["json_pointer"] == "/closing_disclosure/fees/2/amount_minor")
    url = f"/v1/artifacts/{artifact_id}/fields/{field['field_id']}"
    old = field["normalized_value"]
    assert env.client.patch(url, headers=CLOSER, json={"review_status": "corrected", "normalized_value": old + 1}).status_code == 200
    details = _audit_details(env, "artifact.field_confirmed")[-1]
    assert details["updates"] == ["review_status", "normalized_value_json"]
    assert details["changes"] == {"review_status": {"old": "VALIDATED", "new": "corrected"},
                                  "normalized_value_json": {"old": old, "new": old + 1}}
    text = next(f for f in fields if f["source_region"]["json_pointer"].endswith("/apr_pct"))
    url = f"/v1/artifacts/{artifact_id}/fields/{text['field_id']}"
    with env.db.tx() as conn:
        execute(conn, "UPDATE artifact_processing SET state = 'EVIDENCE_ONLY' WHERE artifact_id = :a", a=artifact_id)
    refused = env.client.patch(url, headers=CLOSER, json={"normalized_value": "9" * 501})
    assert refused.status_code == 422, refused.text
    assert len(_audit_details(env, "artifact.field_confirmed")) == 1
    # An over-long value already stored is not quoted either.
    with env.db.tx() as conn:
        execute(conn, "UPDATE field_evidence SET normalized_value_json = :v WHERE field_id = :f", v=f'"{"9" * 501}"', f=text["field_id"])
    assert env.client.patch(url, headers=CLOSER, json={"normalized_value": "7.125"}).status_code == 200
    change = _audit_details(env, "artifact.field_confirmed")[-1]["changes"]["normalized_value_json"]
    assert set(change["old"]) == {"omitted_sha256"} and change["new"] == "7.125"


def test_reassessing_a_lender_explanation_is_audited(env):
    loan = f"/v1/loans/{LOAN}"
    question = post(env, loan + "/questions", {"explanation": "x", "question_text": "y?"}, who=CLOSER)
    explanation = post(env, f"{loan}/questions/{question['question_id']}/explanations", {"explanation_text": "z"}, who=CLOSER)
    for assessment in ("accepted", "rejected"):
        r = env.client.patch(f"{loan}/explanations/{explanation['explanation_id']}/assess", headers=CLOSER,
                             json={"assessment": assessment})
        assert r.status_code == 200, r.text
    assert [(d["old_assessment"], d["new_assessment"]) for d in _audit_details(env, "explanation.assessed")] == [
        (None, "accepted"), ("accepted", "rejected")]


def test_only_a_difference_the_server_can_compute_is_confirmed(env):
    loan = f"/v1/loans/{LOAN}"
    original, _ = _fields(env)
    document = json.loads((FIX / "scenario_a" / "closing_disclosure.json").read_text())
    before = document["closing_disclosure"]["fees"][2]["amount_minor"]
    document["closing_disclosure"]["fees"][2]["amount_minor"] = before + 700
    uploaded = env.client.post(loan + "/artifacts", headers=CLOSER, json={
        "kind": "closing_disclosure", "mime": "application/json", "filename": "revised.json",
        "content_base64": base64.b64encode(json.dumps(document).encode()).decode()})
    assert uploaded.status_code == 202, uploaded.text
    env.worker.run_until_idle()
    revised = uploaded.json()["artifact_id"]
    fields = env.client.get(f"/v1/artifacts/{revised}/evidence", headers=CLOSER).json()["fields"]
    field = next(f for f in fields if f["source_region"]["json_pointer"] == "/closing_disclosure/fees/2/amount_minor")
    question = post(env, loan + "/questions", {"explanation": "x", "question_text": "y?"}, who=CLOSER)
    link = {"question_id": question["question_id"], "artifact_id": revised, "field_id": field["field_id"],
            "discrepancy_type": "arithmetic"}

    def outcome():
        r = env.client.get(loan + "/financial-outcome", headers=CLOSER).json()
        return r["confirmed_differences"], r["total_discrepancy_amount_minor"]
    for invented in ({"difference_minor": 999999},
                     {"original_value": "0", "revised_value": str(before + 700), "difference_minor": before + 700},
                     {"original_value": str(before), "revised_value": str(before + 700), "difference_minor": 1}):
        post(env, loan + "/discrepancies", {**link, **invented}, who=CLOSER)
    assert outcome() == (0, 0)
    post(env, loan + "/discrepancies", {**link, "original_value": str(before), "revised_value": str(before + 700),
                                        "difference_minor": 700}, who=CLOSER)
    assert outcome() == (1, 700)
