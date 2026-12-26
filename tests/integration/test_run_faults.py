"""Regression tests for the four agent-run faults."""

from __future__ import annotations

import json
import re
from datetime import timedelta

import pytest

from mortgage.adapters.base import LocalEventLogAdapter
from mortgage.automation import INFERENCE_LABEL, engine as engine_mod
from mortgage.db import clock, execute, one
from mortgage.services import agents, artifacts
from mortgage.worker.main import Worker
from tests.conftest import CLOSER, INSURER
from tests.integration.test_agent_security import invoke_raw, run_headers
from tests.integration.test_agents_workspace import start_run
from tests.integration.test_durable_automation import (
    agent_ctx,
    fence,
    state,
    submit_binder,
    waiting_for_binder,
)
from tests.integration.test_offline_automation import (
    advance,
    confirm_pending,
    offline_run,
    run_view,
)


def nested_dict(depth: int) -> dict:
    """Build a dict nested `depth` levels deep without Python recursion."""
    obj: dict = {}
    for _ in range(depth - 1):
        obj = {"a": obj}
    return obj


def nested_json(depth: int) -> str:
    """Build a JSON string nested `depth` levels deep without Python recursion."""
    return '{"a":' * (depth - 1) + '{}' + '}' * (depth - 1)


def offline_run_with_duration(env, loan: str, max_duration_seconds: int = 900):
    return start_run(
        env,
        loan=loan,
        who=CLOSER,
        max_steps=60,
        max_duration_seconds=max_duration_seconds,
        network_name="offline_automation",
        inference=INFERENCE_LABEL,
        objective=f"Bring {loan} to external-review readiness",
    )


def _auto_state(env, run_id: str) -> dict:
    with env.db.read() as conn:
        return one(conn, "SELECT * FROM automation_state WHERE run_id = :r", r=run_id)


def _waiting_for_binder_in_new_session(env):
    """Create a fresh demo session and a waiting run on its own loan-demo-002."""
    sess = env.client.post("/v1/demo/sessions").json()
    closer = {"Authorization": f"Bearer {next(i['token'] for i in sess['identities'] if i['base_id'] == 'closer-ana')}"}
    insurer = {"Authorization": f"Bearer {next(i['token'] for i in sess['identities'] if i['base_id'] == 'insurer-ivy')}"}
    run = start_run(
        env,
        loan="loan-demo-002",
        who=closer,
        max_steps=60,
        network_name="offline_automation",
        inference=INFERENCE_LABEL,
        objective="Bring loan-demo-002 to external-review readiness",
    )
    out = advance(env, run)
    waiting = confirm_pending(env, run, out, "create_counterparty_task")
    assert waiting["status"] == "WAITING_FOR_EVIDENCE"
    tasks = env.client.get("/v1/loans/loan-demo-002/tasks", headers=closer).json()["items"]
    task_id = tasks[0]["task_id"]
    return run, closer, insurer, task_id


def _submit_binder_with(env, insurer, task_id):
    fields = {
        "binder_status": "BOUND",
        "coverage_amount_minor": 42000000,
        "annual_premium_minor": 438000,
        "effective_date": "2026-12-10",
        "open_exception": None,
    }
    r = env.client.post(f"/v1/tasks/{task_id}/submissions", headers=insurer, json={"fields": fields})
    assert r.status_code == 201 and r.json()["state"] == "VALIDATED", r.text


# ------------------------------------------------------------------ Fault 1: over-deep invocation arguments


