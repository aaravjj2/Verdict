"""Faults that need two requests at once. A second transaction holds the rows the other writer would hold, so the
interleaving is the same on every run."""

from __future__ import annotations

import threading

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event

from mortgage import organizations
from mortgage.api.app import create_app
from mortgage.db import Settings, all_rows, execute, insert, loads, one
from mortgage.services import accounts, audit, sessions
from mortgage.services.loans import Ctx, lock_loan
from tests.conftest import CLOSER
from tests.integration.test_prd_backend import LOAN, SAM, boarded, future_utc, intake, post, ready_for_external_review, simulate


@pytest.fixture
def pg(env):
    if env.db.is_sqlite:
        pytest.skip("row locks and simultaneous writers need PostgreSQL")
    return env


def start(fn):
    """Run fn on a thread and give it time to finish or to block on a row lock."""
    out = {}

    def run():
        try:
            out["r"] = fn()
        except Exception as exc:  # reported by the assertion
            out["r"] = exc

    thread = threading.Thread(target=run)
    thread.start()
    thread.join(1.5)
    return thread, out


def finish(thread, out):
    thread.join(30)
    assert not thread.is_alive()
    return out["r"]


def soft(env):
    return TestClient(env.client.app, raise_server_exceptions=False)


@pytest.mark.parametrize("change, code", [
    ("UPDATE servicing_account SET do_not_contact = 1 WHERE servicing_account_id = :a", "DO_NOT_CONTACT"),
    ("UPDATE consent_record SET revoked_at = '2026-01-01T00:00:00Z' WHERE servicing_account_id = :a", "CONSENT_REQUIRED"),
])
def test_no_draft_after_a_withdrawal_that_is_committing(pg, change, code):
    acct = boarded(pg)
    a = acct["servicing_account_id"]
    _, report = intake(pg, acct)
    case = post(pg, "/v1/servicing/assistance-cases", {"hardship_report_id": report["hardship_report_id"],
                "trigger_type": "BORROWER_INITIATED_INBOUND", "contact_channel": "PHONE"}, key="case-1")
    body = {"case_id": case["case_id"], "template_key": "CASE_ACKNOWLEDGEMENT", "channel": "PHONE", "variables": {}}
    with pg.db.tx() as conn:  # what revoke_consent holds while it writes
        one(conn, "SELECT 1 AS x FROM servicing_account WHERE servicing_account_id = :a FOR UPDATE", a=a)
        execute(conn, change, a=a)
        running = start(lambda: soft(pg).post("/v1/servicing/outreach-drafts", headers=SAM, json=body))
    r = finish(*running)
    assert (r.status_code, r.json().get("code")) == (403, code), r.text


def test_case_takes_the_membership_before_the_account(pg):
    """Every other servicing write takes them in this order; the reverse deadlocks with a callback request."""
    acct = boarded(pg)
    _, report = intake(pg, acct)
    transactions: list[list[str]] = []

    def began(conn):
        transactions.append([])

    def ran(conn, cursor, statement, parameters, context, executemany):
        if "FOR UPDATE" in statement and transactions:
            transactions[-1].extend(t for t in ("membership", "servicing_account") if f"FROM {t} " in statement)

    event.listen(pg.db.engine, "begin", began)
    event.listen(pg.db.engine, "before_cursor_execute", ran)
    try:
        post(pg, "/v1/servicing/assistance-cases", {"hardship_report_id": report["hardship_report_id"],
             "trigger_type": "BORROWER_INITIATED_INBOUND", "contact_channel": "PHONE"}, key="case-1")
    finally:
        event.remove(pg.db.engine, "begin", began)
        event.remove(pg.db.engine, "before_cursor_execute", ran)
    locked = [t for t in transactions if "servicing_account" in t]
    assert locked and all(t[0] == "membership" for t in locked), transactions


