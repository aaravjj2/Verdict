"""Administrative revocation of a task-scoped counterparty credential, and what it must not touch.

Before this route existed a lender had no way to end a counterparty's access: `GET /v1/organization/members`
returns only human members, no task could be closed, and the only observed "revocation" was a code that had
already been used (replay) or a browser that had signed out. Neither is an administrative control.

The contract under test: the permission is `task.revoke_access`, held by the closing role that issues these
requests and by no service principal; an authorized lender may terminate further counterparty access to one
request; the counterparty can then read no task of that request, read no receipt of it and submit nothing; the
lender's task, submissions and audit trail stay intact and readable; a counterparty's *other* tasks and
sessions, and any other counterparty, are untouched; repeating the call is safe; and a submission racing the
revocation cannot leave a half state.
"""

from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from threading import Event
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from mortgage import organizations
from mortgage.api.app import create_app
from mortgage.db import ROOT, Database, Settings, all_rows, clock, execute, one
from mortgage.worker.main import Worker

PASS = "synthetic-passphrase-2026"
ORIGIN = "http://127.0.0.1"


def read(response, status: int = 200):
    assert response.status_code == status, response.text
    return response.json()


def bearer(identity: dict) -> dict[str, str]:
    return {"Authorization": f"Bearer {identity['token']}"}


def browser(headers: dict[str, str] | None = None) -> dict[str, str]:
    return {"Origin": ORIGIN, "x-verdict-request": "1", **(headers or {})}


@pytest.fixture
def world(tmp_path, database_url):
    clock.offset = timedelta(0)
    settings = Settings(database_url, tmp_path / "artifacts", False, b"test-only")
    db = Database(settings.database_url)
    db.migrate()
    tenant = organizations.initialize(db, "Synthetic revocation office")["tenant_id"]
    closer = organizations.enroll(db, tenant, "closer", "Casey Closer", "closer", 1)
    app = create_app(settings, db)
    yield {"settings": settings, "db": db, "tenant": tenant, "closer": closer,
           "app": app, "closer_client": TestClient(app, base_url=ORIGIN)}
    db.engine.dispose()


def make_loan(world, ref: str = "SYN-REVOKE-0001") -> str:
    sample = json.loads((ROOT / "fixtures" / "synthetic" / "scenario_a" / "loan.json").read_bytes())
    terms = {key: sample["loan"][key] for key in
             ("closing_date", "principal_minor", "note_rate_pct", "payment_minor", "term_months")}
    loan = read(world["closer_client"].post("/v1/loans", headers={**bearer(world["closer"]), "Idempotency-Key": f"loan-{ref}"},
                                            json={"external_ref": ref, "terms": terms,
                                                  "loan_estimate": sample["disclosures"]["le"]}), 201)
    return loan["loan_id"]


def invite(world, loan_id: str, kind: str, name: str, key: str) -> dict:
    body = {"display_name": name, "kind": kind, "expires_in_seconds": 3600,
            "fee_key": "title_settlement_fee" if kind == "TITLE_FEE_REVISION" else None}
    body = {k: v for k, v in body.items() if v is not None}
    return read(world["closer_client"].post(f"/v1/loans/{loan_id}/counterparty-invitations",
                                            headers=browser({**bearer(world["closer"]), "Idempotency-Key": key}),
                                            json=body), 201)


def accept(world, invitation_code: str) -> TestClient:
    peer = TestClient(world["app"], base_url=ORIGIN)
    read(peer.post("/v1/invitations/accept", headers=browser(),
                   json={"invitation_code": invitation_code, "passphrase": PASS}), 200)
    return peer


def submission_fields(kind: str) -> dict:
    if kind == "TITLE_FEE_REVISION":
        return {"fee_key": "title_settlement_fee", "amount_minor": 95000, "reason": "synthetic revision"}
    return {"binder_status": "BOUND", "coverage_amount_minor": 40000000, "annual_premium_minor": 120000,
            "effective_date": "2026-12-01"}


def audit_events(world, loan_id: str, event_type: str) -> list[dict]:
    with world["db"].read() as conn:
        return all_rows(conn, "SELECT * FROM audit_event WHERE tenant_id = :t AND loan_id = :l AND event_type = :e",
                        t=world["tenant"], l=loan_id, e=event_type)