@pytest.mark.parametrize("depth", [51, 300, 500])
@pytest.mark.parametrize("tool", ["get_loan_summary", "no_such_tool", "create_correction_proposal"])
def test_over_deep_invocation_arguments_are_refused_and_stored_empty(env, depth, tool):
    run = start_run(env, caps=["get_loan_summary"])
    resp = invoke_raw(env, run, tool, nested_dict(depth), key=f"deep-{tool}-{depth}")
    assert resp.status_code == 200, resp.text
    receipt = resp.json()
    assert receipt["status"] == "REFUSED"
    assert receipt["error_code"] == "INVALID_ARGUMENTS"

    with env.db.read() as conn:
        row = one(
            conn,
            "SELECT args_json, status, error_code FROM agent_invocation WHERE run_id = :r AND idempotency_key = :k",
            r=run["run_id"],
            k=f"deep-{tool}-{depth}",
        )
    assert row is not None
    assert row["args_json"] == "{}"
    assert row["status"] == "REFUSED"
    assert row["error_code"] == "INVALID_ARGUMENTS"

    # Run GET and cancel remain healthy (200) instead of failing with 500.
    get_resp = env.client.get(f"/v1/agent-runs/{run['run_id']}", headers=CLOSER)
    assert get_resp.status_code == 200, get_resp.text
    assert get_resp.json()["invocations"][-1]["arguments"] == {}

    cancel_resp = env.client.post(f"/v1/agent-runs/{run['run_id']}/cancel", headers=CLOSER, json={"reason": "done"})
    assert cancel_resp.status_code == 200, cancel_resp.text
    assert cancel_resp.json()["invocations"][-1]["arguments"] == {}


def test_over_deep_idempotency_replay_and_mismatch(env):
    run = start_run(env, caps=["get_loan_summary"])
    deep = nested_dict(120)
    first = invoke_raw(env, run, "get_loan_summary", deep, key="deep-idem")
    assert first.status_code == 200 and first.json()["error_code"] == "INVALID_ARGUMENTS"
    replay = invoke_raw(env, run, "get_loan_summary", deep, key="deep-idem")
    assert replay.status_code == 200 and replay.json()["replayed"] is True
    assert replay.json()["error_code"] == "INVALID_ARGUMENTS"
    mismatch = invoke_raw(env, run, "get_loan_summary", {}, key="deep-idem")
    assert mismatch.status_code == 409 and mismatch.json()["code"] == "IDEMPOTENCY_MISMATCH"


def test_depth_check_boundary_and_stack_safety(env):
    # Exactly MAX_JSON_DEPTH (50) is allowed; 51 is refused; deep & cyclic do not recurse/overflow.
    assert artifacts.exceeds_json_depth(nested_dict(artifacts.MAX_JSON_DEPTH)) is False
    assert artifacts.exceeds_json_depth(nested_dict(artifacts.MAX_JSON_DEPTH + 1)) is True
    assert artifacts.exceeds_json_depth(nested_dict(1500)) is True

    cyclic: dict = {}
    cyclic["self"] = cyclic
    assert artifacts.exceeds_json_depth(cyclic) is True

    # Direct service call with depth 1500 (past Python's default recursion limit of 1000).
    run = start_run(env, caps=["get_loan_summary"])
    receipt = agents.invoke(agent_ctx(env, run), run["run_id"], {"tool": "get_loan_summary", "arguments": nested_dict(1500)}, "deep-1500")
    assert receipt["status"] == "REFUSED"
    assert receipt["error_code"] == "INVALID_ARGUMENTS"

    # Depth 50 is NOT rejected as INVALID_ARGUMENTS for nesting (unknown tool reaches UNKNOWN_CAPABILITY).
    ok50 = invoke_raw(env, run, "no_such_tool", nested_dict(artifacts.MAX_JSON_DEPTH), key="depth-50")
    assert ok50.status_code == 200 and ok50.json()["error_code"] == "UNKNOWN_CAPABILITY"

    bad51 = invoke_raw(env, run, "no_such_tool", nested_dict(artifacts.MAX_JSON_DEPTH + 1), key="depth-51")
    assert bad51.status_code == 200 and bad51.json()["error_code"] == "INVALID_ARGUMENTS"


def test_nested_list_inside_dict_is_depth_checked(env):
    run = start_run(env, caps=["get_loan_summary"])
    value: list = []
    for _ in range(artifacts.MAX_JSON_DEPTH):
        value = [value]
    # Root dict is depth 1, outer list is depth 2, innermost list is depth 51.
    resp = invoke_raw(env, run, "get_loan_summary", {"items": value}, key="deep-list")
    assert resp.status_code == 200
    assert resp.json()["error_code"] == "INVALID_ARGUMENTS"


