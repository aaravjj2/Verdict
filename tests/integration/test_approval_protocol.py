"""Policy / authorization / persistence / concurrency gates (RFC-001 §16, G3)."""

from __future__ import annotations

import threading
from datetime import timedelta

import pytest

from mortgage.db import clock, execute, one
from mortgage.services import audit
from tests.conftest import ADMIN, APPROVER, APPROVER2, AUDITOR, CLOSER, INSURER, LIMITED, OTHER, TITLE, Env
from tests.integration.test_scenarios import correction_ops, load_cd


def remove_test_guard(env, conn, table, operation):
    # Only used in a disposable per-test database/schema to check independent verification.
    sql = f"DROP TRIGGER {table}_no_{operation}" if env.db.is_sqlite else f"DROP TRIGGER {table}_immutable ON {table}"
    execute(conn, sql)


@pytest.fixture
def pending(env) -> tuple[Env, dict]:
    ev = load_cd(env)
    return env, env.propose("loan-demo-001", correction_ops(ev))


# ------------------------------------------------------------------ approval protocol


def test_changed_intent_hash_rejected(pending):
    env, prop = pending
    r = env.decide({**prop, "intent_hash": "f" * 64}, expect=409)
    assert r["code"] == "INTENT_MISMATCH"
    assert env.client.get(f"/v1/proposals/{prop['proposal_id']}", headers=APPROVER).json()["status"] == "PENDING_REVIEW"


def test_wrong_expected_version_rejected(pending):
    env, prop = pending
    assert env.decide({**prop, "expected_version": 1}, expect=409)["code"] == "INTENT_MISMATCH"


def test_tampered_stored_intent_detected(pending):
    env, prop = pending
    with env.db.tx() as conn:
        execute(conn, "UPDATE proposal SET intent_json = REPLACE(intent_json, '61500', '1') WHERE proposal_id = :p", p=prop["proposal_id"])
    assert env.decide(prop, expect=409)["code"] == "INTENT_INTEGRITY_FAILURE"


def test_stale_proposal_when_new_evidence_arrives(pending):
    env, prop = pending
    # New evidence between review and click: a validated insurance submission creates v3.
    task = env.client.post("/v1/loans/loan-demo-001/tasks", headers=CLOSER,
                           json={"kind": "INSURANCE_BINDER", "assignee_principal_id": "insurer-ivy"}).json()
    env.client.post(f"/v1/tasks/{task['task_id']}/submissions", headers=INSURER, json={"fields": {
        "binder_status": "BOUND", "coverage_amount_minor": 42000000, "effective_date": "2026-12-10"}})
    assert env.loan("loan-demo-001")["version"] == 3
    r = env.decide(prop, expect=409)
    assert r["code"] == "PROPOSAL_NOT_PENDING" and r["details"]["status"] == "STALE"
    assert env.loan("loan-demo-001")["snapshot"]["cure_credit_minor"] == 0


def test_stale_detected_at_decision_time(pending):
    """Even if the stale-marking step was bypassed, the decision re-checks the live version."""
    env, prop = pending
    with env.db.tx() as conn:
        execute(conn, "UPDATE loan SET current_version = 99 WHERE loan_id = 'loan-demo-001'")
    r = env.decide(prop, expect=409)
    assert r["code"] == "PROPOSAL_STALE"
    assert env.client.get(f"/v1/proposals/{prop['proposal_id']}", headers=APPROVER).json()["status"] == "STALE"


def test_expired_approval_rejected(pending):
    env, prop = pending
    clock.offset = timedelta(hours=2)
    r = env.decide(prop, expect=409)
    assert r["code"] == "PROPOSAL_EXPIRED"
    assert env.client.get(f"/v1/proposals/{prop['proposal_id']}", headers=APPROVER).json()["status"] == "EXPIRED"
    assert env.loan("loan-demo-001")["version"] == 2


@pytest.mark.parametrize("who,status", [(CLOSER, 403), (AUDITOR, 403), (TITLE, 404), (OTHER, 404)])
def test_insufficient_role_or_scope_denied(pending, who, status):
    env, prop = pending
    r = env.decide(prop, who=who, key=f"x-{status}", expect=status)
    assert r["code"] in ("FORBIDDEN", "NOT_FOUND")


