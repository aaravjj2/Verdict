"""M6 consolidated regressions: fenced invocation bookkeeping, shared rate limits,
atomic session admission/quotas, concurrent session sweeps, migration locking, and edge/MCP hardening.
"""

from __future__ import annotations

import base64
import dataclasses
import json
import threading
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient

from mortgage import gateway
from mortgage.api import mcp_server
from mortgage.api.app import create_app
from mortgage.automation.lease import LeaseLost, acquire
from mortgage.config import ConfigError, validate
from mortgage.db import MIGRATIONS, Database, Settings, all_rows, clock, one
from mortgage.errors import Unauthenticated
from mortgage.services import agents, quotas, sessions
from mortgage.services.loans import Ctx
from mortgage.worker.main import Worker
from tests.conftest import AUDITOR, CLOSER
from tests.integration.test_agent_security import human_ctx
from tests.integration.test_agents_workspace import CONSENT, start_run
from tests.integration.test_offline_automation import offline_run


def _agent_ctx(env, run: dict, lease=None) -> Ctx:
    with env.db.read() as conn:
        p = sessions.run_principal(conn, "tenant-demo", run["run_id"])
    return Ctx(env.db, env.settings, p, "corr-m6", fence=lease)


def _task_args(env, loan_id: str = "loan-demo-002") -> dict:
    hz = next(f for f in env.evaluate(loan_id)["findings"] if f["rule_id"] == "HAZARD_INSURANCE")
    return {
        "loan_id": loan_id,
        "kind": "INSURANCE_BINDER",
        "assignee_principal_id": "insurer-ivy",
        "finding_id": hz["finding_id"],
        "instructions": "provide bound hazard binder",
    }


def _pin_to_minute_start() -> timedelta:
    now = clock.now()
    clock.offset += now.replace(second=1, microsecond=0) + timedelta(minutes=1) - now
    return clock.offset


# ------------------------------------------------------------------ P1-1: fenced write + bookkeeping


def test_takeover_between_handler_return_and_bookkeeping_blocks_invocation_audit_and_finish(env, monkeypatch):
    args = _task_args(env, "loan-demo-002")
    run = offline_run(env, "loan-demo-002")
    holder = acquire(env.db, "tenant-demo", run["run_id"], "loan-demo-002", owner="worker:stale")
    assert holder is not None

    cap = gateway.CAPABILITIES["create_counterparty_task"]
    captured: dict[str, object] = {}

    def commit_then_lose_lease(ctx, parsed_args):
        res = cap.handler(ctx, parsed_args)
        captured["task_id"] = res["task_id"]
        # Handler's own transaction committed while holder's lease was valid; now lease expires and successor takes over.
        clock.offset += timedelta(seconds=31)
        successor = acquire(env.db, "tenant-demo", run["run_id"], "loan-demo-002", owner="worker:successor")
        assert successor is not None and successor.fence == holder.fence + 1
        captured["successor"] = successor
        return res

    monkeypatch.setitem(gateway.CAPABILITIES, "create_counterparty_task", dataclasses.replace(cap, handler=commit_then_lose_lease))
    with env.db.read() as conn:
        inv_before = one(conn, "SELECT COUNT(*) AS n FROM agent_invocation WHERE tenant_id = :t AND run_id = :r",
                         t="tenant-demo", r=run["run_id"])["n"]
        aud_before = one(conn, "SELECT COUNT(*) AS n FROM audit_event WHERE tenant_id = :t AND loan_id = 'loan-demo-002' AND event_type = 'agent.tool.invoked'",
                         t="tenant-demo")["n"]

    with pytest.raises(LeaseLost):
        agents.invoke(_agent_ctx(env, run, holder), run["run_id"],
                      {"tool": "create_counterparty_task", "agent": "offline-automation", "arguments": args}, "idem-takeover")

    with env.db.read() as conn:
        inv_after = one(conn, "SELECT COUNT(*) AS n FROM agent_invocation WHERE tenant_id = :t AND run_id = :r",
                        t="tenant-demo", r=run["run_id"])["n"]
        aud_after = one(conn, "SELECT COUNT(*) AS n FROM audit_event WHERE tenant_id = :t AND loan_id = 'loan-demo-002' AND event_type = 'agent.tool.invoked'",
                        t="tenant-demo")["n"]
        run_row = one(conn, "SELECT state FROM agent_run WHERE tenant_id = :t AND run_id = :r", t="tenant-demo", r=run["run_id"])
        st_row = one(conn, "SELECT lease_owner, fence FROM automation_state WHERE tenant_id = :t AND run_id = :r",
                     t="tenant-demo", r=run["run_id"])
    assert inv_after == inv_before
    assert aud_after == aud_before
    assert run_row["state"] == "RUNNING"  # stale holder could not transition to WAITING_FOR_EVIDENCE or finish run
    assert st_row["lease_owner"] == "worker:successor" and st_row["fence"] == holder.fence + 1
    assert holder.release({"status": "COMPLETED", "message": "stale"}, event_cursor=1, resumed=False) is False


