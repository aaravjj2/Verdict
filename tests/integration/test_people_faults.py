"""People and access faults found in the second audit: auditor reads, sign-in names, withdrawn requests, open streams."""
from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from mortgage import organizations
from mortgage.api.app import create_app
from mortgage.db import Database, Settings, clock, dumps, insert
from mortgage.errors import RateLimited
from mortgage.services import accounts

ORIGIN = {"Origin": "http://127.0.0.1", "X-Verdict-Request": "1"}
PASSPHRASE = "synthetic closing account"
TERMS = {"closing_date": "2026-12-31", "principal_minor": 40000000, "note_rate_pct": "6.500",
         "payment_minor": 252853, "term_months": 360}


@pytest.fixture
def org(tmp_path, database_url):
    settings = Settings(database_url, tmp_path / "artifacts", False, b"test-only")
    db = Database(database_url)
    client = TestClient(create_app(settings, db), base_url="http://127.0.0.1")
    tenant = organizations.initialize(db, "Synthetic Lender")["tenant_id"]

    def accept(code):
        r = client.post("/v1/invitations/accept", headers=ORIGIN, json={"invitation_code": code, "passphrase": PASSPHRASE})
        assert r.status_code == 200, r.text
        cookie = r.cookies[accounts.COOKIE]
        client.cookies.clear()
        return {**ORIGIN, "Cookie": f"{accounts.COOKIE}={cookie}"}

    who = {"admin": accept(accounts.bootstrap_admin(db, tenant, "admin", "A")["invitation_code"])}
    ids = {}
    for role in ("closer", "auditor"):
        invited = client.post("/v1/organization/invitations", headers=who["admin"],
                              json={"subject": f"{role}.x", "display_name": role, "role": role}).json()
        who[role], ids[role] = accept(invited["invitation_code"]), invited["principal_id"]
    loan = client.post("/v1/loans", headers={**who["closer"], "Idempotency-Key": "loan"},
                       json={"external_ref": "SYN-A", "terms": TERMS})
    assert loan.status_code == 201, loan.text
    yield type("Org", (), {"client": client, "db": db, "tenant": tenant, "who": who, "ids": ids,
                           "accept": staticmethod(accept), "loan": loan.json()["loan_id"]})
    db.engine.dispose()


def request_binder(org, key="task"):
    r = org.client.post(f"/v1/loans/{org.loan}/counterparty-invitations",
                        headers={**org.who["closer"], "Idempotency-Key": key},
                        json={"display_name": "Synthetic Insurer", "kind": "INSURANCE_BINDER"})
    assert r.status_code == 201, r.text
    return r.json()


def test_an_auditor_reads_requests_and_nothing_more_follows(org):
    task = request_binder(org)["task_id"]
    auditor = org.who["auditor"]
    listed = org.client.get(f"/v1/loans/{org.loan}/tasks", headers=auditor)
    assert listed.status_code == 200, listed.text
    assert [t["task_id"] for t in listed.json()["items"]] == [task]
    assert "invite_" not in listed.text
    one = org.client.get(f"/v1/tasks/{task}", headers=auditor)
    assert one.status_code == 200 and "invite_" not in one.text
    actions = org.client.get("/v1/me", headers=auditor).json()["actions"]
    assert not [a for a in actions if a.startswith("task.") and a != "task.read_any"]
    keyed = {**auditor, "Idempotency-Key": "no"}
    assert org.client.post(f"/v1/loans/{org.loan}/counterparty-invitations", headers=keyed,
                           json={"display_name": "X", "kind": "INSURANCE_BINDER"}).status_code == 403
    assert org.client.post(f"/v1/tasks/{task}/access/revoke", headers=keyed, json={}).status_code == 403
    assert org.client.post(f"/v1/tasks/{task}/submissions", headers=keyed,
                           json={"fields": {"binder_status": "PENDING"}}).status_code in (403, 404)
    assert org.client.get("/v1/assigned-tasks", headers=auditor).status_code == 403


def test_recovery_and_the_list_of_people_name_the_user_id(org):
    admin = org.who["admin"]
    items = org.client.get("/v1/organization/members", headers=admin).json()["items"]
    assert {m["subject"] for m in items} == {"admin", "closer.x", "auditor.x"}
    reset = org.client.post(f"/v1/organization/members/{org.ids['closer']}/reset", headers=admin)
    assert reset.status_code == 201, reset.text
    assert (reset.json()["subject"], reset.json()["role"]) == ("closer.x", "closer")
    assert org.client.get("/v1/organization/members", headers=org.who["closer"]).status_code == 403


