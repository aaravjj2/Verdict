"""Durable Offline Automation: the workflow keeps going without the authorizing browser tab.

The worker resumes a waiting run when a relevant loan event arrives, under a database lease with a
fencing token. These tests cover process restart, concurrent workers, expired leases, duplicate
events, cancelled waiting runs, and who may continue a run. Like the engine tests, they run with
every network connection refused.
"""

from __future__ import annotations

import dataclasses
import threading
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient

from mortgage import gateway
from mortgage.api.app import create_app
from mortgage.automation import engine as engine_mod
from mortgage.automation import resume_waiting
from mortgage.automation.lease import LeaseLost, acquire
from mortgage.db import Database, all_rows, clock, execute, one
from mortgage.services import agents, sessions
from mortgage.services.loans import Ctx
from mortgage.worker.main import Worker
from tests.conftest import APPROVER, CLOSER, INSURER, TITLE
from tests.integration.test_agent_security import run_headers
from tests.integration.test_offline_automation import (
    advance,
    approve_or_reject,
    confirm_pending,
    created_proposal,
    created_task,
    no_network,  # noqa: F401  (autouse: these tests are offline too)
    offline_run,
    run_view,
    writes,
)

BOUND_BINDER = {"binder_status": "BOUND", "coverage_amount_minor": 42000000, "annual_premium_minor": 438000,
                "effective_date": "2026-12-10", "open_exception": None}


def state(env, run, who=CLOSER):
    r = env.client.get(f"/v1/agent-runs/{run['run_id']}/automation", headers=who)
    assert r.status_code == 200, r.text
    return r.json()["state"]


def resume(env, run, who=CLOSER, expect=200, **body):
    r = env.client.post(f"/v1/agent-runs/{run['run_id']}/automation/resume", headers=who, json=body)
    assert r.status_code == expect, r.text
    return r.json()


def fence(env, run) -> int:
    with env.db.read() as conn:
        return one(conn, "SELECT fence FROM automation_state WHERE run_id = :r", r=run["run_id"])["fence"]


def waiting_for_binder(env):
    """A run that asked the insurer for a binder and is now waiting, with the authorizing tab gone."""
    run = offline_run(env, "loan-demo-002")
    waiting = confirm_pending(env, run, advance(env, run), "create_counterparty_task")
    assert waiting["status"] == "WAITING_FOR_EVIDENCE"
    return run


def submit_binder(env, run):
    r = env.client.post(f"/v1/tasks/{created_task(env, run)}/submissions", headers=INSURER, json={"fields": BOUND_BINDER})
    assert r.status_code == 201 and r.json()["state"] == "VALIDATED", r.text


def agent_ctx(env, run, lease=None) -> Ctx:
    with env.db.read() as conn:
        p = sessions.run_principal(conn, "tenant-demo", run["run_id"])
    return Ctx(env.db, env.settings, p, "corr-test", fence=lease)


def binder_task_args(env, run):
    out = run_view(env, run)["invocations"]
    return next(i["arguments"] for i in out if i["tool"] == "create_counterparty_task")


# ------------------------------------------------------------------ the workflow without a tab


def test_the_workflow_finishes_with_the_tab_closed(env):
    run = waiting_for_binder(env)
    assert env.worker.wake_automation() == 0, "the run's own task creation must not wake it"
    submit_binder(env, run)

    assert env.worker.wake_automation() == 1
    env.worker.run_until_idle()
    st = state(env, run)
    assert st["status"] == "NEEDS_CONFIRMATION" and st["pending"]["arguments"]["action_type"] == "READY_FOR_EXTERNAL_REVIEW"
    assert st["worker_resumes"] == 1 and not st["advancing"]
    assert [w["tool"] for w in writes(env, run)] == ["create_counterparty_task"], "the worker never confirms a write"

    # The closer comes back in a new tab: their own session answers the persisted confirmation.
    proposed = resume(env, run, confirm=st["pending"]["digest"])
    assert proposed["status"] == "WAITING_FOR_HUMAN"
    approve_or_reject(env, created_proposal(env, run))
    assert env.worker.wake_automation() == 1
    env.worker.run_until_idle()

    final = state(env, run)
    assert final["status"] == "COMPLETED" and final["run_state"] == "COMPLETED"
    view = run_view(env, run)
    assert {i["agent_name"] for i in view["invocations"]} == {"offline-automation"}
    assert "decide_proposal" not in {i["tool"] for i in view["invocations"]}
    assert [w["tool"] for w in writes(env, run)] == ["create_counterparty_task", "create_correction_proposal"]


