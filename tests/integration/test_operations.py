"""Deployment configuration and operational reliability.

Exact-origin validation, trusted hosts and the browser security policy; database-backed public
admission limits and per-session quotas; session retention that never touches a session still
in use; worker heartbeats, health probes and graceful shutdown; the per-deployment file overlay.
"""

from __future__ import annotations

import base64
import dataclasses
import hashlib
import json
import re
import signal
import threading
from datetime import timedelta

import pytest
from fastapi import Request
from fastapi.testclient import TestClient

from mortgage.api.app import create_app
from mortgage.automation.lease import acquire
from mortgage.config import CSP_MODES, ConfigError, validate
from mortgage.db import ROOT, Database, Settings, all_rows, clock, one
from mortgage.errors import RateLimited
from mortgage.services import events, quotas, sessions
from mortgage.worker import main as worker_main
from mortgage.worker.main import Worker, install_signal_handlers, worker_health
from tests.conftest import CLOSER
from tests.integration.test_agents_workspace import CONSENT

INSURER_O, TITLE_O = "http://localhost:8082", "http://[::1]:8083"
PROD = {"app_env": "production", "public_origin": "https://lender.example.com", "title_origin": "https://title.example.net",
            "insurance_origin": "https://insurer.example.org", "trusted_hosts": ("lender.example.com",), "static_demo_tokens": False,
            "view_url_secret": b"x" * 64, "hsts": True}


def settings_for(env, **changes) -> Settings:
    return dataclasses.replace(env.settings, **changes)


def client_for(env, **changes) -> TestClient:
    return TestClient(create_app(settings_for(env, **changes), env.db))


def session_closer(client: TestClient) -> dict[str, str]:
    r = client.post("/v1/demo/sessions")
    assert r.status_code == 201, r.text
    token = next(i["token"] for i in r.json()["identities"] if i.get("base_id") == "closer-ana")
    return {"Authorization": f"Bearer {token}"}


# ------------------------------------------------------------------ configuration


def test_production_compose_enables_the_frontend():
    compose = (ROOT / "deploy" / "compose.prod.yml").read_text(encoding="utf-8")
    assert re.search(r'^    SERVE_FRONTEND: "true"$', compose, re.MULTILINE)


def test_portability_lists_supported_csp_modes():
    portability = (ROOT / "PORTABILITY.md").read_text(encoding="utf-8")
    row = next(line for line in portability.splitlines() if line.startswith("| `CSP_MODE`"))
    assert tuple(row.split("|")[2].split("`")[1::2]) == CSP_MODES


def test_production_configuration_is_accepted_only_when_complete(tmp_path):
    base = Settings(database_url="postgresql+psycopg://u:p@db.internal/mortgage", artifact_dir=tmp_path, demo_mode=True,
                    view_url_secret=b"x" * 64)
    assert validate(dataclasses.replace(base, **PROD)) == []
    broken = {
        "PUBLIC_ORIGIN": {"public_origin": "http://lender.example.com"},
        "plain HTTP on a non-loopback": {"title_origin": "http://title.example.net"},
        "path": {"insurance_origin": "https://insurer.example.org/site"},
        "wildcards": {"public_origin": "https://*.example.com"},
        "credentials": {"title_origin": "https://user:pw@title.example.net"},
        "subdomain of each other": {"title_origin": "https://title.lender.example.com"},
        "STATIC_DEMO_TOKENS": {"static_demo_tokens": True},
        "TRUSTED_HOSTS is required": {"trusted_hosts": ()},
        "must include the host of PUBLIC_ORIGIN": {"trusted_hosts": ("other.example.com",)},
        "bare host name": {"trusted_hosts": ("lender.example.com", "https://x")},
        "CSP_MODE=off": {"csp_mode": "off"},
        "INSURANCE_ORIGIN is required": {"insurance_origin": None},
        "MODEL_ROUTER_ORIGINS": {"model_router_origins": ("http://router.example.com",)},
        "IPv6 literal": {"title_origin": "https://[2001:db8::1]"},
    }
    for needle, change in broken.items():
        with pytest.raises(ConfigError) as exc:
            validate(dataclasses.replace(base, **{**PROD, **change}))
        assert any(needle in e for e in exc.value.errors), (needle, exc.value.errors)
    with pytest.raises(ConfigError) as exc:
        validate(dataclasses.replace(base, **PROD), secret_from_env=False)
    assert any("VIEW_URL_SECRET" in e for e in exc.value.errors)
    assert any("SQLite" in w for w in validate(dataclasses.replace(base, **PROD, database_url="sqlite:///x.db")))


