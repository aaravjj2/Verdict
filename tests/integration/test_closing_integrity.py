"""The case's own next step agrees with the work queue while a counterparty request is outstanding.

The queue already reported an open binder request as waiting on the insurer; the case workflow kept
recommending another request to the closer. Both now read the same open, unexpired tasks."""
from __future__ import annotations

import base64
import json
import uuid
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient

from mortgage import organizations
from mortgage.api.app import create_app
from mortgage.db import ROOT, Database, Settings, clock
from mortgage.worker.main import Worker


def _auth(identity):
    # Every write carries its own idempotency key; reads ignore it.
    return {"Authorization": f"Bearer {identity['token']}", "Idempotency-Key": uuid.uuid4().hex}


@pytest.fixture
def held_case(tmp_path):
    """A real (non-demonstration) workspace: one loan, its estimate and disclosure, one evaluation."""
    settings = Settings(f"sqlite:///{tmp_path / 'workspace.db'}", tmp_path / "artifacts", False, b"test-only")
    db = Database(settings.database_url)
    sample = ROOT / "fixtures" / "synthetic" / "scenario_a"
    baseline = json.loads((sample / "loan.json").read_bytes())
    disclosure = json.loads((sample / "closing_disclosure.json").read_bytes())
    disclosure["loan_external_ref"] = "SYN-INTEGRITY-1"
    terms = {key: baseline["loan"][key] for key in ("closing_date", "principal_minor", "note_rate_pct", "payment_minor", "term_months")}
    with TestClient(create_app(settings, db), base_url="http://127.0.0.1") as client:
        tenant = organizations.initialize(db, "Synthetic closing office")["tenant_id"]
        closer, insurer, approver = [organizations.enroll(db, tenant, role, role, role, 720)
                                     for role in ("closer", "insurance_peer", "approver")]
        loan = client.post("/v1/loans", headers=_auth(closer),
                           json={"external_ref": "SYN-INTEGRITY-1", "terms": terms}).json()
        path = f"/v1/loans/{loan['loan_id']}"
        client.patch(path, headers=_auth(closer), json={"expected_version": 1, "loan_estimate": baseline["disclosures"]["le"]})
        client.post(path + "/artifacts", headers=_auth(closer), json={
            "kind": "closing_disclosure", "mime": "application/json", "filename": "synthetic-disclosure",
            "content_base64": base64.b64encode(json.dumps(disclosure).encode()).decode()})
        Worker(db, settings).run_until_idle()
        version = client.get(path, headers=_auth(closer)).json()["version"]
        assert client.post(path + "/evaluations", headers=_auth(closer), json={"expected_version": version}).status_code == 200
        client.approver = approver
        yield client, path, closer, insurer


def test_an_open_request_is_waiting_on_its_counterparty(held_case):
    client, path, closer, insurer = held_case
    before = client.get(path, headers=_auth(closer)).json()["workflow"]
    assert before["stage"] == "EXCEPTION_REVIEW" and before["responsible_role"] == "closer"
    assert before["next_action"] == "REQUEST_EVIDENCE" and before["awaiting"] == []

    task = client.post(path + "/tasks", headers=_auth(closer), json={
        "kind": "INSURANCE_BINDER", "assignee_principal_id": insurer["principal_id"], "instructions": "Provide the binder."})
    assert task.status_code == 201, task.text
    task = task.json()
    waiting = client.get(path, headers=_auth(closer)).json()["workflow"]
    assert waiting["stage"] == "EXCEPTION_REVIEW"  # published stage names are unchanged
    assert (waiting["responsible_role"], waiting["next_action_for_role"]) == ("insurance_peer", "SUBMIT_EVIDENCE")
    assert waiting["next_action"] is None and waiting["actionable_by_me"] is False
    assert [(a["task_id"], a["role"]) for a in waiting["awaiting"]] == [(task["task_id"], "insurance_peer")]
    # The closer keeps every operation; only the recommendation changed.
    assert "PROPOSE_CORRECTION" in waiting["available_operations"]
    # The work queue says the same thing.
    [item] = client.get("/v1/queue", headers=_auth(closer)).json()["items"]
    assert item["waiting_on"]["role"] == "insurance_peer"

    submitted = client.post(f"/v1/tasks/{task['task_id']}/submissions", headers=_auth(insurer), json={"fields": {
        "binder_status": "BOUND", "coverage_amount_minor": 42000000, "effective_date": "2026-12-10"}})
    assert submitted.status_code in (200, 201), submitted.text
    answered = client.get(path, headers=_auth(closer)).json()["workflow"]
    assert answered["awaiting"] == [] and answered["responsible_role"] == "closer"