def test_a_pending_confirmation_waits_for_the_closer_whatever_happens(env):
    run = offline_run(env, "loan-demo-002")
    out = advance(env, run)
    assert out["status"] == "NEEDS_CONFIRMATION" and state(env, run)["pending"]["digest"] == out["pending"]["digest"]
    env.upload("loan-demo-002", "scenario_a/closing_disclosure.json", "closing_disclosure")
    env.worker.run_until_idle()
    assert env.worker.wake_automation() == 0
    assert writes(env, run) == []


def test_state_survives_a_process_restart(env, tmp_path):
    run = waiting_for_binder(env)
    submit_binder(env, run)
    # A new process: new engine, new app, new worker. Only the database carries over.
    env.db.engine.dispose()
    db2 = Database(env.settings.database_url)
    client2 = TestClient(create_app(env.settings, db2))
    worker2 = Worker(db2, env.settings, worker_id="worker-after-restart")
    assert worker2.wake_automation() == 1
    worker2.run_until_idle()
    st = client2.get(f"/v1/agent-runs/{run['run_id']}/automation", headers=CLOSER).json()["state"]
    assert st["status"] == "NEEDS_CONFIRMATION" and st["pending"]["tool"] == "create_correction_proposal"
    db2.engine.dispose()


def test_an_abandoned_lease_is_recovered_after_it_expires(env):
    run = waiting_for_binder(env)
    submit_binder(env, run)
    dead = acquire(env.db, "tenant-demo", run["run_id"], "loan-demo-002", owner="worker:crashed")
    assert dead is not None
    assert env.worker.wake_automation() == 0, "a live lease is not taken over"
    clock.offset += timedelta(seconds=31)
    assert env.worker.wake_automation() == 1
    env.worker.run_until_idle()
    assert state(env, run)["status"] == "NEEDS_CONFIRMATION"
    # The crashed holder wakes up late: everything it tries is fenced off.
    with pytest.raises(LeaseLost):
        dead.renew()
    with pytest.raises(LeaseLost):
        agents.invoke(agent_ctx(env, run, dead), run["run_id"], {"tool": "list_loan_tasks", "agent": "offline-automation",
                                                                 "arguments": {"loan_id": "loan-demo-002"}}, None)
    assert dead.release(None, event_cursor=None, resumed=False) is False


# ------------------------------------------------------------------ fencing


def test_an_expired_holder_cannot_commit_a_write(env):
    run = waiting_for_binder(env)
    used = run_view(env, run)["steps_used"]
    old = acquire(env.db, "tenant-demo", run["run_id"], "loan-demo-002", owner="slow-process")
    clock.offset += timedelta(seconds=31)
    new = acquire(env.db, "tenant-demo", run["run_id"], "loan-demo-002", owner="new-process")
    assert new is not None and new.fence == old.fence + 1
    args = {**binder_task_args(env, run), "instructions": "a second binder request"}
    with pytest.raises(LeaseLost):
        agents.invoke(agent_ctx(env, run, old), run["run_id"], {"tool": "create_counterparty_task", "agent": "offline-automation",
                                                                "arguments": args}, "fenced-1")
    assert run_view(env, run)["steps_used"] == used, "a fenced call consumes no step"
    assert len(env.client.get("/v1/loans/loan-demo-002/tasks", headers=CLOSER).json()["items"]) == 1


def test_a_takeover_during_the_write_prevents_its_commit(env, monkeypatch):
    run = waiting_for_binder(env)
    holder = acquire(env.db, "tenant-demo", run["run_id"], "loan-demo-002", owner="holder")
    cap = gateway.CAPABILITIES["create_counterparty_task"]

    def taken_over(ctx, a):
        clock.offset += timedelta(seconds=31)
        assert acquire(env.db, "tenant-demo", run["run_id"], "loan-demo-002", owner="successor") is not None
        return cap.handler(ctx, a)

    monkeypatch.setitem(gateway.CAPABILITIES, "create_counterparty_task", dataclasses.replace(cap, handler=taken_over))
    args = {**binder_task_args(env, run), "instructions": "raced"}
    with pytest.raises(LeaseLost):
        agents.invoke(agent_ctx(env, run, holder), run["run_id"], {"tool": "create_counterparty_task", "agent": "offline-automation",
                                                                  "arguments": args}, "fenced-2")
    assert len(env.client.get("/v1/loans/loan-demo-002/tasks", headers=CLOSER).json()["items"]) == 1