@pytest.fixture
def workspace(pg, tmp_path):
    db = pg.db
    org = organizations.initialize(db, "Synthetic Lender")["tenant_id"]
    closer = organizations.enroll(db, org, "closer", "Closer", "closer", 24)
    app = create_app(Settings(pg.settings.database_url, tmp_path / "w", False, b"test-only", rate_limit_per_minute=10_000), db)
    return db, org, closer, TestClient(app, raise_server_exceptions=False, base_url="http://127.0.0.1")


def test_administrator_change_and_a_new_loan_do_not_deadlock(workspace):
    db, org, closer, client = workspace
    terms = {"closing_date": "2026-12-31", "principal_minor": 40000000, "note_rate_pct": "7.000", "payment_minor": 266121,
             "term_months": 360}
    headers = {"Authorization": f"Bearer {closer['token']}", "Idempotency-Key": "k"}
    with db.tx() as conn:  # require_admin: the organization, then the member being changed
        accounts.lock_org(conn, db, org)
        running = start(lambda: client.post("/v1/loans", headers=headers, json={"external_ref": "SYN-1", "terms": terms}))
        accounts.lock_member(conn, db, org, closer["principal_id"])
    r = finish(*running)
    assert r.status_code == 201, r.text


def test_two_new_loans_with_one_reference_at_once(workspace):
    db, org, closer, client = workspace
    other = organizations.enroll(db, org, "other", "Other", "closer", 24)
    terms = {"closing_date": "2026-12-31", "principal_minor": 40000000, "note_rate_pct": "7.000", "payment_minor": 266121,
             "term_months": 360}
    send = lambda who: lambda: client.post("/v1/loans", headers={"Authorization": f"Bearer {who['token']}", "Idempotency-Key": "k"},  # noqa: E731
                                           json={"external_ref": "SYN-1", "terms": terms})
    gate = threading.Barrier(2)
    results = []
    threads = [threading.Thread(target=lambda who=who: (gate.wait(), results.append(send(who)()))) for who in (closer, other)]
    [t.start() for t in threads]
    [t.join(30) for t in threads]
    assert sorted((r.status_code, r.json().get("code")) for r in results) == [(201, None), (409, "LOAN_REF_EXISTS")]


@pytest.mark.parametrize("operator", [
    lambda db, org, pid: organizations.rotate(db, org, pid, 1),
    organizations.revoke,
])
def test_operator_credential_commands_lock_only_the_member(workspace, operator):
    db, org, closer, _ = workspace
    with db.tx() as conn:
        accounts.lock_org(conn, db, org)
        thread, out = start(lambda: operator(db, org, closer["principal_id"]))
        waited = thread.is_alive()
    finish(thread, out)
    assert not waited and isinstance(out["r"], dict), out


def test_the_same_confirmation_twice_at_once_is_a_replay(pg):
    ready_for_external_review(pg)
    sent = simulate(pg)
    client = soft(pg)
    deliver = lambda: client.post("/v1/boarding/closing-confirmations", headers=CLOSER, json=sent)  # noqa: E731
    with pg.db.tx() as conn:  # both have looked for a prior event before either can board
        one(conn, "SELECT 1 AS x FROM loan WHERE loan_id = :l FOR UPDATE", l=LOAN)
        first, second = start(deliver), start(deliver)
    a, b = finish(*first), finish(*second)
    assert sorted((a.status_code, b.status_code)) == [200, 201], (a.text, b.text)
    replay = a if a.status_code == 200 else b
    assert replay.json()["idempotent_replay"] is True


