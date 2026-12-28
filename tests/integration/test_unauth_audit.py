"""Regression tests for unauthenticated-surface audit findings."""
from __future__ import annotations

import dataclasses
from datetime import timedelta

from fastapi.testclient import TestClient

from mortgage import organizations, showcase
from mortgage.api.app import create_app
from mortgage.db import Database, Settings, clock, dumps, insert
from mortgage.services import sessions

ORIGIN = "http://127.0.0.1:8000"


def _showcase_settings(tmp_path, database_url, **overrides) -> Settings:
    return Settings(
        database_url=database_url,
        artifact_dir=tmp_path / "artifacts",
        demo_mode=False,
        showcase_mode=True,
        serve_frontend=False,
        public_origin=ORIGIN,
        view_url_secret=b"showcase-test-secret-0123456789abcdef",
        **overrides,
    )


def test_showcase_enter_is_rate_limited(tmp_path, database_url, monkeypatch):
    """POST /v1/showcase/enter must share auth rate limiting instead of allowing unlimited scrypt/login calls."""
    settings = _showcase_settings(tmp_path, database_url)
    db = Database(settings.database_url)
    db.migrate()
    now = clock.now()
    monkeypatch.setattr(clock, "now", lambda: now)
    monkeypatch.setattr(showcase, "_start_seed", lambda *args: None)
    try:
        tenant_id = organizations.initialize(db, "Showcase Rate Test")["tenant_id"]
        visit_token = "visit_" + "v" * 43
        expires = clock.iso(now + timedelta(hours=8))
        with db.tx() as conn:
            insert(conn, "showcase_visit", {
                "visit_id": "visit_rate_test",
                "tenant_id": tenant_id,
                "token_hash": sessions.token_digest(visit_token),
                "status": "ready",
                "manifest_json": dumps({"personas": [{"key": "closer", "subject": "closer"}]}),
                "error": None,
                "created_at": clock.iso(now),
                "expires_at": expires,
            })
        # Stub enter() so the test exercises the endpoint's rate gate without running 31 scrypt hashes.
        monkeypatch.setattr(
            showcase,
            "enter",
            lambda *args: (
                "web_" + "a" * 43,
                {"tenant_id": tenant_id, "principal_id": "p", "role": "closer", "expires_at": expires, "task_id": None},
            ),
        )
        client = TestClient(create_app(settings, db), base_url=ORIGIN)
        client.cookies.set(showcase.VISIT_COOKIE, visit_token, domain="127.0.0.1")
        statuses = [
            client.post(
                "/v1/showcase/enter",
                json={"persona": "closer"},
                headers={"Origin": ORIGIN, "X-Verdict-Request": "1"},
            ).status_code
            for _ in range(31)
        ]
        assert 429 in statuses, f"expected 429 RATE_LIMITED, got {statuses}"
    finally:
        db.engine.dispose()


def test_unhandled_500_carries_edge_and_correlation_headers(env):
    """Unhandled exceptions run outside EdgeHeaders/correlation and must still emit security headers."""
    app = create_app(dataclasses.replace(env.settings, hsts=True), env.db)

    @app.get("/v1/public/audit-boom")
    def public_boom():
        raise RuntimeError("boom")

    @app.get("/v1/audit-boom")
    def private_boom():
        raise RuntimeError("boom")

    client = TestClient(app, raise_server_exceptions=False)
    for path in ("/v1/public/audit-boom", "/v1/audit-boom"):
        r = client.get(path, headers={"Origin": "https://stranger.example"})
        assert r.status_code == 500, (path, r.status_code)
        assert r.headers.get("x-content-type-options") == "nosniff", path
        assert r.headers.get("referrer-policy") == "no-referrer", path
        assert "payment=()" in r.headers.get("permissions-policy", ""), path
        assert r.headers.get("strict-transport-security") == "max-age=31536000", path
        assert "no-store" in r.headers.get("cache-control", ""), path
        assert r.headers.get("x-correlation-id"), path
        if path.startswith("/v1/public/"):
            assert r.headers.get_list("access-control-allow-origin") == ["*"]