def test_environment_parsing_validates_at_startup(monkeypatch, tmp_path):
    for k in ("APP_ENV", "PUBLIC_ORIGIN", "TITLE_ORIGIN", "INSURANCE_ORIGIN", "TRUSTED_HOSTS", "VIEW_URL_SECRET", "STATIC_DEMO_TOKENS",
              "CORS_ORIGINS", "MODEL_ROUTER_ORIGINS", "PARTNER_ORIGINS", "HSTS", "CSP_MODE",
              "DEMO_MODE", "SHOWCASE_MODE", "SYNTHETIC_DEMO_MANIFEST"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{tmp_path / 'x.db'}")
    local = Settings.from_env()
    assert local.app_env == "local" and local.static_demo_tokens and not local.hsts and "https://openrouter.ai" in local.model_router_origins
    monkeypatch.setenv("APP_ENV", "production")
    with pytest.raises(ConfigError):
        Settings.from_env()
    monkeypatch.setenv("PUBLIC_ORIGIN", "https://lender.example.com")
    monkeypatch.setenv("TITLE_ORIGIN", "https://title.example.net")
    monkeypatch.setenv("INSURANCE_ORIGIN", "https://insurer.example.org")
    monkeypatch.setenv("TRUSTED_HOSTS", "lender.example.com")
    monkeypatch.setenv("VIEW_URL_SECRET", "s" * 64)
    prod = Settings.from_env()
    assert prod.hsts and not prod.static_demo_tokens
    assert prod.allowed_cors_origins == ("https://insurer.example.org", "https://title.example.net")
    monkeypatch.setenv("CORS_ORIGINS", "https://insurer.example.org/,*")
    with pytest.raises(ConfigError):
        Settings.from_env()


# ------------------------------------------------------------------ edge: hosts, headers, CORS


def test_untrusted_hosts_are_refused_before_any_route(env):
    c = client_for(env, insurance_origin=INSURER_O, title_origin=TITLE_O)
    for host in ("127.0.0.1:8010", "localhost", "[::1]:8010", "testserver"):
        assert c.get("/healthz", headers={"Host": host}).status_code == 200, host
    for host in ("evil.example", "127.0.0.1.evil.example:8010", "[::2]:8010", ""):
        r = c.get("/v1/me", headers={**CLOSER, "Host": host})
        assert r.status_code == 421 and r.json()["code"] == "UNTRUSTED_HOST", host
    prod = client_for(env, **PROD)
    assert prod.get("/healthz", headers={"Host": "lender.example.com"}).status_code == 200
    assert prod.get("/healthz", headers={"Host": "127.0.0.1:8010"}).status_code == 421
    # The MCP transport sits behind the same check.
    assert prod.post("/mcp", headers={"Host": "evil.example"}, json={}).status_code == 421


def test_host_must_be_one_complete_authority(env):
    client = TestClient(env.client.app, raise_server_exceptions=False)
    bad = ["localhost:abc", "localhost:65536", "[::1]extra", "[::1", "[::1]:", "localhost:80@other.example"]
    responses = [client.get("/healthz", headers={"Host": value}) for value in bad]
    responses.append(client.get("/healthz", headers=[("Host", "localhost"), ("Host", "other.example")]))
    assert [r.status_code for r in responses] == [421] * (len(bad) + 1)


def test_public_reads_receive_no_session_cookies(env):
    app = create_app(settings_for(env, demo_mode=False, showcase_mode=True), env.db)

    @app.get("/v1/public/test-cookies")
    def incoming(request: Request):
        return list(request.cookies)

    client = TestClient(app)
    cookies = "verdict_workspace=web_" + "a" * 43 + "; verdict_visit=visit_" + "b" * 43
    assert client.get("/v1/public/test-cookies", headers={"Cookie": cookies}).json() == []


def test_api_ids_are_not_agent_files(env):
    for path in ("/v1/loans/agent-manifest.json", "/v1/tasks/file.network.json"):
        assert "access-control-allow-origin" not in env.client.get(path, headers={"Origin": "https://other.example"}).headers


def test_the_request_log_names_the_route_and_never_the_address(env, monkeypatch):
    from mortgage.api import app as app_module

    lines: list[str] = []
    monkeypatch.setattr(app_module.log, "info", lambda msg, extra=None: lines.append((extra or {}).get("path")))
    client = client_for(env)
    client.get("/healthz")
    client.get("/v1/public/cases/SYN-DEMO-0001/get_case_status")
    client.get("/v1/no-such-thing/SECRET")
    assert lines[-3:] == ["/healthz", "/v1/public/cases/{case_ref}/{capability}", "(unmatched)"]


def test_pages_carry_a_strict_policy_and_only_the_bridge_may_be_framed(env):
    c = client_for(env, serve_frontend=True, insurance_origin=INSURER_O, title_origin=TITLE_O, hsts=True,
                   model_router_origins=("https://openrouter.ai",), partner_origins=("http://127.0.0.1:8080",))
    page = c.get("/workspace/")
    assert page.status_code == 200 and page.headers["content-type"].startswith("text/html")
    csp = page.headers["content-security-policy"]
    directives = dict(d.split(" ", 1) for d in csp.split("; "))
    assert directives["default-src"] == "'self'" and directives["object-src"] == "'none'" and directives["base-uri"] == "'none'"
    assert directives["frame-ancestors"] == "'none'"
    assert "'unsafe-inline'" not in directives["script-src"] and "'unsafe-eval'" not in directives["script-src"]
    # CSP cannot name an IPv6 literal; the local [::1]:8083 site is allowed as http on port 8083 only.
    assert directives["connect-src"].split() == ["'self'", INSURER_O, "http://*:8083", "http://127.0.0.1:8080", "https://openrouter.ai"]
    assert directives["frame-src"].split() == ["'self'", INSURER_O, "http://*:8083", "http://127.0.0.1:8080"]
    assert page.headers["strict-transport-security"] == "max-age=31536000"
    assert page.headers["referrer-policy"] == "no-referrer" and "payment=()" in page.headers["permissions-policy"]
    bridge = c.get("/workspace/bridge/action-bridge.html").headers["content-security-policy"]
    assert f"frame-ancestors 'self' {INSURER_O} http://*:8083" in bridge
    # Any site may ask the public agent's reads, but only through that one page.
    assert c.get("/agent/bridge/action-bridge.html").headers["content-security-policy"].endswith("frame-ancestors *")
    for path in ("/agent/", "/agent/bridge/..%2f..%2fsignin.html", "/workspace/bridge/..%2f..%2fsignin.html",
                 "/docs/..%2fsignin.html", "/redoc/..%2fcheck/index.html"):
        framed = c.get(path)
        assert framed.status_code == 200 and framed.headers["content-security-policy"].endswith("frame-ancestors 'none'"), path
    # An inline script is allowed by its hash, not by 'unsafe-inline' (the film page is legacy and not shipped).
    html = (ROOT / "frontend" / "signin.html").read_text(encoding="utf-8")
    body = re.search(r"<script>(.*?)</script>", html, re.DOTALL).group(1)
    digest = base64.b64encode(hashlib.sha256(body.encode()).digest()).decode()
    assert f"'sha256-{digest}'" in c.get("/signin.html").headers["content-security-policy"]
    # JSON responses get the transport headers but no page policy; the sandbox worker keeps its own.
    api = c.get("/healthz")
    assert "content-security-policy" not in api.headers and api.headers["referrer-policy"] == "no-referrer"
    assert c.get("/workspace/runtime/sandbox-worker.js").headers["content-security-policy"].startswith("default-src 'none'")
    report_only = client_for(env, serve_frontend=True, csp_mode="report-only").get("/workspace/")
    assert "content-security-policy" not in report_only.headers and "content-security-policy-report-only" in report_only.headers


def test_production_hides_interactive_docs(env):
    assert client_for(env).get("/docs").status_code == 200
    prod = client_for(env, **PROD)
    assert prod.get("/docs", headers={"Host": "lender.example.com"}).status_code == 404
    assert prod.get("/openapi.json", headers={"Host": "lender.example.com"}).status_code == 200


def test_cors_admits_exactly_the_configured_counterparties(env):
    c = client_for(env, insurance_origin=INSURER_O, title_origin=TITLE_O)
    pre = {"Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization"}
    ok = c.options("/v1/me", headers={**pre, "Origin": TITLE_O})
    assert ok.status_code == 200 and ok.headers["access-control-allow-origin"] == TITLE_O
    assert "access-control-allow-credentials" not in ok.headers
    for origin in ("https://evil.example", "http://localhost:8083", "null"):
        r = c.options("/v1/me", headers={**pre, "Origin": origin})
        assert "access-control-allow-origin" not in r.headers, origin


# ------------------------------------------------------------------ public admission and quotas


def pin_to_hour_start() -> timedelta:
    """Move the clock to just after the next hour starts, so no window boundary falls inside a test."""
    now = clock.now()
    clock.offset += now.replace(minute=0, second=1, microsecond=0) + timedelta(hours=1) - now
    return clock.offset


def test_session_creation_is_limited_in_the_database_for_every_process(env):
    start = pin_to_hour_start()
    a = client_for(env, session_creation_per_minute=2)
    b = client_for(env, session_creation_per_minute=2)
    assert a.post("/v1/demo/sessions").status_code == 201
    assert b.post("/v1/demo/sessions").status_code == 201
    refused = a.post("/v1/demo/sessions")
    assert refused.status_code == 429 and refused.json()["code"] == "RATE_LIMITED"
    assert b.post("/v1/demo/sessions").status_code == 429
    # Another client is counted separately; the window rolls over.
    sessions.admit_session(env.db, settings_for(env, session_creation_per_minute=2), "198.51.100.7")
    clock.offset = start + timedelta(seconds=61)
    assert a.post("/v1/demo/sessions").status_code == 201
    with env.db.read() as conn:
        buckets = [r["bucket"] for r in all_rows(conn, "SELECT bucket FROM rate_window")]
    assert not any("198.51.100.7" in b or "testclient" in b for b in buckets)


def test_global_hourly_cap_and_active_session_capacity(env):
    start = pin_to_hour_start()
    s = settings_for(env, session_creation_per_minute=100, sessions_per_hour=3)
    for i in range(3):
        sessions.admit_session(env.db, s, f"203.0.113.{i}")
    with pytest.raises(RateLimited):
        sessions.admit_session(env.db, s, "203.0.113.9")
    cap = client_for(env, max_active_sessions=1, sessions_per_hour=100)
    assert cap.post("/v1/demo/sessions").status_code == 201
    full = cap.post("/v1/demo/sessions")
    assert full.status_code == 429 and full.json()["code"] == "SESSION_CAPACITY"
    clock.offset = start + sessions.SESSION_TTL + timedelta(minutes=1)
    assert cap.post("/v1/demo/sessions").status_code == 201


def test_each_session_has_resource_quotas_and_the_local_tenant_does_not(env):
    c = client_for(env, max_runs_per_tenant=1, max_artifacts_per_tenant=1, max_tasks_per_tenant=0)
    who = session_closer(c)
    body = {"agent_kind": "closing_coordinator", "loan_id": "loan-demo-001", "objective": "t", "network_name": "closing_coordinator",
            "consent": CONSENT}
    assert c.post("/v1/agent-runs", headers=who, json=body).status_code == 201
    over = c.post("/v1/agent-runs", headers=who, json=body)
    assert over.status_code == 429 and over.json()["code"] == "QUOTA_EXCEEDED" and over.json()["details"]["resource"] == "agent_run"
    sample = c.get("/v1/demo/samples/scenario-a-closing-disclosure", headers=who).json()
    upload = {"kind": "closing_disclosure", "mime": "application/json", "filename": "cd.json", "content_base64": sample["content_base64"]}
    assert c.post("/v1/loans/loan-demo-001/artifacts", headers=who, json=upload).status_code == 202
    assert c.post("/v1/loans/loan-demo-001/artifacts", headers=who, json=upload).json()["duplicate"] is True
    other = c.get("/v1/demo/samples/scenario-c-title-notice", headers=who).json()
    r = c.post("/v1/loans/loan-demo-003/artifacts", headers=who, json={**upload, "kind": "title_notice", "content_base64": other["content_base64"]})
    assert r.status_code == 429 and r.json()["code"] == "QUOTA_EXCEEDED"
    with env.db.read() as conn:
        tenant = one(conn, "SELECT tenant_id FROM demo_session ORDER BY created_at DESC LIMIT 1")["tenant_id"]
        with pytest.raises(RateLimited):
            quotas.check(conn, settings_for(env, max_tasks_per_tenant=0), tenant, "task")
        quotas.check(conn, settings_for(env, max_tasks_per_tenant=0), "tenant-demo", "task")
    for _ in range(2):
        assert c.post("/v1/agent-runs", headers=CLOSER, json=body).status_code == 201


def test_a_session_cannot_fill_the_transaction_workspace(env):
    c = client_for(env, max_records_per_tenant=1)
    who, loan = session_closer(c), "/v1/loans/loan-demo-001"

    def full(path, body):
        first, second = (c.post(loan + path, headers=who, json=body) for _ in range(2))
        assert first.status_code == 201, first.text
        assert second.status_code == 429 and second.json()["code"] == "QUOTA_EXCEEDED", second.text
        return first.json()

    full("/offers", {"lender_name": "Acme", "external_ref": "O-1", "note_rate_pct": "6.500", "principal_minor": 40000000,
                     "term_months": 360, "monthly_payment_minor": 252827})
    question = full("/questions", {"explanation": "x", "question_text": "y?"})
    full(f"/questions/{question['question_id']}/explanations", {"explanation_text": "x"})
    sample = c.get("/v1/demo/samples/scenario-a-closing-disclosure", headers=who).json()
    artifact = c.post(loan + "/artifacts", headers=who, json={"kind": "closing_disclosure", "mime": "application/json",
                                                              "filename": "cd.json", "content_base64": sample["content_base64"]}).json()
    full("/documents/history", {"artifact_id": artifact["artifact_id"], "document_kind": "closing_disclosure"})


# ------------------------------------------------------------------ session retention


def test_cleanup_ends_only_expired_sessions_nobody_is_using(env):
    expired_closer = session_closer(env.client)
    in_use = session_closer(env.client)
    clock.offset = sessions.SESSION_TTL - timedelta(minutes=30)
    kept_closer = session_closer(env.client)
    # An agent run authorized just before its session expires outlives the session's own token.
    run = env.client.post("/v1/agent-runs", headers=in_use, json={
        "agent_kind": "closing_coordinator", "loan_id": "loan-demo-001", "objective": "t", "network_name": "closing_coordinator",
        "consent": CONSENT, "max_duration_seconds": 3600}).json()
    with env.db.read() as conn:
        rows = all_rows(conn, "SELECT session_id, tenant_id FROM demo_session ORDER BY created_at")
        audit_before = one(conn, "SELECT COUNT(*) AS n FROM audit_event")["n"]
    first, busy, _young = rows
    # 24h05m: the first and the busy session have expired; the busy one still has a live run credential.
    clock.offset = sessions.SESSION_TTL + timedelta(minutes=5)
    counts = env.worker.sweep_sessions()
    assert counts == {"ended": 1, "kept_live": 1}
    assert env.client.get(f"/v1/agent-runs/{run['run_id']}", headers={"Authorization": f"Bearer {run['run_token']}"}).status_code == 200
    assert env.client.get("/v1/me", headers=kept_closer).status_code == 200
    assert env.client.get("/v1/me", headers=CLOSER).status_code == 200
    with env.db.read() as conn:
        ended = {r["session_id"]: r["ended_at"] for r in all_rows(conn, "SELECT session_id, ended_at FROM demo_session")}
        assert ended[first["session_id"]] and not ended[busy["session_id"]] and not ended[_young["session_id"]]
        assert one(conn, "SELECT COUNT(*) AS n FROM credential WHERE tenant_id = :t", t=first["tenant_id"])["n"] == 0
        assert one(conn, "SELECT COUNT(*) AS n FROM membership WHERE tenant_id = :t AND active = 1", t=first["tenant_id"])["n"] == 0
        assert one(conn, "SELECT COUNT(*) AS n FROM loan WHERE tenant_id = :t", t=first["tenant_id"])["n"] == 4
        assert one(conn, "SELECT COUNT(*) AS n FROM audit_event")["n"] == audit_before
    assert env.client.get("/v1/me", headers=expired_closer).status_code == 401
    # Once its run's deadline passes too, the busy session is retired; a second sweep finds nothing new.
    clock.offset = sessions.SESSION_TTL + timedelta(hours=1)
    assert env.worker.sweep_sessions()["ended"] == 1
    assert env.worker.sweep_sessions() == {"ended": 0, "kept_live": 0}


def test_cleanup_waits_for_a_held_automation_lease(env):
    session_closer(env.client)
    with env.db.read() as conn:
        tenant = one(conn, "SELECT tenant_id FROM demo_session")["tenant_id"]
    clock.offset = sessions.SESSION_TTL + timedelta(hours=2)
    lease = acquire(env.db, tenant, "run_x", "loan-demo-001", "worker:a")
    assert lease is not None
    assert env.worker.sweep_sessions() == {"ended": 0, "kept_live": 1}
    lease.release(None, event_cursor=None, resumed=False)
    assert env.worker.sweep_sessions() == {"ended": 1, "kept_live": 0}


def test_expired_rate_windows_are_swept(env):
    sessions.admit_session(env.db, env.settings, "192.0.2.1")
    clock.offset = timedelta(hours=3)
    assert env.worker.sweep_rate_windows() == 3


# ------------------------------------------------------------------ worker health and shutdown


def test_worker_health_reports_fresh_stale_and_stopped_workers(env):
    c = env.client
    assert c.get("/healthz/worker").status_code == 503 and c.get("/healthz/worker").json()["status"] == "none"
    env.worker.beat("RUNNING", {})
    ok = c.get("/healthz/worker")
    assert ok.status_code == 200 and ok.json()["status"] == "ok" and ok.json()["running_workers"] == 1
    assert "test-worker" not in ok.text and "hostname" not in ok.text
    clock.offset = timedelta(seconds=45)
    assert c.get("/healthz/worker").json()["status"] == "stale"
    env.worker.beat("RUNNING", {})
    assert c.get("/healthz/worker").status_code == 200
    env.worker.beat("STOPPED", {})
    assert c.get("/healthz/worker").status_code == 503
    with env.db.tx() as conn:
        events.enqueue_job(conn, tenant_id="tenant-demo", kind="no_such_kind", payload={}, dedupe_key="h1", correlation_id="c")
    assert worker_health(env.db)["due_jobs"] == 1
    env.worker.run_until_idle()
    assert worker_health(env.db)["dead_jobs"] == 1


def test_graceful_shutdown_finishes_the_job_in_hand_and_claims_no_more(env, monkeypatch):
    stop = threading.Event()
    with env.db.tx() as conn:
        for key in ("g1", "g2"):
            events.enqueue_job(conn, tenant_id="tenant-demo", kind="evaluate_loan", payload={"loan_id": "loan-demo-001", "version": -1},
                               dedupe_key=key, correlation_id="c")
    original = Worker.handle

    def handle_then_signal(self, job):
        stop.set()  # the stop request arrives while this job is running
        return original(self, job)

    monkeypatch.setattr(Worker, "handle", handle_then_signal)
    thread = threading.Thread(target=env.worker.run_forever, kwargs={"poll_seconds": 0.05, "stop": stop})
    thread.start()
    thread.join(10)
    assert not thread.is_alive()
    with env.db.read() as conn:
        states = sorted(r["state"] for r in all_rows(conn, "SELECT state FROM job WHERE dedupe_key IN ('g1', 'g2')"))
        beat = one(conn, "SELECT state FROM worker_heartbeat WHERE worker_id = 'test-worker'")
    assert states == ["QUEUED", "SUCCEEDED"] and beat["state"] == "STOPPED"


def test_termination_signals_request_a_graceful_stop():
    previous = signal.getsignal(signal.SIGINT)
    stop = threading.Event()
    try:
        install_signal_handlers(stop)
        signal.raise_signal(signal.SIGINT)
        assert stop.wait(2)
    finally:
        signal.signal(signal.SIGINT, previous)
        if hasattr(signal, "SIGTERM"):
            signal.signal(signal.SIGTERM, signal.SIG_DFL)
        if hasattr(signal, "SIGBREAK"):
            signal.signal(signal.SIGBREAK, signal.SIG_DFL)


def test_worker_check_command_exits_by_health(env, monkeypatch, capsys):
    monkeypatch.setenv("DATABASE_URL", env.settings.database_url)
    monkeypatch.delenv("APP_ENV", raising=False)
    with pytest.raises(SystemExit) as exc:
        worker_main.main(["--check"])
    assert exc.value.code == 1 and json.loads(capsys.readouterr().out)["status"] == "none"
    env.worker.beat("RUNNING", {})
    with pytest.raises(SystemExit) as exc:
        worker_main.main(["--check"])
    assert exc.value.code == 0


# ------------------------------------------------------------------ deployment overlay


def test_rendered_origins_are_served_in_front_of_the_local_files(env, tmp_path):
    import tools.render_deployment as render

    origins = {"public": "https://lender.example.com", "title": "https://title.example.net", "insurance": "https://insurer.example.org"}
    out = tmp_path / "deploy"
    written = render.render(origins, out)
    render.verify(out)
    assert set(written["lender"]) == set(render.LENDER_FILES)
    assert {"js/config.js", "bridge/write-window.js"} <= set(written["insurance"])
    assert "bridge/bridge-actions.js" not in written["insurance"]
    c = client_for(env, serve_frontend=True, frontend_overlay_dir=out / "lender")
    peers_js = c.get("/workspace/js/peers.js").text
    assert "https://insurer.example.org" in peers_js and "localhost:8082" not in peers_js
    manifest = c.get("/workspace/agent-manifest.json").json()
    assert "https://title.example.net" in json.dumps(manifest) and "[::1]:8083" not in json.dumps(manifest)
    agent = c.get("/agent/agent-manifest.json").json()
    assert agent["allowed_peers"] == ["https://insurer.example.org", "https://title.example.net"]
    assert agent["actions"]["capabilities"] == "/v1/public/capabilities"
    desk = c.get("/agent/verdict_closing_desk.network.json").text
    assert "https://title.example.net/title_escrow_desk" in desk and "localhost:8082" not in desk
    assert c.get("/workspace/").status_code == 200  # everything else still comes from frontend/
    assert "http://127.0.0.1:8010" in (ROOT / "peers" / "title_escrow" / "js" / "config.js").read_text(encoding="utf-8")
    title_config = (out / "title" / "js" / "config.js").read_text(encoding="utf-8")
    assert "https://lender.example.com" in title_config and "127.0.0.1" not in title_config


def test_two_apps_on_one_database_share_a_single_worker_health_view(env, tmp_path):
    other = TestClient(create_app(env.settings, Database(env.settings.database_url)))
    env.worker.beat("RUNNING", {})
    assert other.get("/healthz/worker").json()["running_workers"] == 1