@pytest.mark.parametrize("depth", [51, 500])
def test_legacy_over_deep_stored_invocation_reads_as_empty_arguments(env, depth):
    run = start_run(env, caps=["get_loan_summary"])
    first = invoke_raw(env, run, "get_loan_summary", {"loan_id": "loan-demo-001"}, key="legacy")
    assert first.status_code == 200 and first.json()["status"] == "SUCCEEDED"

    with env.db.tx() as conn:
        execute(
            conn,
            "UPDATE agent_invocation SET args_json = :a WHERE run_id = :r AND idempotency_key = 'legacy'",
            a=nested_json(depth),
            r=run["run_id"],
        )

    get_resp = env.client.get(f"/v1/agent-runs/{run['run_id']}", headers=CLOSER)
    assert get_resp.status_code == 200, get_resp.text
    assert get_resp.json()["invocations"][0]["arguments"] == {}

    cancel_resp = env.client.post(f"/v1/agent-runs/{run['run_id']}/cancel", headers=CLOSER, json={"reason": "cleanup"})
    assert cancel_resp.status_code == 200, cancel_resp.text
    assert cancel_resp.json()["invocations"][0]["arguments"] == {}


# ------------------------------------------------------------------ Fault 2: outage retry storm & resume budget


def test_unexpected_error_does_not_burn_resumes_and_backs_off_30_seconds(env, monkeypatch):
    run = waiting_for_binder(env)
    submit_binder(env, run)

    orig_run = engine_mod._Advance.run

    def boom(self, confirm, decline):
        raise RuntimeError("transient outage")

    monkeypatch.setattr(engine_mod._Advance, "run", boom)
    assert env.worker.wake_automation() == 1
    env.worker.run_until_idle()

    st = _auto_state(env, run["run_id"])
    assert st["last_error"] == "RuntimeError"
    assert st["resumes"] == 0, "unexpected error must not increment resumes"
    assert st["status"] == "WAITING_FOR_EVIDENCE"

    # Immediately and at 29 seconds, run is excluded by backoff.
    assert env.worker.wake_automation() == 0
    assert engine_mod.due_for_resume(env.db) == []
    clock.offset += timedelta(seconds=29)
    assert engine_mod.due_for_resume(env.db) == []
    assert env.worker.wake_automation() == 0

    # At 30 seconds elapsed, run becomes eligible again.
    clock.offset += timedelta(seconds=1)
    assert [r["run_id"] for r in engine_mod.due_for_resume(env.db)] == [run["run_id"]]
    assert env.worker.wake_automation() == 1

    # Outage ends; subsequent successful advance clears last_error and increments resumes by 1.
    monkeypatch.setattr(engine_mod._Advance, "run", orig_run)
    env.worker.run_until_idle()
    st_after = _auto_state(env, run["run_id"])
    assert st_after["status"] == "NEEDS_CONFIRMATION"
    assert st_after["last_error"] is None
    assert st_after["resumes"] == 1


def test_backed_off_run_does_not_block_due_run_with_limit_1(env, monkeypatch):
    run1 = waiting_for_binder(env)
    run2, _closer2, insurer2, task2 = _waiting_for_binder_in_new_session(env)
    submit_binder(env, run1)
    _submit_binder_with(env, insurer2, task2)

    # Make run1 fail so it enters 30s backoff.
    orig_run = engine_mod._Advance.run
    monkeypatch.setattr(engine_mod._Advance, "run", lambda self, c, d: (_ for _ in ()).throw(RuntimeError("outage")))
    with env.db.tx() as conn:
        execute(conn, "UPDATE automation_state SET updated_at = :u WHERE run_id = :r",
                u=clock.iso(clock.now() - timedelta(seconds=10)), r=run1["run_id"])
        execute(conn, "UPDATE automation_state SET updated_at = :u WHERE run_id = :r",
                u=clock.iso(clock.now() - timedelta(seconds=5)), r=run2["run_id"])
    assert env.worker.wake_automation(limit=1) == 1
    env.worker.run_until_idle()
    assert _auto_state(env, run1["run_id"])["last_error"] == "RuntimeError"

    # Restore and keep run1 strictly older than run2 so it would sit first without backoff filtering.
    monkeypatch.setattr(engine_mod._Advance, "run", orig_run)
    with env.db.tx() as conn:
        execute(conn, "UPDATE automation_state SET updated_at = :u WHERE run_id = :r",
                u=clock.iso(clock.now() - timedelta(seconds=10)), r=run1["run_id"])
        execute(conn, "UPDATE automation_state SET updated_at = :u WHERE run_id = :r",
                u=clock.iso(clock.now() - timedelta(seconds=5)), r=run2["run_id"])

    due = engine_mod.due_for_resume(env.db, limit=1)
    assert [r["run_id"] for r in due] == [run2["run_id"]]


