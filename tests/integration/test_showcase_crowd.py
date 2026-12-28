"""Many hosted visitors at once: seeding must not be stopped by the limits that guard real sign-ins."""
from __future__ import annotations

import io
import json
import threading
import urllib.error
from dataclasses import replace
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient

from mortgage import demo_workspace, showcase
from mortgage.api.app import create_app
from mortgage.db import Database, Settings, clock, one
from mortgage.errors import RateLimited
from mortgage.services import accounts
from mortgage.worker.main import Worker

ORIGIN = "http://127.0.0.1:8000"


@pytest.fixture
def hosted(tmp_path, database_url, monkeypatch):
    settings = Settings(database_url=database_url, artifact_dir=tmp_path / "artifacts", demo_mode=False, showcase_mode=True,
                        serve_frontend=False, public_origin=ORIGIN, view_url_secret=b"showcase-test-secret-0123456789abcdef")
    db = Database(settings.database_url)
    db.migrate()
    monkeypatch.setattr(showcase, "_start_seed", lambda *args: None)
    yield TestClient(create_app(settings, db), base_url=ORIGIN), db, settings
    db.engine.dispose()


def sign_in(client, headers=None) -> int:
    body = {"tenant_id": "org-none", "subject": "nobody", "passphrase": "not-a-real-passphrase"}
    return client.post("/v1/session/login", json=body,
                       headers={"Origin": ORIGIN, "X-Verdict-Request": "1", **(headers or {})}).status_code


def test_only_the_servers_own_seeder_is_counted_apart_from_visitors(hosted, monkeypatch):
    client, _, settings = hosted
    now = clock.now()
    monkeypatch.setattr(clock, "now", lambda: now)  # the limit counts per clock minute
    monkeypatch.setattr(accounts, "digest_password", lambda password, salt: "0" * 64)
    pass_a, pass_b = showcase.seeder_pass(settings, "visit-a"), showcase.seeder_pass(settings, "visit-b")
    assert 429 in [sign_in(client) for _ in range(31)]
    assert sign_in(client, {"X-Verdict-Seeder": pass_a}) == 401  # refused for the passphrase, not the limit
    for forged in ("visit-a", "visit-a.", "visit-a." + "0" * 40, pass_a.replace("visit-a", "visit-c"), "\xe9.x"):
        assert sign_in(client, {"X-Verdict-Seeder": forged.encode("latin-1")}) == 429, forged
    assert 429 in [sign_in(client, {"X-Verdict-Seeder": pass_a}) for _ in range(31)]  # still limited, per visit
    assert sign_in(client, {"X-Verdict-Seeder": pass_b}) == 401


def test_a_polling_page_does_not_spend_the_admissions_on_a_failed_visit(hosted):
    client, db, _ = hosted
    first = client.get("/v1/demo/workspace").json()
    with db.read() as conn:
        visit_id = one(conn, "SELECT visit_id FROM showcase_visit WHERE tenant_id = :t", t=first["tenant_id"])["visit_id"]
    showcase._store(db, visit_id, "failed", None, "synthetic failure")
    for _ in range(5):
        seen = client.get("/v1/demo/workspace").json()
        assert (seen["status"], seen["tenant_id"]) == ("failed", first["tenant_id"])
    with db.read() as conn:  # and it no longer takes one of the open places
        assert one(conn, "SELECT COUNT(*) AS n FROM demo_session WHERE expires_at > :n", n=clock.iso(clock.now() + timedelta(seconds=1)))["n"] == 0
    clock.offset = timedelta(minutes=1)
    try:
        assert client.get("/v1/demo/workspace").json()["tenant_id"] != first["tenant_id"]
    finally:
        clock.offset = timedelta(0)


