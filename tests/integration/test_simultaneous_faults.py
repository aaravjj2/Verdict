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
from mortgage.services import accounts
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