def test_concurrent_workers_advance_a_run_once(env):
    run = waiting_for_binder(env)
    submit_binder(env, run)
    assert env.worker.wake_automation() == 1
    with env.db.read() as conn:
        job = one(conn, "SELECT payload_json FROM job WHERE kind = 'advance_automation'")
    f = fence(env, run)
    barrier, results = threading.Barrier(3), []

    def go(name):
        db = Database(env.settings.database_url)
        barrier.wait()
        try:
            results.append(resume_waiting(db, env.settings, "tenant-demo", run["run_id"], f, owner=f"worker:{name}"))
        except engine_mod.AutomationBusy:
            results.append({"skipped": "busy"})
        finally:
            db.engine.dispose()

    threads = [threading.Thread(target=go, args=(n,)) for n in ("a", "b", "c")]
    for t in threads:
        t.start()
    for t in threads:
        t.join(30)
    assert job is not None and len(results) == 3
    advanced = [r for r in results if "status" in r]
    assert len(advanced) == 1 and advanced[0]["status"] == "NEEDS_CONFIRMATION", results
    with env.db.read() as conn:
        seqs = [r["seq"] for r in all_rows(conn, "SELECT seq FROM automation_decision WHERE run_id = :r ORDER BY seq", r=run["run_id"])]
    assert seqs == list(range(1, len(seqs) + 1)), "no duplicate or skipped decision numbers"
    assert state(env, run)["worker_resumes"] == 1


# ------------------------------------------------------------------ duplicates, cancellation, limits


def test_duplicate_events_and_redelivered_jobs_resume_once(env):
    run = waiting_for_binder(env)
    submit_binder(env, run)
    task = created_task(env, run)
    dup = env.client.post(f"/v1/tasks/{task}/submissions", headers=INSURER, json={"fields": BOUND_BINDER})
    assert dup.status_code in (201, 409), dup.text
    assert env.worker.wake_automation() == 1
    assert env.worker.wake_automation() == 0, "the same state is queued once"
    env.worker.run_until_idle()
    used = run_view(env, run)["steps_used"]
    with env.db.tx() as conn:  # the queue hands the finished job out again
        conn.exec_driver_sql("UPDATE job SET state = 'QUEUED', lease_owner = NULL, attempt = 0 WHERE kind = 'advance_automation'")
    env.worker.run_until_idle()
    with env.db.read() as conn:
        job = one(conn, "SELECT state, checkpoint_json FROM job WHERE kind = 'advance_automation'")
    assert job["state"] == "SUCCEEDED" and "already advanced" in job["checkpoint_json"]
    assert run_view(env, run)["steps_used"] == used


def test_a_cancelled_waiting_run_is_never_resumed(env):
    run = waiting_for_binder(env)
    f = fence(env, run)
    used = run_view(env, run)["steps_used"]
    env.client.post(f"/v1/agent-runs/{run['run_id']}/cancel", headers=CLOSER, json={"reason": "stop"})
    submit_binder(env, run)
    assert env.worker.wake_automation() == 0
    assert resume_waiting(env.db, env.settings, "tenant-demo", run["run_id"], f, owner="worker:x")["skipped"].startswith("run CANCELLED")
    assert run_view(env, run)["steps_used"] == used
    assert state(env, run)["status"] == "CANCELLED" and state(env, run)["pending"] is None
    assert resume(env, run)["status"] == "CANCELLED"


def test_a_run_whose_time_has_passed_no_longer_waits_or_asks(env):
    asking = offline_run(env, "loan-demo-002")
    assert advance(env, asking)["status"] == "NEEDS_CONFIRMATION"
    waiting = waiting_for_binder(env)
    clock.offset += timedelta(hours=2)
    for run in (waiting, asking):
        seen = state(env, run)
        assert (seen["status"], seen["pending"], seen["waiting"]) == ("AUTHORIZATION_ENDED", None, None)
        assert "still stands" in seen["message"]
    assert writes(env, asking) == []