def assignee(world, task_id: str) -> str:
    with world["db"].read() as conn:
        return one(conn, "SELECT assignee_principal_id FROM task WHERE tenant_id = :t AND task_id = :k",
                   t=world["tenant"], k=task_id)["assignee_principal_id"]


def member_row(world, principal_id: str) -> dict:
    with world["db"].read() as conn:
        return dict(one(conn, "SELECT role, active, task_scope_id FROM membership WHERE tenant_id = :t AND principal_id = :p",
                        t=world["tenant"], p=principal_id))


def service_token(world, role: str) -> dict:
    """A credential for the workspace's service principal of this role, issued like any other session."""
    with world["db"].read() as conn:
        pid = one(conn, "SELECT principal_id FROM membership WHERE tenant_id = :t AND role = :r",
                  t=world["tenant"], r=role)["principal_id"]
    with world["db"].tx() as conn:
        return organizations._issue(conn, world["tenant"], pid, role, 1)


def test_service_principal_cannot_revoke(world):
    """The agent role holds task.read_any, which used to be the only gate on a consequential mutation."""
    loan_id = make_loan(world)
    invited = invite(world, loan_id, "INSURANCE_BINDER", "Insurance Desk", "cp-1")
    agent = service_token(world, "agent")
    assert agent["role"] == "agent"
    refused = TestClient(world["app"], base_url=ORIGIN).post(
        f"/v1/tasks/{invited['task_id']}/access/revoke", headers=browser(bearer(agent)), json={"reason": "agent"})
    assert refused.status_code == 403, refused.text
    assert member_row(world, assignee(world, invited["task_id"]))["task_scope_id"] == invited["task_id"]
    assert audit_events(world, loan_id, "task.access_revoked") == []


def test_lender_roles_are_explicit(world):
    """Only the closing role may revoke: an approver may read any task and still may not end one."""
    loan_id = make_loan(world)
    invited = invite(world, loan_id, "INSURANCE_BINDER", "Insurance Desk", "cp-1")
    approver = organizations.enroll(world["db"], world["tenant"], "approver", "Robin Approver", "approver", 1)
    auditor = organizations.enroll(world["db"], world["tenant"], "auditor", "Alex Auditor", "auditor", 1)
    client = TestClient(world["app"], base_url=ORIGIN)
    for identity in (approver, auditor):
        refused = client.post(f"/v1/tasks/{invited['task_id']}/access/revoke",
                              headers=browser(bearer(identity)), json={})
        assert refused.status_code == 403, (identity["role"], refused.text)
    assert client.post(f"/v1/tasks/{invited['task_id']}/access/revoke", headers=browser(), json={}).status_code == 401
    assert audit_events(world, loan_id, "task.access_revoked") == []


