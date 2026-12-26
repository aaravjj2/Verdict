"""A case made only to compare documents runs no closing check and asks nobody for anything."""

import base64
import json
from datetime import date, timedelta

import pytest
from fastapi.testclient import TestClient

from mortgage import organizations
from mortgage.api.app import create_app
from mortgage.db import Database, Settings
from mortgage.services import accounts
from mortgage.worker.main import Worker
from tests.conftest import FIX, Env

ORIGIN = {"Origin": "http://127.0.0.1", "X-Verdict-Request": "1"}


def signed_in(client, response):
    assert response.status_code == 200, response.text
    cookie = response.cookies[accounts.COOKIE]
    client.cookies.clear()
    return {**ORIGIN, "Cookie": f"{accounts.COOKIE}={cookie}"}


@pytest.fixture
def workspace(tmp_path, database_url):
    """An invite-only organization with a closer and an approver."""
    settings = Settings(database_url, tmp_path / "artifacts", False, b"test-only")
    db = Database(database_url)
    client = TestClient(create_app(settings, db), base_url="http://127.0.0.1")
    tenant = organizations.initialize(db, "Synthetic Lender")["tenant_id"]
    accept = lambda invite: signed_in(client, client.post("/v1/invitations/accept", headers=ORIGIN, json={
        "invitation_code": invite["invitation_code"], "passphrase": "synthetic closing account"}))
    admin = accept(accounts.bootstrap_admin(db, tenant, "admin", "Synthetic admin"))
    who = {}
    for role in ("closer", "approver"):
        invite = client.post("/v1/organization/invitations", headers=admin,
                             json={"subject": role, "display_name": f"Synthetic {role}", "role": role})
        assert invite.status_code == 201, invite.text
        who[role] = accept(invite.json())
    yield Env(client, db, settings, Worker(db, settings, worker_id="test-worker")), who
    db.engine.dispose()


def create(env, who, ref="SYN-VERIFY-1", **extra):
    body = {"external_ref": ref, "terms": {"closing_date": str(date.today() + timedelta(days=45)), "principal_minor": 40000000,
                                           "note_rate_pct": "6.500", "payment_minor": 252853, "term_months": 360}, **extra}
    return env.client.post("/v1/loans", json=body, headers={**who["closer"], "Idempotency-Key": ref})


def upload_document(env, who, loan, kind):
    document = json.loads((FIX / "scenario_a" / "closing_disclosure.json").read_text(encoding="utf-8"))
    if kind == "loan_estimate":
        body = document.pop("closing_disclosure")
        body["fees"][2]["amount_minor"] -= 100
        document.update(artifact_kind=kind, loan_estimate=body)
    document["loan_external_ref"] = loan["external_ref"]
    response = env.client.post(f"/v1/loans/{loan['loan_id']}/artifacts", headers=who["closer"], json={
        "kind": kind, "mime": "application/json", "filename": f"{kind}.json",
        "content_base64": base64.b64encode(json.dumps(document).encode()).decode()})
    assert response.status_code == 202, response.text
    env.worker.run_until_idle()
    return response.json()["artifact_id"]