def test_replay_and_idempotency(pending):
    env, prop = pending
    first = env.decide(prop, key="same-key")
    again = env.decide(prop, key="same-key")
    assert again["decision_id"] == first["decision_id"] and again["idempotent_replay"] is True
    assert env.loan("loan-demo-001")["version"] == 3  # one effect only
    # Same key, different payload → 409.
    r = env.decide(prop, "REJECT", key="same-key", expect=409)
    assert r["code"] == "IDEMPOTENCY_KEY_REUSED"
    # New key replaying an already-decided approval → 409, no second effect.
    r = env.decide(prop, key="other-key", who=APPROVER2, expect=409)
    assert r["code"] == "PROPOSAL_NOT_PENDING"
    assert env.loan("loan-demo-001")["version"] == 3


def test_idempotency_key_required(pending):
    env, prop = pending
    r = env.client.post(f"/v1/proposals/{prop['proposal_id']}/decisions", headers=APPROVER,
                        json={"decision": "APPROVE", "expected_version": 2, "intent_hash": prop["intent_hash"]})
    assert r.status_code == 422 and r.json()["code"] == "IDEMPOTENCY_KEY_REQUIRED"


def test_segregation_of_duties(env):
    """A principal cannot decide their own proposal (enforced even if roles were combined)."""
    ev = load_cd(env)
    prop = env.propose("loan-demo-001", correction_ops(ev))
    with env.db.tx() as conn:
        execute(conn, "UPDATE proposal SET created_by = 'approver-ben' WHERE proposal_id = :p", p=prop["proposal_id"])
    assert env.decide(prop, expect=403)["code"] == "SEGREGATION_OF_DUTIES"


def test_unknown_rule_holds_and_blocks_proposals(env):
    """Missing classification → UNKNOWN → HELD, and no correction can clear an UNKNOWN."""
    with env.db.tx() as conn:
        remove_test_guard(env, conn, "loan_version", "update")
        conn.exec_driver_sql("""UPDATE loan_version SET snapshot_json = REPLACE(snapshot_json, '"payer":"BORROWER"', '"payer":null')
                                WHERE loan_id = 'loan-demo-002'""")
    with env.db.tx() as conn:  # recompute stored hash to model a legitimately unclassified import
        from mortgage.db import loads
        from mortgage.services.loans import snapshot_hash
        row = conn.exec_driver_sql("SELECT snapshot_json FROM loan_version WHERE loan_id = 'loan-demo-002'").fetchone()
        execute(conn, "UPDATE loan_version SET snapshot_hash = :h WHERE loan_id = 'loan-demo-002'", h=snapshot_hash(loads(row[0])))
    ev = env.evaluate("loan-demo-002")
    assert ev["status"] == "HELD"
    assert {f["rule_id"] for f in ev["findings"] if f["status"] == "UNKNOWN"} >= {"TRID_ZERO", "TRID_TEN"}
    r = env.propose("loan-demo-002", [{"op": "set_cure_credit", "amount_minor": 0}], expect=403)
    assert any("CURE_NOT_EVALUABLE" in x for x in r["details"]["reasons"])


def test_missing_policy_pack_fails_closed(pending):
    env, prop = pending
    with env.db.tx() as conn:
        remove_test_guard(env, conn, "rule_pack", "update")
        execute(conn, "UPDATE rule_pack SET body_json = REPLACE(body_json, '0.125', '9.999')")  # digest no longer matches
    r = env.decide(prop, expect=503)
    assert r["code"] == "POLICY_PACK_UNAVAILABLE"
    assert env.loan("loan-demo-001")["version"] == 2
    # Evaluation without a valid pack → HELD, no compliance decision.
    ev = env.evaluate("loan-demo-002")
    assert ev["status"] == "HELD" and ev["held_reason"] == "POLICY_PACK_UNAVAILABLE"


# ------------------------------------------------------------------ tenancy / scope matrix


@pytest.mark.parametrize("who,expected", [
    (CLOSER, 200), (APPROVER, 200), (AUDITOR, 200), (LIMITED, 404), (TITLE, 404), (INSURER, 404), (OTHER, 404), (ADMIN, 404),
])
def test_tenant_and_scope_access_matrix(env, who, expected):
    assert env.client.get("/v1/loans/loan-demo-002", headers=who).status_code == expected