def test_revocation_ends_access_and_keeps_every_record(world):
    loan_id = make_loan(world)
    invited = invite(world, loan_id, "INSURANCE_BINDER", "Insurance Desk", "cp-1")
    peer = accept(world, invited["invitation_code"])
    task_id = invited["task_id"]
    read(peer.get(f"/v1/tasks/{task_id}"), 200)
    submitted = read(peer.post(f"/v1/tasks/{task_id}/submissions", headers=browser({"Idempotency-Key": "sub-1"}),
                               json={"fields": submission_fields("INSURANCE_BINDER")}), 201)
    submission_id = submitted["submission_id"]
    receipt = read(peer.get(f"/v1/tasks/{task_id}/submissions/{submission_id}"), 200)
    principal_id = receipt["submitted_by"]

    revoked = read(world["closer_client"].post(f"/v1/tasks/{task_id}/access/revoke",
                                               headers=browser(bearer(world["closer"])),
                                               json={"reason": "wrong desk handled this file"}), 200)
    assert revoked["revoked"] is True and revoked["already_revoked"] is False
    assert revoked["state"] == "EXPIRED" and revoked["access_revoked_at"], revoked
    assert revoked["principal_id"] == principal_id
    # This membership exists for this request alone, so it is deactivated with its sessions and invitation.
    assert revoked["membership_deactivated"] is True
    assert revoked["sessions_revoked"] >= 1 and revoked["submissions_preserved"] == 1
    assert revoked["reason"] == "wrong desk handled this file"
    assert revoked["audit_receipt"]
    member = member_row(world, principal_id)
    assert member["active"] == 0 and member["task_scope_id"] == task_id

    # The counterparty's live session is dead, and a credential issued afterwards authenticates to nothing.
    assert peer.get(f"/v1/tasks/{task_id}").status_code == 401
    with world["db"].tx() as conn:
        survivor = {"token": organizations._issue(conn, world["tenant"], principal_id, "insurance_peer", 1)["token"]}
    assert TestClient(world["app"], base_url=ORIGIN).get(f"/v1/tasks/{task_id}", headers=bearer(survivor)).status_code == 401
    # Defense in depth: if such a principal ever did reach the task service, its scope check still refuses.
    assert peer_may_access_with(world, principal_id, task_id) is False

    # The lender's records are intact and readable: task, submission, receipt and audit chain.
    lender_view = read(world["closer_client"].get(f"/v1/tasks/{task_id}", headers=bearer(world["closer"])), 200)
    assert lender_view["state"] == "EXPIRED" and lender_view["access_revoked"] is True
    assert [s["submission_id"] for s in lender_view["submissions"]] == [submission_id]
    lender_receipt = read(world["closer_client"].get(f"/v1/tasks/{task_id}/submissions/{submission_id}",
                                                     headers=bearer(world["closer"])), 200)
    assert lender_receipt["submission_id"] == submission_id and lender_receipt["receipt_source"] == "SERVER_RECORD"
    verification = read(world["closer_client"].get(f"/v1/loans/{loan_id}/audit/verify", headers=bearer(world["closer"])))
    assert verification["valid"] is True, verification
    revocation_events = audit_events(world, loan_id, "task.access_revoked")
    assert len(revocation_events) == 1
    envelope = json.loads(revocation_events[0]["envelope_json"])
    assert envelope["details"]["reason"] == "wrong desk handled this file"
    assert envelope["details"]["task_id"] == task_id and envelope["actor_ref"]

    repeat = read(world["closer_client"].post(f"/v1/tasks/{task_id}/access/revoke",
                                              headers=browser(bearer(world["closer"])), json={}), 200)
    assert repeat["already_revoked"] is True and repeat["sessions_revoked"] == 0 and repeat["audit_receipt"] is None
    assert len(audit_events(world, loan_id, "task.access_revoked")) == 1


def peer_may_access_with(world, principal_id: str, task_id: str) -> bool:
    from mortgage.services.tasks import peer_may_access
    row = member_row(world, principal_id)
    killed = SimpleNamespace(tenant_id=world["tenant"], principal_id=principal_id, role=row["role"],
                             task_scope_id=row["task_scope_id"], demo_mode=False, run_id=None)
    with world["db"].read() as conn:
        return peer_may_access(conn, killed, principal_id, task_id=task_id)


def test_shared_counterparty_keeps_other_tasks_and_sessions(world):
    """An organization-level counterparty holds several requests: ending one must not end the others."""
    other_loan = make_loan(world, "SYN-REVOKE-0002")
    peer_identity = organizations.enroll(world["db"], world["tenant"], "insurance-desk", "Insurance Desk",
                                         "insurance_peer", 8, counterparty_org="insurance-desk")
    client = TestClient(world["app"], base_url=ORIGIN)
    first = read(world["closer_client"].post(f"/v1/loans/{make_loan(world)}/tasks",
                                             headers=browser({**bearer(world["closer"]), "Idempotency-Key": "t-1"}),
                                             json={"kind": "INSURANCE_BINDER", "assignee_principal_id": peer_identity["principal_id"],
                                                   "expires_in_seconds": 3600}), 201)
    second = read(world["closer_client"].post(f"/v1/loans/{other_loan}/tasks",
                                              headers=browser({**bearer(world["closer"]), "Idempotency-Key": "t-2"}),
                                              json={"kind": "INSURANCE_BINDER", "assignee_principal_id": peer_identity["principal_id"],
                                                    "expires_in_seconds": 3600}), 201)
    read(client.get(f"/v1/tasks/{first['task_id']}", headers=bearer(peer_identity)), 200)
    read(client.get(f"/v1/tasks/{second['task_id']}", headers=bearer(peer_identity)), 200)

    revoked = read(world["closer_client"].post(f"/v1/tasks/{first['task_id']}/access/revoke",
                                               headers=browser(bearer(world["closer"])),
                                               json={"reason": "one request withdrawn"}), 200)
    assert revoked["membership_deactivated"] is False
    assert revoked["sessions_revoked"] == 0 and revoked["invitations_revoked"] == 0
    member = member_row(world, peer_identity["principal_id"])
    assert member["active"] == 1 and member["task_scope_id"] is None

    # The revoked request is gone from the counterparty's view, on detail *and* in its inbox...
    assert client.get(f"/v1/tasks/{first['task_id']}", headers=bearer(peer_identity)).status_code == 404
    assigned = read(client.get("/v1/assigned-tasks", headers=bearer(peer_identity)), 200)
    assert [item["task_id"] for item in assigned["items"]] == [second["task_id"]]
    # ...while the other request, on the other loan, is unaffected and still submittable with the same session.
    read(client.get(f"/v1/tasks/{second['task_id']}", headers=bearer(peer_identity)), 200)
    read(client.post(f"/v1/tasks/{second['task_id']}/submissions",
                     headers=browser({**bearer(peer_identity), "Idempotency-Key": "shared-sub"}),
                     json={"fields": submission_fields("INSURANCE_BINDER")}), 201)

    lender_view = read(world["closer_client"].get(f"/v1/tasks/{second['task_id']}", headers=bearer(world["closer"])), 200)
    assert lender_view["state"] == "VALIDATED" and lender_view["access_revoked"] is False


