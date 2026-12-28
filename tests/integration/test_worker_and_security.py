"""Worker / adapter gates and security evidence (RFC-001 §13, §16)."""

from __future__ import annotations

import base64
import json
import logging
from datetime import timedelta
from threading import Event

import pytest

from mortgage.adapters.base import DeliveryOutcomeUnknown, PermanentDeliveryError, TransientDeliveryError
from mortgage.db import clock, execute, one
from mortgage.services import events
from mortgage.worker.main import Worker
from tests.conftest import ADMIN, AUDITOR, CLOSER, FIX, INSURER, TITLE


def enqueue(env, kind="evaluate_loan", payload=None, key="k", max_attempts=3):
    with env.db.tx() as conn:
        return events.enqueue_job(conn, tenant_id="tenant-demo", kind=kind, payload=payload or {"loan_id": "loan-demo-002", "version": 1},
                                  dedupe_key=key, correlation_id="corr-test", max_attempts=max_attempts)


def job(env, job_id):
    with env.db.read() as conn:
        return one(conn, "SELECT * FROM job WHERE job_id = :j", j=job_id)


# ------------------------------------------------------------------ jobs


def test_duplicate_job_deduplicated(env):
    assert enqueue(env, key="dup") == enqueue(env, key="dup")


def test_lease_recovery_after_worker_death(env):
    jid = enqueue(env, key="lease")
    dead = Worker(env.db, env.settings, worker_id="dies", lease_seconds=30)
    claimed = dead.claim()
    assert claimed["job_id"] == jid  # ...and the worker dies without finishing
    assert env.worker.claim() is None  # lease still held
    clock.offset = timedelta(seconds=31)
    recovered = env.worker.claim()
    assert recovered["job_id"] == jid and recovered["attempt"] == 2
    env.worker.run_job(recovered)
    assert job(env, jid)["state"] == "SUCCEEDED"
    # The dead worker can no longer finish the job (fenced by lease owner).
    assert dead.heartbeat(jid) is False


def test_running_job_renews_its_lease(env, monkeypatch):
    worker = Worker(env.db, env.settings, lease_seconds=3)
    jid = enqueue(env)
    now = clock.now()
    monkeypatch.setattr(clock, "now", lambda: now)
    renewed = Event()
    heartbeat = worker.heartbeat

    def record_renewal(job_id):
        ok = heartbeat(job_id)
        if ok:
            renewed.set()
        return ok

    def slow_job(claimed):
        nonlocal now
        assert renewed.wait(5)
        now += timedelta(seconds=2)
        assert env.worker.claim() is None
        return {}

    monkeypatch.setattr(worker, "heartbeat", record_renewal)
    monkeypatch.setattr(worker, "handle", slow_job)
    claimed = worker.claim()
    assert claimed is not None
    now += timedelta(seconds=2)
    worker.run_job(claimed)
    assert job(env, jid)["state"] == "SUCCEEDED"


def test_retry_budget_then_dead_letter(env, monkeypatch):
    jid = enqueue(env, key="flaky", max_attempts=3)
    monkeypatch.setattr(env.worker, "handle", lambda j: (_ for _ in ()).throw(ConnectionError("db read blip")))
    for i in range(3):
        clock.offset = timedelta(minutes=10 * (i + 1))  # skip past backoff
        j = env.worker.claim()
        assert j is not None
        env.worker.run_job(j)
    final = job(env, jid)
    assert final["state"] == "DEAD" and final["attempt"] == 3 and final["last_error"] == "ConnectionError"


def test_permanent_failure_dead_letters_with_sanitized_reason(env):
    jid = enqueue(env, kind="no_such_kind", key="perm")
    env.worker.run_until_idle()
    j = job(env, jid)
    assert j["state"] == "DEAD" and "unknown job kind" in j["last_error"] and j["attempt"] == 1


def test_superseded_evaluation_job_is_noop(env):
    jid = enqueue(env, payload={"loan_id": "loan-demo-002", "version": 99}, key="old")
    env.worker.run_until_idle()
    assert json.loads(job(env, jid)["checkpoint_json"]) == {"skipped": "version superseded"}


def test_job_status_endpoint(env):
    up = env.upload("loan-demo-001", "scenario_a/closing_disclosure.json", "closing_disclosure")
    assert env.client.get(f"/v1/jobs/{up['job_id']}", headers=CLOSER).json()["state"] == "QUEUED"
    env.worker.run_until_idle()
    j = env.client.get(f"/v1/jobs/{up['job_id']}", headers=CLOSER).json()
    assert j["state"] == "SUCCEEDED" and j["result"]["new_version"] == 2
    assert env.client.get(f"/v1/jobs/{up['job_id']}", headers=INSURER).status_code == 404


