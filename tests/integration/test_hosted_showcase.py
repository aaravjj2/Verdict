"""Hosted synthetic showcase: one isolated guided workspace per visitor.

The server is a real uvicorn instance (the demonstration seeder speaks the ordinary HTTP API) with
the ordinary worker, so every case is seeded exactly as it is locally. Two independent browser
sessions then prove that the visit cookie, not a guessable id, is what selects a tenant.
"""
from __future__ import annotations

import socket
import threading
import time
from datetime import timedelta

import httpx
import pytest
import uvicorn

from mortgage import showcase
from mortgage.api.app import create_app
from mortgage.db import Database, Settings, all_rows, clock, execute, one
from mortgage.seed import seed_run
from mortgage.worker.main import Worker


def _wait_ready(client: httpx.Client, timeout: float = 180.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        response = client.get("/v1/demo/workspace")
        assert response.status_code == 200, response.text
        view = response.json()
        if view["status"] == "ready":
            return view
        if view["status"] == "failed":
            raise AssertionError(f"the visitor's demonstration failed to seed: {view.get('error')}")
        time.sleep(0.5)
    raise AssertionError("the visitor's demonstration never became ready")


def _wait_public(base: str, timeout: float = 180.0) -> list[dict]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if items := httpx.get(base + "/v1/public/cases").json()["items"]:
            return items
        time.sleep(0.5)
    raise AssertionError("the hosted agent page never received its synthetic cases")


def _enter(client: httpx.Client, base: str, persona: str) -> dict:
    response = client.post("/v1/showcase/enter", json={"persona": persona},
                           headers={"Origin": base, "X-Verdict-Request": "1"})
    assert response.status_code == 200, response.text
    return response.json()


def test_each_visitor_gets_an_isolated_guided_workspace(tmp_path, database_url):
    clock.offset = timedelta(0)
    probe = socket.socket()
    probe.bind(("127.0.0.1", 0))
    port = probe.getsockname()[1]
    probe.close()
    base = f"http://127.0.0.1:{port}"
    settings = Settings(database_url=database_url, artifact_dir=tmp_path / "artifacts", demo_mode=False,
                        showcase_mode=True, showcase_seed_base=base, serve_frontend=False,
                        public_origin=base, view_url_secret=b"showcase-test-secret-0123456789abcdef",
                        rate_limit_per_minute=10_000)
    db = Database(settings.database_url)
    db.migrate()
    # An ordinary organization in the same database must stay invisible to every visit.
    from mortgage.organizations import initialize

    ordinary = initialize(db, "Ordinary closing office")["tenant_id"]
    seeded = seed_run(db, settings, "default", ordinary)
    ordinary_loan = seeded["created"][0]["loan_id"]

    stop = threading.Event()
    worker = Worker(db, settings, worker_id="showcase-test-worker")
    worker_thread = threading.Thread(target=worker.run_forever, kwargs={"poll_seconds": 0.2, "stop": stop}, daemon=True)
    worker_thread.start()
    server = uvicorn.Server(uvicorn.Config(create_app(settings, db), log_level="warning", access_log=False))
    sock = socket.socket()
    sock.bind(("127.0.0.1", port))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    thread.start()
    for _ in range(400):
        if server.started:
            break
        time.sleep(0.05)
    else:
        raise AssertionError("the showcase server did not start")
    try:
        with httpx.Client(base_url=base, timeout=30) as first, httpx.Client(base_url=base, timeout=30) as second:
            a = _wait_ready(first)
            b = _wait_ready(second)
            assert a["hosted"] is True and a["tenant_id"] != b["tenant_id"]
            assert [c["external_ref"] for c in a["cases"]] == ["SYN-DEMO-0001", "SYN-DEMO-0002", "SYN-DEMO-0003", "SYN-DEMO-0004"]
            assert [p["key"] for p in a["personas"]] == ["closer", "approver", "counterparty", "admin"]
            assert all("passphrase" not in persona for persona in a["personas"]), a["personas"]

            _enter(first, base, "closer")
            me = first.get("/v1/me").json()
            assert me["tenant_id"] == a["tenant_id"] and me["role"] == "closer"
            mine = first.get("/v1/loans?limit=10").json()["items"]
            assert {loan["loan_id"] for loan in mine} == {case["loan_id"] for case in a["cases"]}
            held = first.get(f"/v1/loans/{a['cases'][0]['loan_id']}").json()
            assert held["release_allowed"] is False

            # A visitor cannot read another visitor's case, nor the ordinary workspace's.
            assert first.get(f"/v1/loans/{b['cases'][0]['loan_id']}").status_code in (403, 404)
            assert first.get(f"/v1/loans/{ordinary_loan}").status_code in (403, 404)

            _enter(second, base, "closer")
            assert second.get("/v1/me").json()["tenant_id"] == b["tenant_id"]
            assert second.get(f"/v1/loans/{a['cases'][0]['loan_id']}").status_code in (403, 404)

            _enter(second, base, "counterparty")
            identity = second.get("/v1/me").json()
            assert identity["peer"]
            assert second.get("/v1/demo/workspace").status_code == 403
            for key in ("closer", "approver", "admin"):
                switch = second.post("/v1/showcase/enter", json={"persona": key},
                                     headers={"Origin": base, "X-Verdict-Request": "1"})
                assert switch.status_code == 403
                assert second.get("/v1/me").json() == identity
            assert second.get("/v1/portfolio").status_code == 403

            # A visit outlives the one-hour approval window: entering as the approver finds a live correction.
            approval = next(c["loan_id"] for c in a["cases"] if c["stage"] == "approval")
            with db.tx() as conn:
                execute(conn, "UPDATE proposal SET expires_at = :n WHERE tenant_id = :t",
                        n=clock.iso(clock.now() - timedelta(minutes=1)), t=a["tenant_id"])
            for _ in range(2):  # the second entry finds it still waiting and submits nothing more
                _enter(first, base, "approver")
                assert [p["status"] for p in first.get(f"/v1/loans/{approval}/proposals").json()["items"]] \
                    == ["EXPIRED", "PENDING_REVIEW"]
            assert first.get("/v1/me").json()["role"] == "approver"
            # The worker usually marks a lapsed correction EXPIRED before anybody enters: it is still put back.
            with db.tx() as conn:
                execute(conn, "UPDATE proposal SET expires_at = :n, status = 'EXPIRED' WHERE tenant_id = :t",
                        n=clock.iso(clock.now() - timedelta(minutes=1)), t=a["tenant_id"])
            _enter(first, base, "approver")
            assert [p["status"] for p in first.get(f"/v1/loans/{approval}/proposals").json()["items"]] \
                == ["EXPIRED", "EXPIRED", "PENDING_REVIEW"]

            # /agent/ reads one shared set of prepared cases, never a visitor's or the ordinary workspace's.
            public = _wait_public(base)
            assert [case["case_ref"] for case in public] == ["SYN-DEMO-0001", "SYN-DEMO-0002", "SYN-DEMO-0003", "SYN-DEMO-0004"]
            with db.read() as conn:
                shared = one(conn, "SELECT * FROM showcase_visit WHERE visit_id = :v", v=showcase.public_visit_id(settings))
                assert one(conn, "SELECT 1 AS x FROM demo_session WHERE tenant_id = :t", t=shared["tenant_id"]) is None
            assert shared["tenant_id"] not in (a["tenant_id"], b["tenant_id"], ordinary)
            # A visitor's change stays in the visitor's workspace.
            held_ref = f"/v1/public/cases/{a['cases'][2]['external_ref']}/get_review_authorization_status"
            before = httpx.get(base + held_ref).json()
            assert before["data"]["pending_approval_count"] == 1
            with db.tx() as conn:
                execute(conn, "UPDATE proposal SET status = 'REJECTED' WHERE tenant_id = :t", t=b["tenant_id"])
            assert httpx.get(base + held_ref).json() == before
            # A second process finds the prepared cases and seeds nothing more.
            assert showcase.prepare_public_cases(db, settings) > clock.iso()
            with db.read() as conn:
                assert one(conn, "SELECT tenant_id FROM showcase_visit WHERE visit_id = :v", v=shared["visit_id"])["tenant_id"] == shared["tenant_id"]
            # When its correction lapses, the next pass puts one back.
            with db.tx() as conn:
                execute(conn, "UPDATE proposal SET expires_at = :n WHERE tenant_id = :t",
                        n=clock.iso(clock.now() - timedelta(minutes=1)), t=shared["tenant_id"])
            assert showcase.prepare_public_cases(db, settings) > clock.iso()
            after = httpx.get(base + held_ref).json()["data"]
            assert after["pending_approval_count"] == 1
            assert after["decided_count"] == 0, "a correction that lapsed was not decided by anybody"

            # A made-up visit cookie is refused instead of falling back to somebody's tenant.
            with httpx.Client(base_url=base, timeout=30) as forged:
                forged.cookies.set("verdict_visit", "visit_" + "A" * 43, domain="127.0.0.1")
                refused = forged.post("/v1/showcase/enter", json={"persona": "closer"},
                                      headers={"Origin": base, "X-Verdict-Request": "1"})
                assert refused.status_code == 404, refused.text

            # An expired visit is replaced, not resumed: reloading starts a fresh isolated workspace.
            with db.tx() as conn:
                execute(conn, "UPDATE showcase_visit SET expires_at = :n WHERE tenant_id = :t",
                        n=clock.iso(clock.now() - timedelta(minutes=1)), t=a["tenant_id"])
            replaced = _wait_ready(first)
            assert replaced["tenant_id"] not in (a["tenant_id"], b["tenant_id"])

            # The public cases are replaced before their requests lapse, and stay readable until the new set is ready.
            clock.offset += showcase.SPARE_LIFE
            deadline = time.monotonic() + 60
            while time.monotonic() < deadline:
                assert len(httpx.get(base + "/v1/public/cases").json()["items"]) == 4
                showcase.prepare_public_cases(db, settings)
                with db.read() as conn:
                    fresh = one(conn, "SELECT * FROM showcase_visit WHERE visit_id = :v AND status = 'ready'",
                                v=showcase.public_visit_id(settings))
                    retired = one(conn, "SELECT 1 AS x FROM demo_session WHERE tenant_id = :t", t=shared["tenant_id"])
                if fresh and retired:
                    break
                time.sleep(0.5)
            assert fresh and retired and fresh["tenant_id"] != shared["tenant_id"]
            assert len(httpx.get(base + "/v1/public/cases").json()["items"]) == 4
    finally:
        stop.set()
        server.should_exit = True
        thread.join(timeout=20)
        worker_thread.join(timeout=20)
        # A seeding still under way must not outlive its database, or reach into the next test. It waits up to a
        # minute for a server that has stopped (demo_workspace.wait_until_healthy).
        helpers = [t for t in threading.enumerate() if t.name.startswith("showcase-")]
        for helper in helpers:
            helper.join(timeout=75)
        assert not [t.name for t in helpers if t.is_alive()]
        sock.close()
        db.engine.dispose()
        clock.offset = timedelta(0)


def test_a_failed_set_of_public_cases_leaves_no_organization_behind(tmp_path, monkeypatch):
    """Every failed attempt creates an organization; the worker must be able to retire it like any other."""
    settings = Settings(f"sqlite:///{tmp_path / 'failed.db'}", tmp_path / "artifacts", False, b"test-only", showcase_mode=True)
    db = Database(settings.database_url)
    try:
        db.migrate()
        monkeypatch.setattr(showcase, "_seed", lambda _s, visit_id, _m: showcase._store(db, visit_id, "failed", None, "synthetic failure"))
        for _ in range(2):
            with pytest.raises(showcase.demo_workspace.SeedError):
                showcase.prepare_public_cases(db, settings)
        with db.read() as conn:
            kept = one(conn, "SELECT tenant_id FROM showcase_visit WHERE visit_id = :v", v=showcase.public_visit_id(settings))["tenant_id"]
            left = all_rows(conn, """SELECT tenant_id FROM tenant t WHERE tenant_id <> :k AND operation_mode = 'workspace'
                                     AND NOT EXISTS (SELECT 1 FROM demo_session d WHERE d.tenant_id = t.tenant_id)""", k=kept)
        assert left == []
    finally:
        db.engine.dispose()