def test_other_counterparty_unaffected(world):
    loan_id = make_loan(world)
    first = invite(world, loan_id, "INSURANCE_BINDER", "First Desk", "cp-1")
    second = invite(world, loan_id, "INSURANCE_BINDER", "Second Desk", "cp-2")
    first_peer = accept(world, first["invitation_code"])
    second_peer = accept(world, second["invitation_code"])
    read(first_peer.get(f"/v1/tasks/{first['task_id']}"), 200)
    read(second_peer.get(f"/v1/tasks/{second['task_id']}"), 200)

    read(world["closer_client"].post(f"/v1/tasks/{first['task_id']}/access/revoke",
                                     headers=browser(bearer(world["closer"])), json={}), 200)
    read(second_peer.get(f"/v1/tasks/{second['task_id']}"), 200)
    read(second_peer.post(f"/v1/tasks/{second['task_id']}/submissions", headers=browser({"Idempotency-Key": "sub-2"}),
                          json={"fields": submission_fields("INSURANCE_BINDER")}), 201)
    assert first_peer.get(f"/v1/tasks/{first['task_id']}").status_code == 401


def test_concurrent_submission_and_revocation_leave_no_half_state(world):
    loan_id = make_loan(world)
    invited = invite(world, loan_id, "INSURANCE_BINDER", "Insurance Desk", "cp-1")
    peer = accept(world, invited["invitation_code"])
    read(peer.get(f"/v1/tasks/{invited['task_id']}"), 200)

    def submit():
        return peer.post(f"/v1/tasks/{invited['task_id']}/submissions",
                         headers=browser({"Idempotency-Key": "race-sub"}),
                         json={"fields": submission_fields("INSURANCE_BINDER")})

    def revoke():
        return world["closer_client"].post(f"/v1/tasks/{invited['task_id']}/access/revoke",
                                           headers=browser(bearer(world["closer"])), json={"reason": "race"})

    with ThreadPoolExecutor(max_workers=2) as threads:
        submissions = threads.submit(submit)
        revocations = threads.submit(revoke)
        submitted, revoked = submissions.result(), revocations.result()
    assert revoked.status_code == 200, revoked.text
    assert submitted.status_code in (201, 401, 404), submitted.text

    view = read(world["closer_client"].get(f"/v1/tasks/{invited['task_id']}", headers=bearer(world["closer"])), 200)
    with world["db"].read() as conn:
        receipts = all_rows(conn, "SELECT submission_id, state FROM task_submission WHERE tenant_id = :t AND task_id = :k",
                            t=world["tenant"], k=invited["task_id"])
    assert view["state"] == "EXPIRED" and view["access_revoked"] is True
    assert len(receipts) == (1 if submitted.status_code == 201 else 0)
    if submitted.status_code == 201:
        assert receipts[0]["state"] in ("VALIDATED", "REJECTED")
    assert len(audit_events(world, loan_id, "task.access_revoked")) == 1