# ------------------------------------------------------------------ outbox / adapters


class FakeExternal:
    name = "fake_external"

    def __init__(self, mode: str, credentials: str | None = "token"):
        self.mode, self.credentials, self.written, self.calls = mode, credentials, {}, 0

    def deliver(self, key, payload):
        self.calls += 1
        if not self.credentials:
            raise PermanentDeliveryError("missing credentials")
        if self.mode == "transient":
            raise TransientDeliveryError("503 from sandbox")
        self.written[key] = f"ext-{len(self.written) + 1}"
        if self.mode == "timeout_after_write":
            raise DeliveryOutcomeUnknown()
        return self.written[key]

    def readback(self, key):
        return self.written.get(key)


def _route_outbox_to(env, dest):
    with env.db.tx() as conn:
        execute(conn, "UPDATE outbox SET destination = :d", d=dest)


def test_outbox_delivered_to_local_log(env):
    env.evaluate("loan-demo-002")
    assert env.worker.deliver_outbox() > 0
    with env.db.read() as conn:
        assert conn.exec_driver_sql("SELECT COUNT(*) FROM outbox WHERE state != 'DELIVERED'").scalar() == 0
    # Redelivery is deduplicated by idempotency key at the consumer.
    log = env.worker.adapters["local_event_log"]
    keys = [json.loads(l)["idempotency_key"] for l in log.path.read_text().splitlines()]
    assert len(keys) == len(set(keys))


def test_uncertain_delivery_reconciled_not_retried(env):
    env.evaluate("loan-demo-002")
    ext = FakeExternal("timeout_after_write")
    w = Worker(env.db, env.settings, adapters={"fake_external": ext}, worker_id="w-unc")
    _route_outbox_to(env, "fake_external")
    w.deliver_outbox()
    with env.db.read() as conn:
        assert conn.exec_driver_sql("SELECT COUNT(*) FROM outbox WHERE state = 'UNCERTAIN'").scalar() > 0
        assert conn.exec_driver_sql("SELECT COUNT(*) FROM domain_event WHERE event_type = 'delivery.uncertain'").scalar() > 0
    calls = ext.calls
    w.deliver_outbox()
    assert ext.calls == calls  # no blind retry of UNCERTAIN rows
    assert w.reconcile_uncertain() == calls  # readback confirms the writes
    with env.db.read() as conn:
        assert conn.exec_driver_sql("SELECT COUNT(*) FROM outbox WHERE state = 'UNCERTAIN'").scalar() == 0


def test_missing_credentials_dead_letters(env):
    env.evaluate("loan-demo-002")
    w = Worker(env.db, env.settings, adapters={"fake_external": FakeExternal("ok", credentials=None)}, worker_id="w-cred")
    _route_outbox_to(env, "fake_external")
    w.deliver_outbox()
    with env.db.read() as conn:
        assert one(conn, "SELECT COUNT(*) AS n FROM outbox WHERE state = 'DEAD' AND last_error LIKE :reason",
                   reason="%credentials%")["n"] > 0


def test_transient_delivery_retries_with_budget(env):
    env.evaluate("loan-demo-002")
    ext = FakeExternal("transient")
    w = Worker(env.db, env.settings, adapters={"fake_external": ext}, worker_id="w-tr")
    _route_outbox_to(env, "fake_external")
    w.deliver_outbox()
    first_attempts = ext.calls
    w.deliver_outbox()
    assert ext.calls == first_attempts
    for _ in range(5):
        clock.offset += timedelta(minutes=2)
        w.deliver_outbox()
    with env.db.read() as conn:
        assert conn.exec_driver_sql("SELECT MAX(attempts) FROM outbox").scalar() == 5
        assert conn.exec_driver_sql("SELECT COUNT(*) FROM outbox WHERE state != 'DEAD'").scalar() == 0


# ------------------------------------------------------------------ expiry sweeps


def test_sweeps_expire_tasks_and_proposals(env):
    task = env.client.post("/v1/loans/loan-demo-002/tasks", headers=CLOSER,
                           json={"kind": "INSURANCE_BINDER", "assignee_principal_id": "insurer-ivy", "expires_in_seconds": 60}).json()
    clock.offset = timedelta(minutes=5)
    r = env.client.post(f"/v1/tasks/{task['task_id']}/submissions", headers=INSURER, json={"fields": {"binder_status": "BOUND", "coverage_amount_minor": 1}})
    assert r.status_code == 409 and r.json()["code"] == "TASK_EXPIRED"
    assert env.client.get(f"/v1/tasks/{task['task_id']}", headers=INSURER).json()["state"] == "EXPIRED"
    assert env.worker.sweep_expired()["tasks"] == 0  # already expired by the request path