def test_an_expired_request_no_longer_holds_the_case_for_the_counterparty(held_case):
    client, path, closer, insurer = held_case
    created = client.post(path + "/tasks", headers=_auth(closer), json={
        "kind": "INSURANCE_BINDER", "assignee_principal_id": insurer["principal_id"]})
    assert created.status_code == 201, created.text
    try:
        clock.offset = timedelta(days=4)  # past the request's expiry, within the session
        expired = client.get(path, headers=_auth(closer)).json()["workflow"]
        assert expired["awaiting"] == [] and expired["responsible_role"] == "closer"
    finally:
        clock.offset = timedelta(0)


def test_the_directory_offers_only_counterparties_a_request_can_be_assigned_to(held_case):
    """An invited, request-scoped account answers its one request; it is not a standing assignee.
    The directory (and so the automation's eligible assignees) now agrees with the task write."""
    client, path, closer, insurer = held_case
    invited = client.post(path + "/counterparty-invitations", headers=_auth(closer),
                          json={"display_name": "Synthetic binder desk", "kind": "INSURANCE_BINDER"})
    assert invited.status_code == 201, invited.text
    scoped = client.post("/v1/invitations/accept", headers={"Origin": "http://127.0.0.1", "X-Verdict-Request": "1"},
                         json={"invitation_code": invited.json()["invitation_code"], "passphrase": "synthetic-binder-desk-passphrase"})
    assert scoped.status_code in (200, 201), scoped.text
    task = client.get(f"/v1/tasks/{invited.json()['task_id']}", headers=_auth(closer)).json()
    scoped_id = task["assignee_principal_id"]
    listed = {p["principal_id"] for p in client.get("/v1/directory", headers=_auth(closer)).json()["counterparties"]}
    assert insurer["principal_id"] in listed and scoped_id not in listed
    refused = client.post(path + "/tasks", headers=_auth(closer), json={"kind": "INSURANCE_BINDER", "assignee_principal_id": scoped_id})
    assert refused.status_code == 422 and "INVALID_ASSIGNEE" in refused.text


def test_automation_waits_on_a_proposal_a_person_already_made(held_case):
    from mortgage.automation import INFERENCE_LABEL
    client, path, closer, insurer = held_case
    preview = client.get(path + "/correction-preview", headers=_auth(closer)).json()
    made = client.post(path + "/proposals", headers=_auth(closer), json={
        "action_type": "CORRECTION", "expected_version": preview["expected_version"], "evaluation_id": preview["evaluation_id"],
        "ops": preview["suggested_ops"], "reason": "Cure and corrected terms per reconciliation"})
    assert made.status_code == 201, made.text
    run = client.post("/v1/agent-runs", headers=_auth(closer), json={
        "agent_kind": "closing_coordinator", "loan_id": path.rsplit("/", 1)[1], "objective": "Advance the file",
        "network_name": "offline_automation", "inference": INFERENCE_LABEL,
        "consent": {"granted": True, "statement": "closer authorizes", "origins": []}})
    assert run.status_code == 201, run.text
    out = client.post(f"/v1/agent-runs/{run.json()['run_id']}/automation/resume", headers=_auth(closer), json={}).json()
    assert out["status"] == "WAITING_FOR_HUMAN" and out["pending"] is None, out
    assert out["waiting"]["rule"] == "PROPOSAL.AWAIT_DECISION"
    assert out["waiting"]["watch"]["proposal_ids"] == [made.json()["proposal_id"]]
    pending = [p for p in client.get(path + "/proposals", headers=_auth(closer)).json()["items"] if p["status"] == "PENDING_REVIEW"]
    assert len(pending) == 1  # no second proposal was stacked


def test_every_viewer_sees_the_same_responsible_step(held_case):
    """The closer's next step is the case's, not the viewer's: an approver reads it but cannot take it."""
    client, path, closer, _ = held_case
    mine = client.get(path, headers=_auth(closer)).json()["workflow"]
    theirs = client.get(path, headers=_auth(client.approver)).json()["workflow"]
    assert mine["next_action_for_role"] == theirs["next_action_for_role"] == "REQUEST_EVIDENCE"
    assert theirs["responsible_role"] == "closer" and theirs["actionable_by_me"] is False and theirs["next_action"] is None
    assert mine["actionable_by_me"] is True and mine["next_action"] == "REQUEST_EVIDENCE"