def test_the_seeder_waits_when_the_server_is_busy(monkeypatch):
    answers = [429, 429, 200]

    class Reply(io.BytesIO):
        status = 200
        headers = type("H", (), {"get_all": staticmethod(lambda name: None)})()

    def urlopen(request, timeout):
        status = answers.pop(0)
        if status == 429:
            raise urllib.error.HTTPError(request.full_url, 429, "busy", {}, io.BytesIO(b'{"code": "RATE_LIMITED"}'))
        return Reply(json.dumps({"ok": True}).encode())

    monkeypatch.setattr(demo_workspace.urllib.request, "urlopen", urlopen)
    monkeypatch.setattr(demo_workspace.time, "sleep", lambda seconds: None)
    assert demo_workspace.Browser("http://127.0.0.1:1", ORIGIN, "c").call("POST", "/v1/x", {}) == {"ok": True}
    assert answers == []


def spare(db, settings, monkeypatch, status="ready"):
    """One prepared organization, without the real seeding."""
    monkeypatch.setattr(showcase, "_seed", lambda db, settings, visit_id, manifest: showcase._store(
        db, visit_id, status, {"status": status, "personas": [], "cases": []}, None if status == "ready" else "synthetic failure"))
    before = {row["visit_id"] for row in showcase._spares(db)}
    try:
        showcase.top_up_spares(db, settings)
    except demo_workspace.SeedError:
        assert status == "failed"
    return next(row for row in showcase._spares(db) if row["visit_id"] not in before)


def test_a_visitor_gets_a_spare_at_once_and_nobody_else_can_have_it(hosted, monkeypatch):
    client, db, settings = hosted
    prepared = spare(db, settings, monkeypatch)
    first = client.get("/v1/demo/workspace")
    assert (first.json()["status"], first.json()["tenant_id"]) == ("ready", prepared["tenant_id"])
    assert client.get("/v1/demo/workspace").json()["tenant_id"] == prepared["tenant_id"]  # the cookie still finds it
    client.cookies.clear()
    second = client.get("/v1/demo/workspace").json()
    assert second["status"] == "preparing" and second["tenant_id"] != prepared["tenant_id"]
    # Two visitors who both saw it free: the loser gets None, not somebody else's workspace.
    monkeypatch.setattr(showcase, "_spares", lambda db: [prepared])
    assert showcase._claim_spare(db, "late", clock.now() + showcase.VISIT_TTL) is None
    with db.read() as conn:
        row = one(conn, "SELECT expires_at FROM demo_session WHERE session_id = :v", v=prepared["visit_id"])
    assert row["expires_at"] > clock.iso(clock.now() + timedelta(hours=7))


def test_a_spare_keeps_to_the_admission_limit(hosted, monkeypatch):
    client, db, settings = hosted
    spare(db, settings, monkeypatch)
    monkeypatch.setattr(showcase.sessions, "admit_session", lambda *args: (_ for _ in ()).throw(RateLimited("busy")))
    assert client.get("/v1/demo/workspace").status_code == 429
    assert len(showcase._spares(db)) == 1


def test_one_client_cannot_take_everybodys_places(hosted, monkeypatch):
    """With the limits of deploy/showcase.env.example. A script that keeps asking must leave room for other visitors."""
    _, db, settings = hosted
    limits = replace(settings, session_creation_per_minute=6, sessions_per_hour=240, max_active_sessions=200)
    start = clock.now().replace(minute=0, second=0, microsecond=0)
    taken = 0
    for minute in range(60):
        monkeypatch.setattr(clock, "now", lambda minute=minute: start + timedelta(minutes=minute))
        for _ in range(7):
            try:
                showcase.sessions.admit_session(db, limits, "203.0.113.9")
                taken += 1
            except RateLimited:
                break
    assert taken == 30
    showcase.sessions.admit_session(db, limits, "198.51.100.7")