def test_an_event_id_taken_meanwhile_by_another_loan_is_refused(pg):
    ready_for_external_review(pg)
    sent = simulate(pg)
    with pg.db.tx() as conn:  # another loan's delivery of the same event_id, not yet committed
        insert(conn, "external_closing_event", {
            "tenant_id": "tenant-demo", "event_id": sent["event_id"], "loan_id": "loan-demo-002", "issuer": "i", "key_id": "k",
            "is_synthetic_demo": 1, "final_loan_version": 1, "final_cd_state_digest": "d", "confirmed_at": "t",
            "event_hash": "h", "event_json": "{}", "signature": "s", "signature_verified": 1, "received_by": "r",
            "received_at": "t"})
        running = start(lambda: soft(pg).post("/v1/boarding/closing-confirmations", headers=CLOSER, json=sent))
    r = finish(*running)
    assert (r.status_code, r.json().get("code")) == (409, "EVENT_ID_REUSED"), r.text


def test_question_history_records_the_status_it_replaced(pg):
    q = pg.client.post(f"/v1/loans/{LOAN}/questions", headers=CLOSER, json={"explanation": "e", "question_text": "q"})
    qid = q.json()["question_id"]
    with pg.db.tx() as conn:  # another status change holding the loan
        one(conn, "SELECT 1 AS x FROM loan WHERE loan_id = :l FOR UPDATE", l=LOAN)
        execute(conn, "UPDATE financial_question SET status = 'confirmed' WHERE question_id = :q", q=qid)
        running = start(lambda: soft(pg).patch(f"/v1/loans/{LOAN}/questions/{qid}/status", headers=CLOSER,
                                               json={"status": "unresolved"}))
    r = finish(*running)
    assert r.status_code == 200, r.text
    with pg.db.read() as conn:
        rows = all_rows(conn, "SELECT envelope_json FROM audit_event WHERE event_type = 'question.status_changed'")
    assert [loads(x["envelope_json"])["details"]["old_status"] for x in rows] == ["confirmed"]


OFFER = {"lender_name": "Acme Bank", "external_ref": "OFR-1", "note_rate_pct": "7.000", "principal_minor": 40_000_000,
         "term_months": 360, "monthly_payment_minor": 266121}


def offer(env, **changes):
    return env.client.post(f"/v1/loans/{LOAN}/offers", headers=CLOSER, json={**OFFER, **changes})


def test_an_offer_whose_payment_does_not_repay_is_refused(env):
    r = offer(env, monthly_payment_minor=1, total_of_payments_minor=5)
    assert (r.status_code, r.json().get("code")) == (422, "PAYMENT_DOES_NOT_REPAY"), r.text
    assert env.client.get(f"/v1/loans/{LOAN}/offers", headers=CLOSER).json()["items"] == []


@pytest.mark.parametrize("off_by, status", [(0, 201), (36_000, 201), (-36_000, 201), (36_001, 422), (-36_001, 422)])
def test_an_offers_total_of_payments_must_match_its_payment(env, off_by, status):
    r = offer(env, total_of_payments_minor=266121 * 360 + off_by)
    assert r.status_code == status, r.text
    if status == 422:
        assert r.json()["code"] == "TOTAL_OF_PAYMENTS_MISMATCH"


def test_an_offer_may_leave_the_total_of_payments_out(env):
    assert offer(env, total_of_payments_minor=0).status_code == 201


# --- one lock order: tenant, membership, credential, demo_session, loan, audit chain -----------------------------

PASSWORD = "synthetic-passphrase"


def as_ctx(db, token):
    with db.read() as conn:
        principal = sessions.resolve_token(conn, token, demo_mode=False)
    return Ctx(db, Settings(str(db.engine.url), None, False, b"test-only"), principal, "corr-test")