def test_comparison_case_is_never_checked_or_counted(workspace):
    env, who = workspace
    before = env.client.get("/v1/dashboard", headers=who["closer"]).json()
    response = create(env, who, purpose="COMPARISON")
    assert response.status_code == 201, response.text
    loan = response.json()
    loan_id = loan["loan_id"]
    estimate = upload_document(env, who, loan, "loan_estimate")
    disclosure = upload_document(env, who, loan, "closing_disclosure")

    loan = env.loan(loan_id, who['closer'])
    assert (loan["readiness"], loan["readiness_reason"], loan["version"]) == ("COMPARISON_ONLY", None, 1)
    assert loan["latest_evaluation_id"] is None and loan["blocking_reasons"] == []
    assert loan["allowed_actions"] == ["UPLOAD_ARTIFACT"]
    assert loan["snapshot"]["disclosures"] == {"le": None, "cd": None}
    assert loan["workflow"]["stage"] == "COMPARISON_ONLY" and loan["workflow"]["next_action_for_role"] is None
    assert loan["workflow"]["missing_information"] == []

    compared = env.client.get(f"/v1/loans/{loan_id}/documents/compare?artifact1={estimate}&artifact2={disclosure}", headers=who["approver"])
    assert compared.status_code == 200 and compared.json()["summary"]["added"] + compared.json()["summary"]["changed"] > 0

    queue = env.client.get("/v1/queue", headers=who["closer"]).json()
    assert all(item.get("loan_id") != loan_id for item in queue["items"])
    after = env.client.get("/v1/dashboard", headers=who["closer"]).json()
    assert after["held_count"] == before["held_count"]
    assert after["by_readiness"]["COMPARISON_ONLY"] == 1
    assert after["open_blocking_finding_count"] == before["open_blocking_finding_count"]
    row = next(i for i in env.client.get("/v1/portfolio", headers=who["closer"]).json()["items"] if i["loan_id"] == loan_id)
    assert row["readiness"] == "COMPARISON_ONLY" and row["principal_minor"] is None and row["note_rate_pct"] is None
    listed = lambda readiness: [i["loan_id"] for i in env.client.get(f"/v1/loans?readiness={readiness}", headers=who["closer"]).json()["items"]]
    assert loan_id in listed("COMPARISON_ONLY") and loan_id not in listed("COLLECTING") and loan_id not in listed("HELD")


def test_comparison_case_refuses_closing_steps(workspace):
    env, who = workspace
    loan_id = create(env, who, purpose="COMPARISON").json()["loan_id"]
    attempts = [
        ("post", "evaluations", {"expected_version": 1}),
        ("post", "proposals", {"action_type": "PROPOSE_READY_FOR_EXTERNAL_REVIEW", "expected_version": 1, "ops": [], "reason": "test"}),
        ("post", "tasks", {"kind": "INSURANCE_BINDER", "assignee_principal_id": "insurer"}),
        ("patch", "", {"expected_version": 1, "terms": {"closing_date": "2027-03-01", "principal_minor": 1000000,
                                                        "note_rate_pct": "6.000", "payment_minor": 6000, "term_months": 360}}),
    ]
    for method, path, body in attempts:
        response = getattr(env.client, method)(f"/v1/loans/{loan_id}" + (f"/{path}" if path else ""), json=body,
                                               headers={**who["closer"], "Idempotency-Key": f"refused-{path}"})
        assert response.status_code == 409, (path, response.text)
        assert response.json()["code"] == "COMPARISON_ONLY", (path, response.text)
    run = env.client.post("/v1/agent-runs", headers=who["closer"], json={
        "agent_kind": "closing_coordinator", "loan_id": loan_id, "network_name": "test", "consent": {"granted": True}})
    assert run.status_code == 409 and run.json()["code"] == "COMPARISON_ONLY", run.text
    assert env.loan(loan_id, who['closer'])["version"] == 1


def test_purpose_is_validated_and_defaults_to_closing(workspace):
    env, who = workspace
    assert create(env, who, "SYN-BAD-1", purpose="OTHER").status_code == 422
    fee = {"fee_key": "origination_fee", "label": "Origination fee", "section": "A", "amount_minor": 100, "tolerance_category": "ZERO",
           "provider_choice": "NOT_SHOPPABLE", "payer": "BORROWER", "finance_charge": True}
    estimate = {"revision": 1, "issued_on": str(date.today()), "fees": [fee],
                "disclosed": {"apr_pct": "6.600", "finance_charge_minor": 100, "amount_financed_minor": 100}}
    good = create(env, who, "SYN-GOOD-2", loan_estimate=estimate)
    assert good.status_code == 201, good.text
    assert create(env, who, "SYN-BAD-2", purpose="COMPARISON", loan_estimate=estimate).status_code == 422
    ordinary = create(env, who, "SYN-PLAIN-1").json()
    assert ordinary["readiness"] == "COLLECTING" and ordinary["workflow"]["stage"] == "LOAN_ESTIMATE_REQUIRED"


def test_a_workspace_without_cases_opens(workspace):
    # PostgreSQL refuses an empty list whose type nobody named.
    env, who = workspace
    for person in who.values():
        for path in ("/v1/dashboard", "/v1/loans", "/v1/approvals"):
            response = env.client.get(path, headers=person)
            assert response.status_code == 200, (path, response.text)