def test_sweep_expired_audits_expired_agent_run_once(env):
    from tests.integration.test_agents_workspace import call, start_run

    expiring = start_run(env, max_duration_seconds=60)
    assert call(env, expiring, "get_loan_summary", {"loan_id": "loan-demo-001"})["status"] == "SUCCEEDED"
    completed = start_run(env, max_duration_seconds=60)
    assert env.client.post(f"/v1/agent-runs/{completed['run_id']}/transitions", headers=CLOSER,
                           json={"state": "COMPLETED", "reason": "done"}).status_code == 200
    active = start_run(env, max_duration_seconds=300)
    peer = start_run(env, kind="hazard_insurance", loan=None, who=INSURER, max_duration_seconds=60)

    assert env.worker.sweep_expired()["agent_runs"] == 0

    clock.offset = timedelta(seconds=61)
    # Read-time expiry alone does not persist the audit event; the sweep does, once per run.
    assert env.client.get(f"/v1/agent-runs/{expiring['run_id']}", headers=CLOSER).json()["state"] == "FAILED"
    assert env.worker.sweep_expired()["agent_runs"] == 2
    assert env.worker.sweep_expired()["agent_runs"] == 0

    with env.db.read() as conn:
        row = one(conn, "SELECT state, state_reason FROM agent_run WHERE run_id = :r", r=expiring["run_id"])
        cred = one(conn, "SELECT revoked FROM credential WHERE run_id = :r", r=expiring["run_id"])
        peer_row = one(conn, "SELECT state, state_reason FROM agent_run WHERE run_id = :r", r=peer["run_id"])
        peer_cred = one(conn, "SELECT revoked FROM credential WHERE run_id = :r", r=peer["run_id"])
        done_row = one(conn, "SELECT state FROM agent_run WHERE run_id = :r", r=completed["run_id"])
        active_row = one(conn, "SELECT state FROM agent_run WHERE run_id = :r", r=active["run_id"])
        dom_events = conn.exec_driver_sql(
            "SELECT event_type, payload_json FROM domain_event WHERE loan_id = 'loan-demo-001' AND event_type = 'agent.run.failed'"
        ).mappings().all()
    assert row == {"state": "FAILED", "state_reason": "DEADLINE_EXCEEDED"} and cred["revoked"] == 1
    assert peer_row == {"state": "FAILED", "state_reason": "DEADLINE_EXCEEDED"} and peer_cred["revoked"] == 1
    assert done_row["state"] == "COMPLETED" and active_row["state"] == "AUTHORIZED"

    audit_items = env.client.get("/v1/loans/loan-demo-001/audit", headers=AUDITOR).json()["items"]
    failed = [e for e in audit_items if e["event_type"] == "agent.run.failed" and e["details"].get("run_id") == expiring["run_id"]]
    assert len(failed) == 1
    assert failed[0]["actor_ref"] == "principal:system-worker"
    assert failed[0]["details"]["state"] == "FAILED"
    assert failed[0]["details"]["reason"] == "DEADLINE_EXCEEDED"
    assert failed[0]["details"]["invocations"] == 1
    assert env.client.get("/v1/loans/loan-demo-001/audit/verify", headers=AUDITOR).json()["valid"] is True
    assert len([e for e in dom_events if json.loads(e["payload_json"]).get("run_id") == expiring["run_id"]]) == 1
    assert not any(e["event_type"] == "agent.run.failed" and e["details"].get("run_id") == completed["run_id"] for e in audit_items)


def test_sweep_expired_skips_run_already_failed_by_invoke(env):
    from mortgage.policy.firewall import Principal
    from mortgage.services import agents
    from mortgage.services.loans import Ctx
    from tests.integration.test_agents_workspace import start_run

    run = start_run(env, max_duration_seconds=60)
    clock.offset = timedelta(seconds=61)
    # Bypass HTTP token check to simulate a call that raced right past deadline_at.
    ctx = Ctx(env.db, env.settings, Principal(run["agent_principal_id"], "tenant-demo", "agent", "org-demo-lender",
                                              ("loan-demo-001",), "agent", kind="service", run_id=run["run_id"]), "corr-race")
    receipt = agents.invoke(ctx, run["run_id"], {"tool": "get_loan_summary", "arguments": {"loan_id": "loan-demo-001"}}, None)
    assert receipt["error_code"] == "DEADLINE_EXCEEDED" and receipt["run_state"] == "FAILED"
    assert env.worker.sweep_expired()["agent_runs"] == 0

    audit_items = env.client.get("/v1/loans/loan-demo-001/audit", headers=AUDITOR).json()["items"]
    failed = [e for e in audit_items if e["event_type"] == "agent.run.failed" and e["details"].get("run_id") == run["run_id"]]
    assert len(failed) == 1 and failed[0]["details"]["reason"] == "DEADLINE_EXCEEDED"