@pytest.fixture
def staffed(workspace):
    """A workspace with an administrator, a loan and one request waiting for an insurance partner."""
    db, org, closer, client = workspace
    code = accounts.bootstrap_admin(db, org, "admin", "Admin")["invitation_code"]
    admin_token, _ = accounts.accept(db, code, PASSWORD, None)
    partner = organizations.enroll(db, org, "ivy", "Ivy", "insurance_peer", 24)
    bearer = lambda who: {"Authorization": f"Bearer {who['token']}"}  # noqa: E731
    terms = {"closing_date": "2026-12-31", "principal_minor": 40000000, "note_rate_pct": "7.000", "payment_minor": 266121,
             "term_months": 360}
    made = client.post("/v1/loans", headers={**bearer(closer), "Idempotency-Key": "l"}, json={"external_ref": "SYN-1", "terms": terms})
    loan_id = made.json()["loan_id"]
    task = client.post(f"/v1/loans/{loan_id}/tasks", headers=bearer(closer),
                       json={"kind": "INSURANCE_BINDER", "assignee_principal_id": partner["principal_id"]})
    assert task.status_code == 201, task.text
    task_id = task.json()["task_id"]
    submit = lambda: client.post(f"/v1/tasks/{task_id}/submissions", headers={**bearer(partner), "Idempotency-Key": "s"},  # noqa: E731
                                 json={"fields": {"binder_status": "PENDING"}})
    revoke = lambda: client.post(f"/v1/tasks/{task_id}/access/revoke", headers=bearer(closer), json={})  # noqa: E731
    return {"db": db, "org": org, "closer": closer, "partner": partner, "admin": admin_token, "loan_id": loan_id,
            "client": client, "submit": submit, "revoke": revoke}


@pytest.mark.parametrize("how", ["revoke", "deactivate"])
def test_removing_a_partner_while_they_answer_does_not_deadlock(staffed, how):
    db, partner = staffed["db"], staffed["partner"]["principal_id"]
    if how == "revoke":
        remove = lambda: staffed["revoke"]().status_code  # noqa: E731
    else:
        def remove():
            accounts.change_member(as_ctx(db, staffed["admin"]), partner, None, False, False)
            return 200
    with db.tx() as conn:  # both wait for the loan; the removal is first in the queue
        lock_loan(conn, db, staffed["org"], staffed["loan_id"])
        removing, answering = start(remove), start(staffed["submit"])
    removed, answer = finish(*removing), finish(*answering)
    assert removed == 200, removed
    # The removal committed first, so the answer is refused.
    assert answer.status_code == (404 if how == "revoke" else 401), answer.text


def test_signing_in_over_an_administrators_session_does_not_deadlock(staffed):
    db, org, token = staffed["db"], staffed["org"], staffed["admin"]
    admin = as_ctx(db, token)
    code = accounts.invite_staff(admin, "second", "Second", "closer")
    accounts.accept(db, code["invitation_code"], PASSWORD, None)
    with db.tx() as conn:  # require_admin, then the member being changed
        accounts.require_admin(conn, admin)
        running = start(lambda: accounts.login(db, org, "second", PASSWORD, token))
        accounts.lock_member(conn, db, org, code["principal_id"])
    result = finish(*running)
    assert isinstance(result, tuple), result
    with db.read() as conn:
        assert one(conn, "SELECT revoked FROM credential WHERE token_hash = :h", h=sessions.token_digest(token))["revoked"] == 1


def test_accepting_an_invitation_over_the_inviters_session_does_not_deadlock(staffed):
    db, org = staffed["db"], staffed["org"]
    code = accounts.invite_staff(as_ctx(db, staffed["admin"]), "second", "Second", "closer")["invitation_code"]
    token, _ = accounts.accept(db, code, PASSWORD, None)
    closer = as_ctx(db, token)
    invited = accounts.invite_counterparty(closer, staffed["loan_id"],
                                           {"kind": "INSURANCE_BINDER", "display_name": "Ina", "expires_in_seconds": 3600}, "i")
    with db.tx() as conn:  # revoke_access: the closer's own rows, then the partner's membership
        sessions.verify_workspace_credential(conn, closer.principal, lock=True)
        running = start(lambda: accounts.accept(db, invited["invitation_code"], PASSWORD, token))
        with db.read() as other:
            peer = one(other, "SELECT principal_id FROM membership WHERE tenant_id = :t AND task_scope_id = :k",
                       t=org, k=invited["task_id"])["principal_id"]
        accounts.lock_member(conn, db, org, peer)
    result = finish(*running)
    assert isinstance(result, tuple), result