def test_persistent_failure_still_ends_at_run_deadline(env, monkeypatch):
    run = offline_run_with_duration(env, "loan-demo-002", max_duration_seconds=60)
    waiting = confirm_pending(env, run, advance(env, run), "create_counterparty_task")
    assert waiting["status"] == "WAITING_FOR_EVIDENCE"
    submit_binder(env, run)

    monkeypatch.setattr(engine_mod._Advance, "run", lambda self, c, d: (_ for _ in ()).throw(RuntimeError("still down")))
    assert env.worker.wake_automation() == 1
    env.worker.run_until_idle()
    assert _auto_state(env, run["run_id"])["resumes"] == 0
    assert _auto_state(env, run["run_id"])["last_error"] == "RuntimeError"

    clock.offset += timedelta(seconds=61)
    assert env.worker.wake_automation() == 1
    env.worker.run_until_idle()
    st = state(env, run)
    assert st["status"] == "AUTHORIZATION_ENDED"
    assert engine_mod.due_for_resume(env.db) == []


# ------------------------------------------------------------------ Fault 3: dead-lettered resume jobs


def test_dead_resume_job_marks_run_resume_limit_and_unblocks_queue(env, monkeypatch):
    run1 = waiting_for_binder(env)
    run2, closer2, insurer2, task2 = _waiting_for_binder_in_new_session(env)
    submit_binder(env, run1)
    _submit_binder_with(env, insurer2, task2)

    # Ensure run1 is older so it is always picked first under limit=1.
    with env.db.tx() as conn:
        execute(conn, "UPDATE automation_state SET updated_at = :u WHERE run_id = :r",
                u=clock.iso(clock.now() - timedelta(seconds=20)), r=run1["run_id"])
        execute(conn, "UPDATE automation_state SET updated_at = :u WHERE run_id = :r",
                u=clock.iso(clock.now() - timedelta(seconds=10)), r=run2["run_id"])

    # Exhaust retries on run1's resume job via lease contention until it is DEAD.
    orig_acquire = engine_mod.acquire
    monkeypatch.setattr(engine_mod, "acquire", lambda *a, **k: None)
    assert env.worker.wake_automation(limit=1) == 1
    for _ in range(6):
        env.worker.run_until_idle()
        clock.offset += timedelta(seconds=90)
    with env.db.read() as conn:
        j = one(conn, "SELECT state FROM job WHERE dedupe_key = :k",
                k=f"automation:tenant-demo:{run1['run_id']}:{fence(env, run1)}")
    assert j["state"] == "DEAD"

    # Restore acquire; wake_automation(limit=1) marks run1 RESUME_LIMIT and returns 0.
    monkeypatch.setattr(engine_mod, "acquire", orig_acquire)
    assert env.worker.wake_automation(limit=1) == 0
    st1 = state(env, run1)
    assert st1["status"] == "RESUME_LIMIT"
    assert st1["message"] == "Automatic resume failed; continue it from the workspace."

    # Next wake_automation(limit=1) is no longer blocked and picks up run2.
    assert env.worker.wake_automation(limit=1) == 1
    env.worker.run_until_idle()
    assert state(env, run2, who=closer2)["status"] == "NEEDS_CONFIRMATION"

    # The closer can still manually continue run1 from the workspace.
    res = env.client.post(f"/v1/agent-runs/{run1['run_id']}/automation/resume", headers=CLOSER, json={})
    assert res.status_code == 200, res.text
    assert res.json()["status"] == "NEEDS_CONFIRMATION"