def test_admit_session_reports_scope_and_retry_after_without_header(tmp_path, database_url, monkeypatch):
    settings = Settings(database_url=database_url, artifact_dir=tmp_path / "artifacts", demo_mode=False, showcase_mode=True,
                        serve_frontend=False, public_origin=ORIGIN, view_url_secret=b"showcase-test-secret-0123456789abcdef",
                        session_creation_per_minute=1, sessions_per_hour=240, max_active_sessions=200)
    db = Database(settings.database_url)
    db.migrate()
    monkeypatch.setattr(showcase, "_start_seed", lambda *args: None)
    try:
        base_time = clock.now().replace(minute=10, second=20, microsecond=0)
        monkeypatch.setattr(clock, "now", lambda: base_time)

        # Per-client minute window: limit, scope="client", whole seconds until minute ends (ceil).
        showcase.sessions.admit_session(db, settings, "203.0.113.10")
        with pytest.raises(RateLimited) as exc:
            showcase.sessions.admit_session(db, settings, "203.0.113.10")
        assert exc.value.code == "RATE_LIMITED"
        assert exc.value.details == {"limit": 1, "scope": "client", "retry_after_seconds": 40}

        # Fractional second near the end of the minute rounds up and clamps to at least 1.
        near_end = base_time.replace(second=59, microsecond=500_000)
        monkeypatch.setattr(clock, "now", lambda: near_end)
        with pytest.raises(RateLimited) as exc:
            showcase.sessions.admit_session(db, settings, "203.0.113.10")
        assert exc.value.details == {"limit": 1, "scope": "client", "retry_after_seconds": 1}

        # HTTP 429 from GET /v1/demo/workspace carries the structured details and no Retry-After header.
        client = TestClient(create_app(settings, db), base_url=ORIGIN, client=("203.0.113.10", 50000))
        res = client.get("/v1/demo/workspace")
        assert res.status_code == 429
        assert "retry-after" not in {k.lower() for k in res.headers}
        assert res.json()["details"] == {"limit": 1, "scope": "client", "retry_after_seconds": 1}

        # Per-client hour window: share = max(24 // 8, 2) = 3.
        hour_limits = replace(settings, session_creation_per_minute=2, sessions_per_hour=24)
        monkeypatch.setattr(clock, "now", lambda: base_time)
        showcase.sessions.admit_session(db, hour_limits, "203.0.113.11")
        showcase.sessions.admit_session(db, hour_limits, "203.0.113.11")
        min_11 = base_time.replace(minute=11, second=0, microsecond=0)
        monkeypatch.setattr(clock, "now", lambda: min_11)
        showcase.sessions.admit_session(db, hour_limits, "203.0.113.11")
        with pytest.raises(RateLimited) as exc:
            showcase.sessions.admit_session(db, hour_limits, "203.0.113.11")
        assert exc.value.code == "RATE_LIMITED"
        assert exc.value.details == {"limit": 3, "scope": "client", "retry_after_seconds": 49 * 60}

        # Global hourly window: scope="all".
        all_limits = replace(settings, session_creation_per_minute=6, sessions_per_hour=2)
        min_12 = base_time.replace(minute=12, second=30, microsecond=0)
        monkeypatch.setattr(clock, "now", lambda: min_12)
        with pytest.raises(RateLimited) as exc:
            showcase.sessions.admit_session(db, all_limits, "203.0.113.12")
        assert exc.value.code == "RATE_LIMITED"
        assert exc.value.details == {"limit": 2, "scope": "all", "retry_after_seconds": 47 * 60 + 30}

        # limit <= 0 also includes scope and retry_after_seconds.
        monkeypatch.setattr(clock, "now", lambda: base_time)
        with pytest.raises(RateLimited) as exc:
            showcase.sessions.admit_session(db, replace(settings, session_creation_per_minute=0), "203.0.113.13")
        assert exc.value.details == {"limit": 0, "scope": "client", "retry_after_seconds": 40}
        with pytest.raises(RateLimited) as exc:
            showcase.sessions.admit_session(db, replace(settings, session_creation_per_minute=1, sessions_per_hour=0), "203.0.113.14")
        assert exc.value.details == {"limit": 0, "scope": "all", "retry_after_seconds": 49 * 60 + 40}

        # SESSION_CAPACITY gets scope="all" and no retry_after_seconds.
        with pytest.raises(RateLimited) as exc:
            showcase.sessions.admit_session(db, replace(settings, session_creation_per_minute=6, max_active_sessions=0), "203.0.113.15")
        assert exc.value.code == "SESSION_CAPACITY"
        assert exc.value.details == {"limit": 0, "scope": "all"}
    finally:
        db.engine.dispose()