@pytest.fixture
def visit(pg):
    made = sessions.create_session(pg.db, pg.settings)
    who = {i["base_id"]: i for i in made["identities"]}
    headers = {"Authorization": f"Bearer {who['closer-ana']['token']}"}
    client = soft(pg)
    terms = {"closing_date": "2026-12-31", "principal_minor": 40000000, "note_rate_pct": "7.000", "payment_minor": 266121,
             "term_months": 360}
    loan_id = made["loans"][0]["loan_id"]
    return {
        "db": pg.db, "tenant": made["tenant_id"], "session": made["session_id"], "closer": who["closer-ana"]["principal_id"],
        "create": lambda ref="SYN-1": client.post("/v1/loans", headers={**headers, "Idempotency-Key": ref},
                                                  json={"external_ref": ref, "terms": terms}),
        "edit": lambda made: client.patch(f"/v1/loans/{made}", headers={**headers, "Idempotency-Key": "e"},
                                          json={"expected_version": 1, "terms": {**terms, "closing_date": "2026-12-30"}}),
        "task": lambda: client.post(f"/v1/loans/{loan_id}/tasks", headers={**headers, "Idempotency-Key": "t"}, json={
            "kind": "INSURANCE_BINDER", "assignee_principal_id": who["insurer-ivy"]["principal_id"]}),
    }


@pytest.mark.parametrize("draft", ["create", "edit"])
def test_a_demo_draft_and_a_new_request_do_not_deadlock(visit, draft):
    db = visit["db"]
    if draft == "create":
        write, expected = visit["create"], 201
    else:
        loan_id = visit["create"]().json()["loan_id"]
        write, expected = (lambda: visit["edit"](loan_id)), 200
    with db.tx() as conn:
        one(conn, "SELECT 1 AS x FROM demo_session WHERE tenant_id = :t FOR UPDATE", t=visit["tenant"])
        writing, requesting = start(write), start(visit["task"])  # the draft is first in line for the session
    a, b = finish(*requesting), finish(*writing)
    assert (a.status_code, b.status_code) == (201, expected), (a.text, b.text)


def test_retiring_a_session_does_not_deadlock_with_a_request_still_running(pg, visit):
    db = visit["db"]
    with db.tx() as conn:
        accounts.lock_member(conn, db, visit["tenant"], visit["closer"])
        requesting = start(visit["task"])  # authenticated while the session was still live
        with db.tx() as later:
            past = "2000-01-01T00:00:00Z"
            execute(later, "UPDATE demo_session SET expires_at = :n WHERE session_id = :s", n=past, s=visit["session"])
            execute(later, "UPDATE credential SET expires_at = :n WHERE tenant_id = :t", n=past, t=visit["tenant"])
        sweeping = start(pg.worker.sweep_sessions)
    r, swept = finish(*requesting), finish(*sweeping)
    assert r.status_code == 201 and isinstance(swept, dict), (r.text, swept)
    pg.worker.sweep_sessions()  # nothing holds the rows now
    with db.read() as conn:
        assert one(conn, "SELECT ended_at FROM demo_session WHERE session_id = :s", s=visit["session"])["ended_at"]


def test_retiring_a_session_never_waits_for_a_sign_in_that_holds_a_credential(pg, visit):
    db, past = visit["db"], "2000-01-01T00:00:00Z"
    with db.tx() as conn:
        execute(conn, "UPDATE demo_session SET expires_at = :n WHERE session_id = :s", n=past, s=visit["session"])
        execute(conn, "UPDATE credential SET expires_at = :n WHERE tenant_id = :t", n=past, t=visit["tenant"])
    with db.tx() as conn:  # sign-in: the browser's old credential, then the member
        one(conn, "SELECT 1 AS x FROM credential WHERE tenant_id = :t LIMIT 1 FOR UPDATE", t=visit["tenant"])
        assert finish(*start(pg.worker.sweep_sessions))["kept_live"] == 1
        accounts.lock_member(conn, db, visit["tenant"], visit["closer"])
    assert pg.worker.sweep_sessions()["ended"] == 1