def test_a_counterparty_is_told_how_to_return_and_that_a_request_was_withdrawn(org):
    invited = request_binder(org)
    peer = org.accept(invited["invitation_code"])
    me = org.client.get("/v1/me", headers=peer).json()
    assert (me["tenant_id"], me["login_subject"]) == (org.tenant, invited["login_subject"])
    assert "login_subject" not in org.client.get("/v1/me", headers=org.who["closer"]).json()
    again = org.client.post("/v1/session/login", headers=ORIGIN, json={
        "tenant_id": me["tenant_id"], "subject": me["login_subject"], "passphrase": PASSPHRASE})
    assert again.status_code == 200, again.text
    org.client.cookies.clear()

    revoked = org.client.post(f"/v1/tasks/{invited['task_id']}/access/revoke",
                              headers={**org.who["closer"], "Idempotency-Key": "revoke"}, json={})
    assert revoked.status_code == 200, revoked.text
    late = org.client.post(f"/v1/tasks/{invited['task_id']}/submissions", headers={**peer, "Idempotency-Key": "late"},
                           json={"fields": {"binder_status": "PENDING"}})
    assert (late.status_code, late.json()["code"]) == (401, "REQUEST_WITHDRAWN"), late.text


@pytest.mark.parametrize("end", ["deactivate", "sign out"])
def test_an_open_event_stream_ends_with_its_session(org, end):
    auditor = org.who["auditor"]
    done = []

    def later():
        time.sleep(1)
        if end == "deactivate":
            done.append(org.client.patch(f"/v1/organization/members/{org.ids['auditor']}",
                                         headers=org.who["admin"], json={"active": False}).status_code)
        else:
            done.append(org.client.post("/v1/session/logout", headers=auditor).status_code)
        request_binder(org)  # emits task.created on this loan

    thread = threading.Thread(target=later)
    thread.start()
    stream = org.client.get(f"/v1/loans/{org.loan}/events?wait=4", headers=auditor)
    thread.join()
    assert stream.status_code == 200 and done[0] in (200, 204)
    assert "loan.created" in stream.text and "task." not in stream.text, stream.text


def test_a_showcase_persona_keeps_its_one_click_entry(org):
    admin = org.who["admin"]
    with org.db.tx() as conn:
        insert(conn, "showcase_visit", {
            "visit_id": "visit-test", "tenant_id": org.tenant, "token_hash": "x" * 64, "status": "ready",
            "manifest_json": dumps({"personas": [{"key": "closer", "subject": "closer.x"}]}), "error": None,
            "created_at": clock.iso(), "expires_at": clock.iso()})
    words = "The demonstration's own people stay as they are. Invite someone to try this."
    member = f"/v1/organization/members/{org.ids['closer']}"
    for response in (org.client.post(member + "/reset", headers=admin),
                     org.client.patch(member, headers=admin, json={"active": False})):
        assert response.status_code == 409 and response.json()["message"] == words, response.text
    assert org.client.get("/v1/me", headers=org.who["closer"]).status_code == 200
    # Somebody the visitor invited is theirs to change.
    other = f"/v1/organization/members/{org.ids['auditor']}"
    assert org.client.post(other + "/reset", headers=admin).status_code == 201
    assert org.client.patch(other, headers=admin, json={"active": False}).status_code == 200


def test_people_signing_in_at_the_same_moment_wait_their_turn():
    with ThreadPoolExecutor(12) as pool:
        assert len(set(pool.map(lambda _: accounts.digest_password("a synthetic passphrase", "00" * 16), range(12)))) == 1


def test_a_sign_in_is_still_refused_when_the_wait_is_too_long(monkeypatch):
    monkeypatch.setattr(accounts, "_PASSWORD_SLOTS", threading.BoundedSemaphore(1))
    monkeypatch.setattr(accounts, "PASSWORD_WAIT_SECONDS", 0.01)
    with accounts._PASSWORD_SLOTS, pytest.raises(RateLimited):
        accounts.digest_password("a synthetic passphrase", "00" * 16)


def test_a_stale_page_changes_nothing_about_someone_who_has_joined(org):
    member = f"/v1/organization/members/{org.ids['auditor']}"
    for change in ({"active": False}, {"role": "approver"}):
        r = org.client.patch(member, headers=org.who["admin"], json={**change, "expect_unregistered": True})
        assert (r.status_code, r.json().get("code")) == (409, "ALREADY_JOINED"), r.text
    assert org.client.get("/v1/me", headers=org.who["auditor"]).json()["role"] == "auditor"
    invited = org.client.post("/v1/organization/invitations", headers=org.who["admin"],
                              json={"subject": "new.person", "display_name": "New", "role": "closer"}).json()
    r = org.client.patch(f"/v1/organization/members/{invited['principal_id']}", headers=org.who["admin"],
                         json={"active": False, "expect_unregistered": True})
    assert r.status_code == 200, r.text


def test_a_stale_page_issues_no_recovery_code_for_someone_who_has_joined(org):
    reset = f"/v1/organization/members/{org.ids['auditor']}/reset"
    r = org.client.post(reset, headers=org.who["admin"], json={"expect_unregistered": True})
    assert (r.status_code, r.json().get("code")) == (409, "ALREADY_JOINED"), r.text
    assert org.client.post(reset, headers=org.who["admin"], json={}).status_code == 201  # a true recovery
    invited = org.client.post("/v1/organization/invitations", headers=org.who["admin"],
                              json={"subject": "new.person", "display_name": "New", "role": "closer"}).json()
    r = org.client.post(f"/v1/organization/members/{invited['principal_id']}/reset", headers=org.who["admin"],
                        json={"expect_unregistered": True})
    assert r.status_code == 201, r.text