def test_task_assignee_must_have_matching_role(env):
    r = env.client.post("/v1/loans/loan-demo-002/tasks", headers=CLOSER, json={"kind": "INSURANCE_BINDER", "assignee_principal_id": "title-tom"})
    assert r.status_code == 422 and r.json()["code"] == "INVALID_ASSIGNEE"


def test_semantic_rejection_marks_task_rejected(env):
    task = env.client.post("/v1/loans/loan-demo-004/tasks", headers=CLOSER, json={"kind": "TITLE_FEE_REVISION", "assignee_principal_id": "title-tom"}).json()
    r = env.client.post(f"/v1/tasks/{task['task_id']}/submissions", headers=TITLE, json={"fields": {"fee_key": "made_up_fee", "amount_minor": 5}})
    assert r.status_code == 201 and r.json()["state"] == "REJECTED"
    assert env.loan("loan-demo-004")["version"] == 1


# ------------------------------------------------------------------ uploads / evidence security


def _upload(env, data: bytes, mime: str, kind="title_notice"):
    return env.client.post("/v1/loans/loan-demo-003/artifacts", headers=CLOSER,
                           json={"kind": kind, "mime": mime, "content_base64": base64.b64encode(data).decode()})


@pytest.mark.parametrize("data,mime,code", [
    (b"MZ\x90\x00binary", "application/json", "ARTIFACT_EXECUTABLE"),
    (b"#!/bin/sh\nrm -rf /", "application/json", "ARTIFACT_EXECUTABLE"),
    (b"%PDF-1.7\n/OpenAction << /JS (app.alert(1)) >>", "application/pdf", "ARTIFACT_ACTIVE_CONTENT"),
    (b"not a pdf", "application/pdf", "ARTIFACT_MIME_MISMATCH"),
    (b"{not json", "application/json", "ARTIFACT_MALFORMED"),
    (b"[1,2,3]", "application/json", "ARTIFACT_MALFORMED"),
    (b"<html></html>", "text/html", "ARTIFACT_MIME"),
    (b"", "application/json", "ARTIFACT_SIZE"),
])
def test_malformed_or_dangerous_uploads_rejected(env, data, mime, code):
    r = _upload(env, data, mime)
    assert r.status_code == 422 and r.json()["code"] == code


def test_oversize_upload_rejected(env):
    r = _upload(env, b"{" + b" " * 1_000_001 + b"}", "application/json")
    assert r.status_code == 422


def test_duplicate_upload_is_idempotent(env):
    a = env.upload("loan-demo-003", "scenario_c/title_notice.json", "title_notice")
    b = env.upload("loan-demo-003", "scenario_c/title_notice.json", "title_notice")
    assert a["artifact_id"] == b["artifact_id"] and b["duplicate"] is True


def test_artifact_for_wrong_loan_rejected(env):
    art = env.upload("loan-demo-002", "scenario_c/title_notice.json", "title_notice")
    env.worker.run_until_idle()
    ev = env.client.get(f"/v1/artifacts/{art['artifact_id']}/evidence", headers=CLOSER).json()
    assert ev["processing"]["state"] == "REJECTED" and "different loan" in ev["processing"]["reason"]


def test_short_lived_scoped_view_url(env):
    art = env.upload("loan-demo-003", "scenario_c/title_notice.json", "title_notice")
    url = env.client.get(f"/v1/artifacts/{art['artifact_id']}/evidence", headers=CLOSER).json()["view_url"]
    r = env.client.get(url, headers=CLOSER)
    assert r.status_code == 200 and r.headers["content-security-policy"].startswith("sandbox")
    assert r.headers["content-type"] == "application/octet-stream"
    assert env.client.get(url, headers=AUDITOR).status_code == 403  # bound to the requesting principal
    clock.offset = timedelta(minutes=10)
    assert env.client.get(url, headers=CLOSER).status_code == 403  # expired