def test_revoking_a_demo_partner_while_they_answer_does_not_deadlock(pg):
    made = sessions.create_session(pg.db, pg.settings)
    who = {i["base_id"]: {"Authorization": f"Bearer {i['token']}"} for i in made["identities"] if "token" in i}
    ivy = next(i["principal_id"] for i in made["identities"] if i["base_id"] == "insurer-ivy")
    loan_id, client = made["loans"][0]["loan_id"], soft(pg)
    task_id = client.post(f"/v1/loans/{loan_id}/tasks", headers=who["closer-ana"],
                          json={"kind": "INSURANCE_BINDER", "assignee_principal_id": ivy}).json()["task_id"]
    with pg.db.tx() as conn:
        lock_loan(conn, pg.db, made["tenant_id"], loan_id)
        revoking = start(lambda: client.post(f"/v1/tasks/{task_id}/access/revoke", headers=who["closer-ana"], json={}))
        answering = start(lambda: client.post(f"/v1/tasks/{task_id}/submissions",
                                              headers={**who["insurer-ivy"], "Idempotency-Key": "s"},
                                              json={"fields": {"binder_status": "PENDING"}}))
    a, b = finish(*revoking), finish(*answering)
    assert (a.status_code, b.status_code) == (200, 404), (a.text, b.text)


def test_a_blocked_proposal_takes_the_loan_before_the_audit_chain(pg):
    client, chain = soft(pg), audit.chain_id_for("tenant-demo", LOAN)
    body = {"action_type": "CHANGE_PAYMENT_DESTINATION", "ops": [], "expected_version": 1}
    head = pg.db.tx()
    one(head.__enter__(), "SELECT 1 AS x FROM audit_chain_head WHERE chain_id = :c FOR UPDATE", c=chain)
    running = start(lambda: client.post(f"/v1/loans/{LOAN}/proposals", headers=CLOSER, json=body))

    def writer():  # any other write: the loan, then the chain
        with pg.db.tx() as conn:
            lock_loan(conn, pg.db, "tenant-demo", LOAN)
            thread.join(1.5)
            audit.append(conn, pg.db, tenant_id="tenant-demo", loan_id=LOAN, event_type="task.expired", actor_ref="t",
                         correlation_id="c")

    thread = running[0]
    writing = start(writer)
    head.__exit__(None, None, None)
    r, wrote = finish(*running), finish(*writing)
    assert (r.status_code, wrote) == (403, None), (r.text, wrote)


def test_two_discrepancy_links_at_once_do_not_deadlock(pg):
    pg.upload(LOAN, "scenario_a/closing_disclosure.json", "closing_disclosure")
    pg.worker.run_until_idle()
    client = soft(pg)
    q = client.post(f"/v1/loans/{LOAN}/questions", headers=CLOSER, json={"explanation": "e", "question_text": "q"}).json()
    with pg.db.read() as conn:
        field = one(conn, """SELECT f.field_id, f.artifact_id FROM field_evidence f JOIN artifact a ON a.artifact_id = f.artifact_id
                            WHERE a.loan_id = :l AND f.sensitivity = 'internal' LIMIT 1""", l=LOAN)
    link = lambda: client.post(f"/v1/loans/{LOAN}/discrepancies", headers=CLOSER,  # noqa: E731
                               json={"question_id": q["question_id"], **field})
    with pg.db.tx() as conn:
        one(conn, "SELECT 1 AS x FROM audit_chain_head WHERE chain_id = :c FOR UPDATE", c=audit.chain_id_for("tenant-demo", LOAN))
        first, second = start(link), start(link)
    a, b = finish(*first), finish(*second)
    assert (a.status_code, b.status_code) == (201, 201), (a.text, b.text)