def test_cross_tenant_listing_and_mutations_forbidden(env):
    assert env.client.get("/v1/loans", headers=OTHER).json()["items"] == []
    assert env.client.post("/v1/loans/loan-demo-001/evaluations", headers=OTHER, json={"expected_version": 1}).status_code == 404
    limited = env.client.get("/v1/loans", headers=LIMITED).json()["items"]
    assert [l["loan_id"] for l in limited] == ["loan-demo-001"]


def test_unauthenticated(env):
    r = env.client.get("/v1/loans")
    assert r.status_code == 401 and r.json()["code"] == "UNAUTHENTICATED" and r.json()["correlation_id"]
    assert env.client.get("/v1/loans", headers={"Authorization": "Bearer demo:nobody"}).status_code == 401


def test_pagination_cursor(env):
    p1 = env.client.get("/v1/loans?limit=2", headers=CLOSER).json()
    p2 = env.client.get(f"/v1/loans?limit=2&cursor={p1['next_cursor']}", headers=CLOSER).json()
    ids = [l["loan_id"] for l in p1["items"] + p2["items"]]
    assert ids == ["loan-demo-001", "loan-demo-002", "loan-demo-003", "loan-demo-004"] and p2["next_cursor"] is None


# ------------------------------------------------------------------ persistence / concurrency


def test_two_simultaneous_decisions_yield_one_effect(pending):
    env, prop = pending
    results = []
    barrier = threading.Barrier(2)

    def go(who, key):
        barrier.wait()
        r = env.client.post(f"/v1/proposals/{prop['proposal_id']}/decisions", headers={**who, "Idempotency-Key": key},
                            json={"decision": "APPROVE", "expected_version": 2, "intent_hash": prop["intent_hash"], "reason_code": "VERIFIED_CORRECTION"})
        results.append(r.status_code)

    ts = [threading.Thread(target=go, args=(APPROVER, "c1")), threading.Thread(target=go, args=(APPROVER2, "c2"))]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert sorted(results) == [200, 409]
    assert env.loan("loan-demo-001")["version"] == 3
    with env.db.read() as conn:
        assert conn.exec_driver_sql("SELECT COUNT(*) FROM decision").scalar() == 1
        assert conn.exec_driver_sql("SELECT COUNT(*) FROM commit_record").scalar() == 1


def test_rollback_on_audit_failure(pending, monkeypatch):
    env, prop = pending
    real = audit.append

    def failing(conn, db, **kw):
        if kw["event_type"] == "decision.recorded":
            raise audit.AuditWriteError("audit store unavailable")
        return real(conn, db, **kw)

    monkeypatch.setattr(audit, "append", failing)
    with pytest.raises(audit.AuditWriteError):
        env.client.post(f"/v1/proposals/{prop['proposal_id']}/decisions", headers={**APPROVER, "Idempotency-Key": "fail-1"},
                        json={"decision": "APPROVE", "expected_version": 2, "intent_hash": prop["intent_hash"]})
    monkeypatch.setattr(audit, "append", real)
    # Nothing committed: no new version, proposal still pending, no decision/commit/outbox side effects.
    assert env.loan("loan-demo-001")["version"] == 2
    assert env.client.get(f"/v1/proposals/{prop['proposal_id']}", headers=APPROVER).json()["status"] == "PENDING_REVIEW"
    with env.db.read() as conn:
        assert conn.exec_driver_sql("SELECT COUNT(*) FROM decision").scalar() == 0
        assert conn.exec_driver_sql("SELECT COUNT(*) FROM commit_record").scalar() == 0
        assert one(conn, "SELECT COUNT(*) AS n FROM outbox WHERE payload_json LIKE :event",
                   event="%commit.applied%")["n"] == 0
    # Retry with the same key succeeds once audit is healthy.
    assert env.decide(prop, key="fail-1")["proposal_status"] == "APPROVED"


def test_chain_tamper_detected(pending):
    env, prop = pending
    assert env.client.get("/v1/loans/loan-demo-001/audit/verify", headers=AUDITOR).json()["valid"] is True
    with env.db.tx() as conn:
        remove_test_guard(env, conn, "audit_event", "update")
        execute(conn, """UPDATE audit_event SET envelope_json = REPLACE(envelope_json, '"status":"HELD"', '"status":"REVIEW_READY"')
                         WHERE event_type = 'evaluation.completed' AND loan_id = 'loan-demo-001'""")
    v = env.client.get("/v1/loans/loan-demo-001/audit/verify", headers=AUDITOR).json()
    assert v["valid"] is False and v["reason"] == "EVENT_HASH_MISMATCH"


