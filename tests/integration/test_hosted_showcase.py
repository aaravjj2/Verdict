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

from mortgage.api.app import create_app
from mortgage.db import Database, Settings, clock, execute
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
    finally:
        stop.set()
        server.should_exit = True
        thread.join(timeout=20)
        worker_thread.join(timeout=20)
        sock.close()
        db.engine.dispose()
        clock.offset = timedelta(0)