def test_non_dead_resume_job_is_still_skipped(env):
    run = waiting_for_binder(env)
    submit_binder(env, run)
    assert env.worker.wake_automation() == 1
    assert env.worker.wake_automation() == 0
    assert state(env, run)["status"] == "WAITING_FOR_EVIDENCE"


# ------------------------------------------------------------------ Fault 4: torn JSONL lines in LocalEventLogAdapter


def test_local_event_log_skips_torn_lines_and_separates_appended_record(tmp_path):
    log_path = tmp_path / "events.jsonl"
    first = json.dumps({"idempotency_key": "k-1", "provider_request_id": "local-00000001", "payload": {"n": 1}}, sort_keys=True)
    log_path.write_bytes((first + '\n{"idempotency_key":"k-torn","provi').encode("utf-8"))

    adapter = LocalEventLogAdapter(log_path)
    assert adapter.readback("k-1") == "local-00000001"
    assert adapter.readback("k-torn") is None

    req_id = adapter.deliver("k-2", {"n": 2})
    assert req_id == "local-00000002"
    assert adapter.readback("k-2") == "local-00000002"

    raw = log_path.read_bytes()
    assert raw.endswith(b"\n")
    lines = raw.split(b"\n")
    # Torn line must stay on its own line, NOT joined with the newly appended record.
    assert lines[1] == b'{"idempotency_key":"k-torn","provi'
    assert json.loads(lines[2].decode("utf-8"))["idempotency_key"] == "k-2"


def test_local_event_log_skips_corrupt_middle_line_and_keeps_ids_unique(tmp_path):
    log_path = tmp_path / "events.jsonl"
    r1 = json.dumps({"idempotency_key": "k-1", "provider_request_id": "local-00000001", "payload": {}}, sort_keys=True).encode("utf-8")
    r2 = json.dumps({"idempotency_key": "k-2", "provider_request_id": "local-00000003", "payload": {}}, sort_keys=True).encode("utf-8")
    log_path.write_bytes(
        r1 + b"\n"
        + b"\xff\xfe\n"
        + b"[1, 2, 3]\n"
        + b'{"idempotency_key":"k-missing"}\n'
        + b"\n"
        + r2 + b"\n"
    )

    adapter = LocalEventLogAdapter(log_path)
    assert adapter.readback("k-1") == "local-00000001"
    assert adapter.readback("k-2") == "local-00000003"
    assert adapter.readback("k-missing") is None

    req_id = adapter.deliver("k-3", {"n": 3})
    assert req_id == "local-00000004"
    assert re.fullmatch(r"local-\d{8}", req_id)
    assert adapter.readback("k-3") == "local-00000004"


def test_uncertain_outbox_delivery_is_reconciled_by_readback_without_resend(env, tmp_path):
    log_path = tmp_path / "events.jsonl"
    existing = json.dumps({"idempotency_key": "k-uncertain", "provider_request_id": "local-00000001", "payload": {"ok": True}}, sort_keys=True)
    log_path.write_bytes((existing + '\n{"broken":').encode("utf-8"))

    adapter = LocalEventLogAdapter(log_path)
    orig_deliver = adapter.deliver

    def fail_if_called(*args, **kwargs):
        raise AssertionError("reconcile_uncertain must never re-send")

    adapter.deliver = fail_if_called
    worker = Worker(env.db, env.settings, adapters={"local_event_log": adapter})

    env.evaluate("loan-demo-002")
    with env.db.tx() as conn:
        row = one(conn, "SELECT outbox_id FROM outbox LIMIT 1")
        assert row is not None
        execute(
            conn,
            "UPDATE outbox SET state = 'UNCERTAIN', idempotency_key = 'k-uncertain' WHERE outbox_id = :o",
            o=row["outbox_id"],
        )

    assert worker.reconcile_uncertain() == 1
    with env.db.read() as conn:
        updated = one(conn, "SELECT state, provider_request_id FROM outbox WHERE outbox_id = :o", o=row["outbox_id"])
    assert updated == {"state": "DELIVERED", "provider_request_id": "local-00000001"}
    adapter.deliver = orig_deliver