def test_expiry_before_takeover_blocks_bookkeeping_transition_and_release(env, monkeypatch):
    run = offline_run(env, "loan-demo-001")
    holder = acquire(env.db, "tenant-demo", run["run_id"], "loan-demo-001", owner="worker:expiring")
    assert holder is not None
    cap = gateway.CAPABILITIES["get_loan_summary"]

    def expire_after_read(ctx, parsed_args):
        res = cap.handler(ctx, parsed_args)
        clock.offset += timedelta(seconds=31)
        return res

    monkeypatch.setitem(gateway.CAPABILITIES, "get_loan_summary", dataclasses.replace(cap, handler=expire_after_read))
    with pytest.raises(LeaseLost):
        agents.invoke(_agent_ctx(env, run, holder), run["run_id"],
                      {"tool": "get_loan_summary", "agent": "offline-automation", "arguments": {"loan_id": "loan-demo-001"}}, None)
    with pytest.raises(LeaseLost):
        agents.transition(_agent_ctx(env, run, holder), run["run_id"], {"state": "COMPLETED", "reason": "stale finish"})
    assert holder.release({"status": "COMPLETED", "message": "stale"}, event_cursor=1, resumed=False) is False
    with env.db.read() as conn:
        inv_count = one(conn, "SELECT COUNT(*) AS n FROM agent_invocation WHERE tenant_id = :t AND run_id = :r",
                        t="tenant-demo", r=run["run_id"])["n"]
        run_row = one(conn, "SELECT state FROM agent_run WHERE tenant_id = :t AND run_id = :r", t="tenant-demo", r=run["run_id"])
    assert inv_count == 0 and run_row["state"] != "COMPLETED"


def test_fenced_idempotency_replay_and_committed_write_before_cancel(env, monkeypatch):
    args = _task_args(env, "loan-demo-002")
    run = offline_run(env, "loan-demo-002")
    holder = acquire(env.db, "tenant-demo", run["run_id"], "loan-demo-002", owner="worker:valid")
    assert holder is not None
    ctx = _agent_ctx(env, run, holder)

    first = agents.invoke(ctx, run["run_id"], {"tool": "create_counterparty_task", "agent": "offline-automation", "arguments": args}, "k-idem-1")
    assert first["status"] == "SUCCEEDED" and not first.get("replayed")
    replay = agents.invoke(ctx, run["run_id"], {"tool": "create_counterparty_task", "agent": "offline-automation", "arguments": args}, "k-idem-1")
    assert replay["replayed"] is True and replay["invocation_id"] == first["invocation_id"]
    assert len(env.client.get("/v1/loans/loan-demo-002/tasks", headers=CLOSER).json()["items"]) == 1

    # Once expired, even an idempotent replay from the stale holder is fenced off.
    clock.offset += timedelta(seconds=31)
    with pytest.raises(LeaseLost):
        agents.invoke(ctx, run["run_id"], {"tool": "create_counterparty_task", "agent": "offline-automation", "arguments": args}, "k-idem-1")

    # Separate run: write commits under a valid fence, then human cancels before tx2; receipt accurately records committed write.
    run2 = offline_run(env, "loan-demo-002")
    holder2 = acquire(env.db, "tenant-demo", run2["run_id"], "loan-demo-002", owner="worker:cancel-race")
    assert holder2 is not None
    cap = gateway.CAPABILITIES["create_counterparty_task"]

    def commit_then_human_cancels(c, parsed_args):
        res = cap.handler(c, parsed_args)
        agents.cancel(human_ctx(env), run2["run_id"], "human cancelled after task commit")
        return res

    monkeypatch.setitem(gateway.CAPABILITIES, "create_counterparty_task", dataclasses.replace(cap, handler=commit_then_human_cancels))
    receipt = agents.invoke(_agent_ctx(env, run2, holder2), run2["run_id"],
                            {"tool": "create_counterparty_task", "agent": "offline-automation", "arguments": args}, "k-cancel-after")
    assert receipt["status"] == "SUCCEEDED" and receipt["run_state"] == "CANCELLED"
    detail = env.client.get(f"/v1/agent-runs/{run2['run_id']}", headers=CLOSER).json()
    assert detail["outcome"]["committed_writes_not_undone"] == ["create_counterparty_task"]
    assert detail["outcome"]["tasks_created"] == [receipt["result"]["task_id"]]