def test_old_and_failed_spares_are_retired_and_only_so_many_are_kept(hosted, monkeypatch):
    client, db, settings = hosted
    failed = spare(db, settings, monkeypatch, "failed")
    old = spare(db, settings, monkeypatch)
    clock.offset = showcase.SPARE_LIFE + timedelta(minutes=1)
    try:
        assert showcase._claim_spare(db, "token", clock.now() + showcase.VISIT_TTL) is None
        made = [showcase.top_up_spares(db, settings) for _ in range(showcase.SPARES + 2)]
        assert made == [True] * showcase.SPARES + [False, False]
        kept = {row["visit_id"] for row in showcase._spares(db)}
        assert len(kept) == showcase.SPARES and not kept & {failed["visit_id"], old["visit_id"]}
        clock.offset += timedelta(seconds=5)
        assert Worker(db, settings).sweep_sessions()["ended"] == 2
    finally:
        clock.offset = timedelta(0)


def test_a_waiting_visitor_comes_before_a_spare(hosted, monkeypatch):
    _, db, settings = hosted
    monkeypatch.setattr(showcase, "_SEEDING", {"visit-somebody"})
    assert showcase.top_up_spares(db, settings) is False and showcase._spares(db) == []


@pytest.mark.parametrize("with_spares", [False, True], ids=["fresh_org", "spare_claim"])
def test_concurrent_showcase_visits_respect_max_active_sessions(tmp_path, database_url, monkeypatch, with_spares):
    settings = Settings(database_url=database_url, artifact_dir=tmp_path / "artifacts", demo_mode=False, showcase_mode=True,
                        serve_frontend=False, public_origin=ORIGIN, view_url_secret=b"showcase-test-secret-0123456789abcdef",
                        max_active_sessions=2, session_creation_per_minute=50, sessions_per_hour=50)
    db = Database(settings.database_url)
    db.migrate()
    monkeypatch.setattr(showcase, "_start_seed", lambda *args: None)
    dbs = [Database(settings.database_url) for _ in range(4)]
    clients = [TestClient(create_app(settings, dbs[i]), base_url=ORIGIN, client=(f"198.51.100.{i + 1}", 50000))
               for i in range(4)]
    try:
        if with_spares:
            for _ in range(4):
                spare(db, settings, monkeypatch)
        real_spares = showcase._spares
        snapshot = real_spares(db) if with_spares else []
        spare_barrier = threading.Barrier(4)

        def sync_spares(_db):
            spare_barrier.wait(timeout=5)
            return snapshot

        monkeypatch.setattr(showcase, "_spares", sync_spares)
        if not with_spares:
            # Before the fix, _new_organization ran outside any tx after admit_session committed.
            org_barrier = threading.Barrier(4)
            real_new_org = showcase._new_organization

            def sync_new_org(*args, **kwargs):
                org_barrier.wait(timeout=5)
                return real_new_org(*args, **kwargs)

            monkeypatch.setattr(showcase, "_new_organization", sync_new_org)

        start = threading.Barrier(4)
        results: list[tuple[int, dict]] = []
        lock = threading.Lock()

        def visit_one(idx: int):
            start.wait(timeout=5)
            r = clients[idx].get("/v1/demo/workspace")
            with lock:
                results.append((r.status_code, r.json()))

        threads = [threading.Thread(target=visit_one, args=(i,)) for i in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(20)

        assert sorted(code for code, _ in results) == [200, 200, 429, 429], results
        for code, body in results:
            if code == 429:
                assert body["code"] == "SESSION_CAPACITY" and body["details"]["limit"] == 2

        with db.read() as conn:
            active = one(conn, "SELECT COUNT(*) AS n FROM demo_session WHERE expires_at > :n AND ended_at IS NULL",
                         n=clock.iso())["n"]
            hourly = one(conn, "SELECT hits FROM rate_window WHERE bucket = 'session:all'")["hits"]
            tenants = one(conn, "SELECT COUNT(*) AS n FROM tenant")["n"]
            visits = one(conn, "SELECT COUNT(*) AS n FROM showcase_visit")["n"]
        assert active == 2
        assert hourly == 2  # refused attempts rolled back
        if with_spares:
            assert len(real_spares(db)) == 2
            assert tenants == 4 and visits == 4
        else:
            assert tenants == 2 and visits == 2  # refused fresh-org attempts leave no orphaned org rows
    finally:
        for d in dbs:
            d.engine.dispose()
        db.engine.dispose()


def test_spare_contention_fallback_does_not_double_count_rate_limit(tmp_path, database_url, monkeypatch):
    settings = Settings(database_url=database_url, artifact_dir=tmp_path / "artifacts", demo_mode=False, showcase_mode=True,
                        serve_frontend=False, public_origin=ORIGIN, view_url_secret=b"showcase-test-secret-0123456789abcdef",
                        max_active_sessions=2, session_creation_per_minute=2, sessions_per_hour=2)
    db = Database(settings.database_url)
    db.migrate()
    monkeypatch.setattr(showcase, "_start_seed", lambda *args: None)
    try:
        prepared = spare(db, settings, monkeypatch)
        real_spares = showcase._spares
        monkeypatch.setattr(showcase, "_spares", lambda _db: [prepared])

        first, _ = showcase.create_visit(db, settings, "203.0.113.1")
        # Second caller still sees the already-claimed spare, hits IntegrityError, and falls back to a fresh org.
        second, _ = showcase.create_visit(db, settings, "203.0.113.1")
        assert first["tenant_id"] == prepared["tenant_id"]
        assert second["tenant_id"] != prepared["tenant_id"]
        with db.read() as conn:
            active = one(conn, "SELECT COUNT(*) AS n FROM demo_session WHERE expires_at > :n AND ended_at IS NULL",
                         n=clock.iso())["n"]
            hourly = one(conn, "SELECT hits FROM rate_window WHERE bucket = 'session:all'")["hits"]
        assert active == 2
        assert hourly == 2  # IntegrityError rollback avoided double-counting the contended spare
        assert real_spares(db) == []
    finally:
        db.engine.dispose()


def test_failed_fresh_org_visit_leaves_no_orphans_or_rate_window_hits(tmp_path, database_url, monkeypatch):
    settings = Settings(database_url=database_url, artifact_dir=tmp_path / "artifacts", demo_mode=False, showcase_mode=True,
                        serve_frontend=False, public_origin=ORIGIN, view_url_secret=b"showcase-test-secret-0123456789abcdef",
                        max_active_sessions=2, session_creation_per_minute=2, sessions_per_hour=2)
    db = Database(settings.database_url)
    db.migrate()
    monkeypatch.setattr(showcase, "_start_seed", lambda *args: None)
    monkeypatch.setattr(showcase, "_take_place", lambda *args: (_ for _ in ()).throw(RuntimeError("boom")))
    try:
        with pytest.raises(RuntimeError, match="boom"):
            showcase.create_visit(db, settings, "203.0.113.5")
        with db.read() as conn:
            for table in ("tenant", "principal", "membership", "workspace_invitation", "showcase_visit", "demo_session"):
                assert one(conn, f"SELECT COUNT(*) AS n FROM {table}")["n"] == 0, table
            assert one(conn, "SELECT COUNT(*) AS n FROM rate_window WHERE bucket <> 'session:lock'")["n"] == 0
    finally:
        db.engine.dispose()