def test_automatic_resumes_are_bounded(env):
    run = waiting_for_binder(env)
    submit_binder(env, run)
    with env.db.tx() as conn:
        execute(conn, "UPDATE automation_state SET resumes = :n WHERE run_id = :r", n=engine_mod.MAX_WORKER_RESUMES, r=run["run_id"])
    used = run_view(env, run)["steps_used"]
    assert env.worker.wake_automation() == 1
    env.worker.run_until_idle()
    assert state(env, run)["status"] == "RESUME_LIMIT" and run_view(env, run)["steps_used"] == used
    assert env.worker.wake_automation() == 0
    assert resume(env, run)["status"] == "NEEDS_CONFIRMATION", "the closer can still continue it"


def test_a_worker_job_yields_to_a_concurrent_advance(env):
    run = waiting_for_binder(env)
    submit_binder(env, run)
    assert env.worker.wake_automation() == 1
    used = run_view(env, run)["steps_used"]
    other = acquire(env.db, "tenant-demo", run["run_id"], "loan-demo-002", owner="closer-tab")
    env.worker.run_until_idle()
    with env.db.read() as conn:
        job = one(conn, "SELECT state, checkpoint_json FROM job WHERE kind = 'advance_automation'")
    assert job["state"] == "SUCCEEDED" and "already advanced" in job["checkpoint_json"]
    assert run_view(env, run)["steps_used"] == used
    assert other.release(None, event_cursor=None, resumed=False)


def test_lease_contention_is_retried_with_backoff_then_dead_lettered(env, monkeypatch):
    run = waiting_for_binder(env)
    submit_binder(env, run)
    assert env.worker.wake_automation() == 1
    monkeypatch.setattr(engine_mod, "acquire", lambda *a, **k: None)
    attempts = []
    for _ in range(6):
        env.worker.run_until_idle()
        with env.db.read() as conn:
            job = one(conn, "SELECT state, attempt, last_error FROM job WHERE kind = 'advance_automation'")
        attempts.append((job["state"], job["attempt"], job["last_error"]))
        clock.offset += timedelta(seconds=90)
    assert attempts[0] == ("QUEUED", 1, "AutomationBusy")
    assert attempts[-1][0] == "DEAD" and max(a for _, a, _ in attempts) <= 5, attempts
    assert state(env, run)["status"] == "WAITING_FOR_EVIDENCE", "a dead-lettered resume leaves the run waiting for the closer"


# ------------------------------------------------------------------ who may continue a run


def test_only_the_authorizing_closer_may_continue_a_run(env):
    run = offline_run(env, "loan-demo-002")
    advance(env, run)
    assert resume(env, run, who=APPROVER, expect=403)["code"] == "NOT_RUN_AUTHORIZER"
    assert resume(env, run, who=TITLE, expect=404)["code"] == "NOT_FOUND"
    assert resume(env, run, who=run_headers(run), expect=403)["code"] == "RUN_TOKEN_GATEWAY_ONLY"
    s2 = env.client.post("/v1/demo/sessions").json()
    other = {"Authorization": f"Bearer {next(i['token'] for i in s2['identities'] if i['base_id'] == 'closer-ana')}"}
    assert resume(env, run, who=other, expect=404)["code"] == "NOT_FOUND"
    assert env.client.get(f"/v1/agent-runs/{run['run_id']}/automation", headers=other).status_code == 404
    assert writes(env, run) == []


def test_continuing_from_a_session_keeps_the_runs_limits(env):
    run = offline_run(env, "loan-demo-002", max_steps=3)
    out = resume(env, run)
    assert out["status"] == "FAILED" and "STEP_BUDGET_EXHAUSTED" in out["message"]
    view = run_view(env, run)
    assert view["steps_used"] == 3 and {i["agent_name"] for i in view["invocations"]} == {"offline-automation"}
    assert all(i["tool"] in set(view["approved_capabilities"]) for i in view["invocations"])
    assert {i["classification"] for i in view["invocations"]} == {"read"}