def test_replay_after_revocation_is_refused(world):
    """A revoked peer cannot replay a submission Idempotency-Key to get a cached 201.

    Uses a task-scoped peer (via counterparty invitation) whose membership is manually
    reactivated after revocation to simulate an org-level peer that can still authenticate.
    `peer_may_access` must still block replay because `access_revoked_at` is set.
    Before the fix, `tasks.submit` returned the cached response from `idempotency.lookup`
    before reaching the `access_revoked_at` guard. Access checks now run before the
    idempotency lookup, so revocation closes the replay path.
    """
    loan_id = make_loan(world, "SYN-REPLAY-REVOKE")
    invited = invite(world, loan_id, "INSURANCE_BINDER", "Replay Desk", "cp-replay")
    peer = accept(world, invited["invitation_code"])
    task_id = invited["task_id"]

    first = read(peer.post(f"/v1/tasks/{task_id}/submissions", headers=browser({"Idempotency-Key": "sub-replay-1"}),
                           json={"fields": submission_fields("INSURANCE_BINDER")}), 201)
    submission_id = first["submission_id"]
    receipt = read(peer.get(f"/v1/tasks/{task_id}/submissions/{submission_id}"), 200)
    submitted_by = receipt["submitted_by"]

    revoked = read(world["closer_client"].post(f"/v1/tasks/{task_id}/access/revoke",
                                               headers=browser(bearer(world["closer"])),
                                               json={"reason": "replay test"}), 200)
    assert revoked["revoked"] is True

    # Reactivate the membership and clear task_scope to simulate an org-level peer
    # whose membership survives revocation and can still authenticate.
    with world["db"].tx() as conn:
        execute(conn, "UPDATE membership SET active = 1, task_scope_id = NULL WHERE tenant_id = :t AND principal_id = :p",
                t=world["tenant"], p=submitted_by)

    # Fresh credential for the same principal authenticates.
    with world["db"].tx() as conn:
        survivor = {"token": organizations._issue(conn, world["tenant"], submitted_by, "insurance_peer", 1)["token"]}

    # peer_may_access blocks because access_revoked_at is set → 404, not cached 201.
    replayed = TestClient(world["app"], base_url=ORIGIN).post(
        f"/v1/tasks/{task_id}/submissions",
        headers=browser({**bearer(survivor), "Idempotency-Key": "sub-replay-1"}),
        json={"fields": submission_fields("INSURANCE_BINDER")})
    assert replayed.status_code == 404, replayed.text


def test_concurrent_duplicate_submission_same_key(world):
    """Two concurrent submissions with same key + same payload: one succeeds, the other gets the replayed response.

    Before the fix, the losing request's `idempotency.store()` raised an unmapped
    `IntegrityError` (500) because non-drafts routes did not handle the unique-constraint
    race. `store()` is now wrapped with a `replay()` fallback, mirroring `drafts.py`.
    """
    loan_id = make_loan(world, "SYN-CONCUR-DUP")
    invited = invite(world, loan_id, "INSURANCE_BINDER", "Concur Desk", "cp-concur")
    peer = accept(world, invited["invitation_code"])
    task_id = invited["task_id"]

    body = {"fields": submission_fields("INSURANCE_BINDER")}
    headers = browser({"Idempotency-Key": "sub-concur-1"})

    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: peer.post(f"/v1/tasks/{task_id}/submissions", headers=headers, json=body),
                                range(2)))

    statuses = sorted(r.status_code for r in results)
    assert statuses == [201, 201], statuses
    ids = sorted(r.json()["submission_id"] for r in results)
    assert ids[0] == ids[1], "both responses must reference the same submission"
    replayed = [r for r in results if r.json().get("idempotent_replay")]
    assert len(replayed) == 1, "exactly one response must be the idempotent replay"


def test_same_idempotency_key_different_payload_is_conflicted(world):
    """Same key, different body → IDEMPOTENCY_KEY_REUSED (409), no second effect."""
    loan_id = make_loan(world, "SYN-KEY-MISMATCH")
    invited = invite(world, loan_id, "INSURANCE_BINDER", "Mismatch Desk", "cp-mismatch")
    peer = accept(world, invited["invitation_code"])
    task_id = invited["task_id"]

    binder = {"fields": submission_fields("INSURANCE_BINDER")}
    read(peer.post(f"/v1/tasks/{task_id}/submissions", headers=browser({"Idempotency-Key": "sub-mismatch"}),
                   json=binder), 201)

    wrong = {"fields": {"binder_status": "CANCELLED"}}
    r = peer.post(f"/v1/tasks/{task_id}/submissions",
                  headers=browser({"Idempotency-Key": "sub-mismatch"}), json=wrong)
    assert r.status_code == 409, r.text
    assert r.json()["code"] == "IDEMPOTENCY_KEY_REUSED", r.text