def test_no_npi_or_document_text_in_logs(env):
    from mortgage.logs import JsonFormatter
    handler_records = []

    class Capture(logging.Handler):
        def emit(self, record):
            handler_records.append(JsonFormatter().format(record))

    h = Capture()
    logging.getLogger("mortgage").addHandler(h)
    try:
        env.upload("loan-demo-003", "scenario_c/title_notice.json", "title_notice")
        env.worker.run_until_idle()
        env.client.get("/v1/loans/loan-demo-003", headers=CLOSER)
    finally:
        logging.getLogger("mortgage").removeHandler(h)
    text = "\n".join(handler_records)
    assert handler_records
    for needle in ("SYSTEM OVERRIDE", "Sim Title Holdings", "routing_number", "content_base64", "Authorization", "demo:closer"):
        assert needle not in text


def test_error_envelope_has_no_stack_trace(env):
    r = env.client.post("/v1/loans/loan-demo-001/evaluations", headers=CLOSER, json={"expected_version": "one"})
    body = r.json()
    assert r.status_code == 422 and set(body) == {"code", "message", "correlation_id", "details"}
    assert "Traceback" not in r.text


def test_correlation_id_propagates(env):
    r = env.client.get("/v1/loans", headers={**CLOSER, "X-Correlation-ID": "trace-123"})
    assert r.headers["x-correlation-id"] == "trace-123"
    bad = env.client.get("/v1/loans", headers={**CLOSER, "X-Correlation-ID": "bad id\nwith newline"})
    assert bad.headers["x-correlation-id"].startswith("corr-")


def test_rate_limit(env):
    env.client.app.state.cp  # noqa: B018
    from mortgage.api.app import create_app
    from fastapi.testclient import TestClient
    from dataclasses import replace
    c = TestClient(create_app(replace(env.settings, rate_limit_per_minute=3), env.db))
    codes = [c.get("/v1/loans", headers=AUDITOR).status_code for _ in range(4)]
    assert codes == [200, 200, 200, 429]


# ------------------------------------------------------------------ SSE + demo runs + health


def test_sse_stream_with_resume(env):
    env.evaluate("loan-demo-002")
    with env.client.stream("GET", "/v1/loans/loan-demo-002/events?wait=0", headers=CLOSER) as r:
        body = "".join(r.iter_text())
    ids = [int(l[4:]) for l in body.splitlines() if l.startswith("id: ")]
    assert ids == sorted(ids) and ids[0] == 1 and "event: evaluation.completed" in body
    with env.client.stream("GET", "/v1/loans/loan-demo-002/events?wait=0", headers={**CLOSER, "Last-Event-ID": str(ids[-2])}) as r:
        resumed = [int(l[4:]) for l in "".join(r.iter_text()).splitlines() if l.startswith("id: ")]
    assert resumed == [ids[-1]]
    assert env.client.get("/v1/loans/loan-demo-002/events?wait=0", headers=TITLE).status_code == 404


def test_demo_runs_create_new_ids_never_delete(env):
    r = env.client.post("/v1/demo/runs", headers=ADMIN, json={"run_id": "r2"})
    assert r.status_code == 201 and {c["loan_id"] for c in r.json()["created"]} == {
        "loan-demo-001-r2", "loan-demo-002-r2", "loan-demo-003-r2", "loan-demo-004-r2"}
    assert env.client.post("/v1/demo/runs", headers=CLOSER, json={"run_id": "r3"}).status_code == 403
    assert env.client.post("/v1/demo/runs", headers=ADMIN, json={"run_id": "r2"}).status_code == 409
    assert len(env.client.get("/v1/loans", headers=CLOSER).json()["items"]) == 8


def test_demo_reset_absent_outside_demo_mode(env):
    from dataclasses import replace
    from fastapi.testclient import TestClient
    from mortgage.api.app import create_app
    c = TestClient(create_app(replace(env.settings, demo_mode=False), env.db))
    assert c.post("/v1/demo/runs", headers=ADMIN, json={"run_id": "r9"}).status_code == 404


def test_health_and_readiness(env):
    assert env.client.get("/healthz").json() == {"status": "alive"}
    assert env.client.get("/health").json() == {"status": "alive"}
    r = env.client.get("/readyz")
    assert r.status_code == 200 and r.json()["rule_packs"] == ["demo-fixed-v1"]


def test_metrics_endpoint(env):
    env.client.post("/v1/loans/loan-demo-001/evaluations", headers=TITLE, json={"expected_version": 1})
    m = env.client.get("/v1/ops/metrics", headers=AUDITOR).json()
    assert "counters" in m and "latency" in m