def test_chain_truncation_detected(pending):
    env, _ = pending
    with env.db.tx() as conn:
        remove_test_guard(env, conn, "audit_event", "delete")
        execute(conn, "DELETE FROM audit_event WHERE seq = (SELECT MAX(seq) FROM audit_event WHERE loan_id = 'loan-demo-001') AND loan_id = 'loan-demo-001'")
    v = env.client.get("/v1/loans/loan-demo-001/audit/verify", headers=AUDITOR).json()
    assert v["valid"] is False and v["reason"] == "HEAD_MISMATCH"


def test_immutability_triggers(env):
    from sqlalchemy.exc import DatabaseError
    with pytest.raises(DatabaseError):
        with env.db.tx() as conn:
            execute(conn, "UPDATE loan_version SET cause = 'x'")
    with pytest.raises(DatabaseError):
        with env.db.tx() as conn:
            execute(conn, "DELETE FROM audit_event")


def test_restart_restores_pending_state(pending, tmp_path):
    env, prop = pending
    from fastapi.testclient import TestClient
    from mortgage.api.app import create_app
    from mortgage.db import Database
    env.db.engine.dispose()
    db2 = Database(env.settings.database_url)  # "restart": new engine, new app, same database
    client2 = TestClient(create_app(env.settings, db2))
    p = client2.get(f"/v1/proposals/{prop['proposal_id']}", headers=APPROVER).json()
    assert p["status"] == "PENDING_REVIEW" and p["intent_hash"] == prop["intent_hash"]
    r = client2.post(f"/v1/proposals/{prop['proposal_id']}/decisions", headers={**APPROVER, "Idempotency-Key": "after-restart"},
                     json={"decision": "APPROVE", "expected_version": 2, "intent_hash": prop["intent_hash"], "reason_code": "VERIFIED_CORRECTION"})
    assert r.status_code == 200 and r.json()["loan_version"] == 3
    db2.engine.dispose()


def test_invalid_transition_is_409_and_held_not_green(env):
    r = env.client.post("/v1/loans/loan-demo-001/evaluations", headers=CLOSER, json={"expected_version": 7})
    assert r.status_code == 409 and r.json()["code"] == "STALE_VERSION"
    # No CD → UNKNOWN → held, never green.
    ev = env.evaluate("loan-demo-001")
    assert ev["status"] == "HELD"


def test_server_capabilities_drive_ui(env):
    loan = env.loan("loan-demo-002")
    assert loan["allowed_actions"] == ["UPLOAD_ARTIFACT", "RUN_EVALUATION", "CREATE_TASK"]
    assert loan["blocking_reasons"][0]["code"] == "NO_EVALUATION_FOR_CURRENT_VERSION"
    assert env.loan("loan-demo-002", APPROVER)["allowed_actions"] == []
    # A client cannot submit a READY proposal while held, whatever its UI flags say.
    env.evaluate("loan-demo-002")
    r = env.propose("loan-demo-002", [], action="READY_FOR_EXTERNAL_REVIEW", expect=403)
    assert "BLOCKING_FINDINGS_PRESENT" in r["details"]["reasons"]


def test_proposal_idempotent_create(env):
    ev = load_cd(env)
    a = env.propose("loan-demo-001", correction_ops(ev), headers={"Idempotency-Key": "p-1"})
    b = env.propose("loan-demo-001", correction_ops(ev), headers={"Idempotency-Key": "p-1"})
    assert a["proposal_id"] == b["proposal_id"]


def test_the_same_correction_is_not_queued_twice(env):
    """Two tabs with the same form open send two requests, each with its own idempotency key."""
    ops = correction_ops(load_cd(env))
    first = env.propose("loan-demo-001", ops)
    again = env.propose("loan-demo-001", ops, expect=409)
    assert again["code"] == "PROPOSAL_ALREADY_WAITING"
    env.propose("loan-demo-001", ops[:1])  # a different correction may still wait beside it
    env.decide(first, "REJECT")
    assert env.propose("loan-demo-001", ops)["proposal_id"] != first["proposal_id"]