def test_deactivating_a_counterparty_closes_its_open_requests(world):
    """Otherwise the closing team waits for an answer nobody can give until the request lapses."""
    from mortgage.services import accounts
    admin_invite = accounts.bootstrap_admin(world["db"], world["tenant"], "admin", "Avery Administrator")
    admin = TestClient(world["app"], base_url=ORIGIN)
    read(admin.post("/v1/invitations/accept", headers=browser(), json={"invitation_code": admin_invite["invitation_code"], "passphrase": PASS}))
    loan_id = make_loan(world)
    asked = invite(world, loan_id, "INSURANCE_BINDER", "Ina Insurer", "ina")
    other = invite(world, loan_id, "INSURANCE_BINDER", "Ira Insurer", "ira")

    read(admin.patch(f"/v1/organization/members/{asked['principal_id']}", headers=browser(), json={"active": False}))

    tasks = {t["task_id"]: t for t in read(world["closer_client"].get(f"/v1/loans/{loan_id}/tasks", headers=bearer(world["closer"])))["items"]}
    assert (tasks[asked["task_id"]]["state"], tasks[asked["task_id"]]["access_revoked"]) == ("EXPIRED", True)
    assert tasks[other["task_id"]]["state"] == "INVITED"
    trail = read(world["closer_client"].get(f"/v1/loans/{loan_id}/audit", headers=bearer(world["closer"])))["items"]
    ended = [e for e in trail if e["event_type"] == "task.access_revoked"]
    assert [e["details"]["task_id"] for e in ended] == [asked["task_id"]]
    assert "administrator" in ended[0]["details"]["reason"]
    assert read(world["closer_client"].get(f"/v1/loans/{loan_id}/audit/verify", headers=bearer(world["closer"])))["valid"] is True
    # Doing it again writes nothing more to the case.
    read(admin.patch(f"/v1/organization/members/{asked['principal_id']}", headers=browser(), json={"active": False}))
    again = read(world["closer_client"].get(f"/v1/loans/{loan_id}/audit", headers=bearer(world["closer"])))["items"]
    assert len(again) == len(trail)


def test_ending_access_two_ways_at_once_does_not_deadlock(world, monkeypatch):
    """An administrator deactivates a counterparty while the closer ends its request. Both must finish."""
    from mortgage.services import accounts, tasks
    admin_invite = accounts.bootstrap_admin(world["db"], world["tenant"], "admin", "Avery Administrator")
    admin = TestClient(world["app"], base_url=ORIGIN)
    read(admin.post("/v1/invitations/accept", headers=browser(), json={"invitation_code": admin_invite["invitation_code"], "passphrase": PASS}))
    asked = invite(world, make_loan(world), "INSURANCE_BINDER", "Ina Insurer", "ina")
    member_locked, request_locked = Event(), Event()
    lock_member, end_access = accounts.lock_member, tasks._end_access

    def lock_member_then_wait(conn, db, tenant_id, principal_id):
        row = lock_member(conn, db, tenant_id, principal_id)
        if principal_id == asked["principal_id"]:
            member_locked.set()
            request_locked.wait(2)
        return row

    def wait_then_end_access(conn, ctx, loan, t, reason):
        request_locked.set()
        member_locked.wait(2)
        return end_access(conn, ctx, loan, t, reason)

    monkeypatch.setattr(accounts, "lock_member", lock_member_then_wait)
    monkeypatch.setattr(tasks, "_end_access", wait_then_end_access)
    with ThreadPoolExecutor(2) as pool:
        deactivated = pool.submit(admin.patch, f"/v1/organization/members/{asked['principal_id']}", headers=browser(), json={"active": False})
        revoked = pool.submit(world["closer_client"].post, f"/v1/tasks/{asked['task_id']}/access/revoke",
                              headers=browser(bearer(world["closer"])), json={"reason": "no longer needed"})
        read(deactivated.result()), read(revoked.result())
    assert member_row(world, asked["principal_id"])["active"] == 0