# ------------------------------------------------------------------ P1-2: shared DB credential rate limit


def test_concurrent_app_instances_share_rate_limit_isolate_principals_and_digest_keys(env):
    start = _pin_to_minute_start()
    settings = dataclasses.replace(env.settings, rate_limit_per_minute=3)
    dbs = [Database(settings.database_url) for _ in range(4)]
    clients = [TestClient(create_app(settings, dbs[i])) for i in range(4)]
    barrier = threading.Barrier(4)
    responses = []
    lock = threading.Lock()

    def hit(idx: int):
        barrier.wait()
        for _ in range(2):
            r = clients[idx].get("/v1/loans", headers=AUDITOR)
            with lock:
                responses.append((r.status_code, r.json()))

    try:
        threads = [threading.Thread(target=hit, args=(i,)) for i in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(20)

        codes = sorted(code for code, _ in responses)
        assert codes == [200, 200, 200, 429, 429, 429, 429, 429]
        for code, body in responses:
            if code == 429:
                assert body["code"] == "RATE_LIMITED"
                assert body["details"] == {"limit": 3, "window_seconds": 60}
                assert body["correlation_id"]

        # Refused attempts rolled back; other principals and session tenants remain unaffected; no raw IDs/tokens in rate_window.
        assert clients[0].get("/v1/loans", headers=CLOSER).status_code == 200
        ses = clients[1].post("/v1/demo/sessions")
        assert ses.status_code == 201
        ses_closer = next(i["token"] for i in ses.json()["identities"] if i.get("base_id") == "closer-ana")
        assert clients[1].get("/v1/loans", headers={"Authorization": f"Bearer {ses_closer}"}).status_code == 200

        with env.db.read() as conn:
            rows = all_rows(conn, "SELECT bucket, hits FROM rate_window WHERE bucket LIKE 'principal:%'")
        assert any(r["hits"] == 3 for r in rows) and all(r["hits"] <= 3 for r in rows)
        for r in rows:
            assert "auditor-dee" not in r["bucket"] and "closer-ana" not in r["bucket"] and ses_closer[:12] not in r["bucket"]

        # Rollover after minute boundary restores quota; >2h rollover opportunistically prunes stale principal buckets.
        clock.offset = start + timedelta(seconds=61)
        assert clients[0].get("/v1/loans", headers=AUDITOR).status_code == 200
        clock.offset = start + timedelta(hours=3)
        assert clients[1].get("/v1/loans", headers=AUDITOR).status_code == 200
        with env.db.read() as conn:
            cutoff = clock.iso(clock.now() - timedelta(hours=2))
            stale = one(conn, "SELECT COUNT(*) AS n FROM rate_window WHERE bucket LIKE 'principal:%' AND window_start < :c", c=cutoff)["n"]
        assert stale == 0
    finally:
        for d in dbs:
            d.engine.dispose()


# ------------------------------------------------------------------ P1-3: atomic session admission, quotas, and sweeper locks


def test_concurrent_session_creation_is_atomic_at_capacity_and_across_hour_boundary(env):
    # Pin 20 seconds before the next hour boundary, then cross into the new hour while sessions stay active.
    now = clock.now()
    clock.offset += now.replace(minute=59, second=40, microsecond=0) + timedelta(hours=1) - now
    settings = dataclasses.replace(env.settings, max_active_sessions=2, session_creation_per_minute=50, sessions_per_hour=50)

    dbs = [Database(settings.database_url) for _ in range(4)]
    clients = [TestClient(create_app(settings, dbs[i])) for i in range(4)]
    barrier = threading.Barrier(4)
    results: list[tuple[int, dict]] = []
    lock = threading.Lock()

    def create_one(idx: int):
        barrier.wait()
        r = clients[idx].post("/v1/demo/sessions")
        with lock:
            results.append((r.status_code, r.json()))

    try:
        threads = [threading.Thread(target=create_one, args=(i,)) for i in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(20)

        assert sorted(code for code, _ in results) == [201, 201, 429, 429]
        for code, body in results:
            if code == 429:
                assert body["code"] == "SESSION_CAPACITY" and body["details"]["limit"] == 2

        with env.db.read() as conn:
            total = one(conn, "SELECT COUNT(*) AS n FROM demo_session")["n"]
            hourly = one(conn, "SELECT hits FROM rate_window WHERE bucket = 'session:all'")["hits"]
        assert total == 2
        assert hourly == 2  # refused attempts rolled back in the same transaction

        # Cross the hour boundary (new `session:all` window row): active-session cap still blocks overflow.
        clock.offset += timedelta(seconds=30)
        over = clients[0].post("/v1/demo/sessions")
        assert over.status_code == 429 and over.json()["code"] == "SESSION_CAPACITY"
        with env.db.read() as conn:
            assert one(conn, "SELECT COUNT(*) AS n FROM demo_session")["n"] == 2
    finally:
        for d in dbs:
            d.engine.dispose()


def test_concurrent_resource_quotas_enforce_caps_and_preserve_duplicate_replay(env):
    settings = dataclasses.replace(env.settings, max_runs_per_tenant=2, max_tasks_per_tenant=2, max_artifacts_per_tenant=1)
    dbs = [Database(settings.database_url) for _ in range(4)]
    clients = [TestClient(create_app(settings, dbs[i])) for i in range(4)]
    try:
        ses = clients[0].post("/v1/demo/sessions").json()
        tenant_id = ses["tenant_id"]
        closer_tok = next(i["token"] for i in ses["identities"] if i.get("base_id") == "closer-ana")
        insurer_id = next(i["principal_id"] for i in ses["identities"] if i.get("base_id") == "insurer-ivy")
        headers = {"Authorization": f"Bearer {closer_tok}"}

        def race_posts(make_req):
            barrier = threading.Barrier(4)
            codes: list[int] = []
            bodies: list[dict] = []
            lock = threading.Lock()

            def worker(idx: int):
                path, payload = make_req(idx)
                barrier.wait()
                r = clients[idx].post(path, headers=headers, json=payload)
                with lock:
                    codes.append(r.status_code)
                    bodies.append(r.json())

            ts = [threading.Thread(target=worker, args=(i,)) for i in range(4)]
            for t in ts:
                t.start()
            for t in ts:
                t.join(20)
            return sorted(codes), bodies

        run_codes, _ = race_posts(lambda i: ("/v1/agent-runs", {
            "agent_kind": "closing_coordinator", "loan_id": "loan-demo-001", "objective": f"r-{i}",
            "network_name": "closing_coordinator", "consent": CONSENT,
        }))
        assert run_codes == [201, 201, 429, 429]

        task_codes, _ = race_posts(lambda i: ("/v1/loans/loan-demo-002/tasks", {
            "kind": "INSURANCE_BINDER", "assignee_principal_id": insurer_id, "instructions": f"req-{i}",
        }))
        assert task_codes == [201, 201, 429, 429]

        art_codes, art_bodies = race_posts(lambda i: ("/v1/loans/loan-demo-003/artifacts", {
            "kind": "title_notice", "mime": "application/json", "filename": f"n-{i}.json",
            "content_base64": base64.b64encode(json.dumps({
                "artifact_kind": "title_notice", "loan_external_ref": "SYN-C-0003", "seq": i, "fee_updates": [],
            }).encode()).decode(),
        }))
        assert art_codes == [202, 429, 429, 429]
        winner_idx = next(i for i in range(4) if any(b.get("duplicate") is False for b in art_bodies))
        assert winner_idx >= 0
        with env.db.read() as conn:
            stored_sha = one(conn, "SELECT sha256 FROM artifact WHERE tenant_id = :t", t=tenant_id)["sha256"]
        # Re-uploading the exact winning payload is idempotent even when quota is full.
        for i in range(4):
            payload_bytes = json.dumps({
                "artifact_kind": "title_notice", "loan_external_ref": "SYN-C-0003", "seq": i, "fee_updates": [],
            }).encode()
            dup = clients[0].post("/v1/loans/loan-demo-003/artifacts", headers=headers, json={
                "kind": "title_notice", "mime": "application/json", "filename": "dup.json",
                "content_base64": base64.b64encode(payload_bytes).decode(),
            })
            if dup.status_code == 202:
                assert dup.json()["duplicate"] is True and dup.json()["sha256"] == stored_sha
                break
        else:  # pragma: no cover
            pytest.fail("winning artifact duplicate replay did not return 202")
    finally:
        for d in dbs:
            d.engine.dispose()


def test_simultaneous_session_sweepers_and_retired_session_guards(env):
    s_retire = env.client.post("/v1/demo/sessions").json()
    s_live = env.client.post("/v1/demo/sessions").json()
    live_closer = {"Authorization": f"Bearer {next(i['token'] for i in s_live['identities'] if i.get('base_id') == 'closer-ana')}"}

    clock.offset = sessions.SESSION_TTL - timedelta(minutes=10)
    run = env.client.post("/v1/agent-runs", headers=live_closer, json={
        "agent_kind": "closing_coordinator", "loan_id": "loan-demo-001", "objective": "outlive session",
        "network_name": "closing_coordinator", "consent": CONSENT, "max_duration_seconds": 3600,
    }).json()
    clock.offset = sessions.SESSION_TTL + timedelta(minutes=5)

    dbs = [Database(env.settings.database_url) for _ in range(3)]
    workers = [Worker(dbs[i], env.settings, worker_id=f"sweeper-{i}") for i in range(3)]
    barrier = threading.Barrier(3)
    sweep_results: list[dict[str, int]] = []
    lock = threading.Lock()

    def do_sweep(idx: int):
        barrier.wait()
        res = workers[idx].sweep_sessions()
        with lock:
            sweep_results.append(res)

    try:
        ts = [threading.Thread(target=do_sweep, args=(i,)) for i in range(3)]
        for t in ts:
            t.start()
        for t in ts:
            t.join(20)

        assert sum(r["ended"] for r in sweep_results) == 1
        assert sum(r["kept_live"] for r in sweep_results) >= 1
        # Live run credential on the unexpired-run session remains usable.
        assert env.client.get(f"/v1/agent-runs/{run['run_id']}", headers={"Authorization": f"Bearer {run['run_token']}"}).status_code == 200
        # Retired session refuses new leases and quota-guarded writes.
        assert acquire(env.db, s_retire["tenant_id"], "run-late", "loan-demo-001", owner="worker:late") is None
        with env.db.tx() as conn:
            with pytest.raises(Unauthenticated):
                quotas.check(conn, env.settings, s_retire["tenant_id"], "task")
    finally:
        for d in dbs:
            d.engine.dispose()


# ------------------------------------------------------------------ P1-4 & P2: migration locking, origin/redirect & MCP fail-closed


def test_concurrent_database_migrations_are_serialized_and_idempotent(tmp_path):
    url = f"sqlite:///{tmp_path / 'concurrent_migrate.db'}"
    dbs = [Database(url) for _ in range(4)]
    barrier = threading.Barrier(4)
    applied_lists: list[list[str]] = []
    errors: list[BaseException] = []
    lock = threading.Lock()

    def run_migrate(idx: int):
        barrier.wait()
        try:
            res = dbs[idx].migrate()
            with lock:
                applied_lists.append(res)
        except BaseException as exc:  # pragma: no cover
            with lock:
                errors.append(exc)

    try:
        ts = [threading.Thread(target=run_migrate, args=(i,)) for i in range(4)]
        for t in ts:
            t.start()
        for t in ts:
            t.join(20)

        assert errors == []
        non_empty = [a for a in applied_lists if a]
        versions = {f.name.split("_", 1)[0] for f in MIGRATIONS.glob("*.sql")}
        assert len(non_empty) == 1 and len(non_empty[0]) == len(versions)
        assert dbs[0].migrate() == []
    finally:
        for d in dbs:
            d.engine.dispose()


def test_origin_normalization_and_frontend_home_open_redirect_protection(env):
    s = dataclasses.replace(
        env.settings,
        serve_frontend=True,
        title_origin="HTTP://LOCALHOST:8083/",
        insurance_origin="http://LOCALHOST:8082/",
        cors_origins=("HTTP://127.0.0.1:8080/",),
    )
    assert s.title_origin == "http://localhost:8083"
    assert s.insurance_origin == "http://localhost:8082"
    assert s.allowed_cors_origins == ("http://localhost:8082", "http://localhost:8083", "http://127.0.0.1:8080")

    c = TestClient(create_app(s, env.db), follow_redirects=False)
    pre = c.options("/v1/me", headers={"Origin": "http://localhost:8082", "Access-Control-Request-Method": "GET"})
    assert pre.status_code == 200 and pre.headers["access-control-allow-origin"] == "http://localhost:8082"
    csp = c.get("/workspace/").headers["content-security-policy"]
    assert "http://localhost:8082" in csp and "http://localhost:8082/" not in csp
    home = c.get("/")
    assert home.status_code == 307 and home.headers["location"] == "/dossier/"
    assert "The Closing Engine" in c.get("/dossier/").text

    for unsafe_home in ("//evil.example/path", "https://evil.example/path", "/\\evil.example", "javascript:alert(1)", "v3-performance/", "/ok\r\nx:1"):
        bad = dataclasses.replace(env.settings, frontend_home=unsafe_home)
        with pytest.raises(ConfigError):
            validate(bad)
        with pytest.raises(ConfigError):
            create_app(bad, env.db)


def test_mcp_host_matching_and_auth_fail_closed(env):
    patterns = ["127.0.0.1", "127.0.0.1:*", "localhost", "localhost:*", "[::1]", "[::1]:*", "testserver", "testserver:*"]
    for good in ("127.0.0.1", "127.0.0.1:8010", "LOCALHOST:8010", "[::1]", "[::1]:8010", "TESTSERVER"):
        assert mcp_server.host_allowed(good, patterns) is True, good
    for bad in ("", "evil.example", "127.0.0.1:", "127.0.0.1:0", "127.0.0.1:70000", "127.0.0.1:abc", "::1", "127.0.0.1.evil.example:8010"):
        assert mcp_server.host_allowed(bad, patterns) is False, bad

    _pin_to_minute_start()
    limited = dataclasses.replace(env.settings, rate_limit_per_minute=1)
    run = start_run(env, caps=["get_loan_summary"])
    with TestClient(create_app(limited, env.db)) as c:
        # Case-varied trusted host still enforces MCP auth preflight (never falls through unauthenticated).
        unauth = c.post("/mcp", headers={"Host": "LOCALHOST:8010", "Accept": "application/json, text/event-stream"},
                        json={"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}})
        assert unauth.status_code == 401 and unauth.headers["www-authenticate"].startswith("Bearer")

        # Malformed port on a trusted host fails closed with 421 UNTRUSTED_HOST.
        malformed_port = c.post("/mcp", headers={"Host": "127.0.0.1:abc", "Authorization": f"Bearer {run['run_token']}"},
                                json={"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}})
        assert malformed_port.status_code == 421 and malformed_port.json()["code"] == "UNTRUSTED_HOST"

        # Valid run token passes once and is rate-limited on the second call within the minute window.
        first = c.post("/mcp", headers={"Host": "127.0.0.1:8010", "Authorization": f"Bearer {run['run_token']}",
                                        "Accept": "application/json, text/event-stream", "Content-Type": "application/json"},
                       json={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
                           "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"},
                       }})
        assert first.status_code != 401 and first.status_code != 429
        second = c.post("/mcp", headers={"Host": "127.0.0.1:8010", "Authorization": f"Bearer {run['run_token']}",
                                         "Accept": "application/json, text/event-stream", "Content-Type": "application/json"},
                        json={"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
        assert second.status_code == 429 and second.json()["code"] == "RATE_LIMITED"
