"""Regression tests for model relay faults 8–9 in model_relay.py."""

from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from fastapi.testclient import TestClient

from mortgage.api import model_relay
from mortgage.api.app import create_app
from mortgage.db import Database, Settings
from mortgage.seed import seed_run
from tests.conftest import CLOSER

KEY = "sk-synthetic-relay-fault-key"


class FaultHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    release_event = threading.Event()
    entered_count = 0
    entered_lock = threading.Lock()

    def log_message(self, *args):
        pass

    def _send_raw_chunked_truncated(self, status: int, partial: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        self.wfile.write(f"{len(partial) + 10:x}\r\n".encode() + partial)
        self.wfile.flush()
        self.close_connection = True

    def _send_bytes(self, status: int, data: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        if self.path.startswith("/trickle"):
            body_len = 200
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(body_len))
            self.end_headers()
            try:
                for _ in range(body_len):
                    self.wfile.write(b"a")
                    self.wfile.flush()
                    time.sleep(0.05)
            except OSError:
                pass
            self.close_connection = True
        elif self.path.startswith("/slow-slot"):
            with FaultHandler.entered_lock:
                FaultHandler.entered_count += 1
            FaultHandler.release_event.wait(timeout=3)
            self._send_bytes(200, b'{"ok": true}')
        elif self.path.startswith("/trunc-err"):
            self._send_raw_chunked_truncated(503, b'{"error": {"message": "down"')
        elif self.path.startswith("/trunc-ok"):
            self._send_raw_chunked_truncated(200, b'{"data": [')
        elif self.path.startswith("/nan-err"):
            self._send_bytes(500, b'{"error": {"value": NaN}}')
        elif self.path.startswith("/nan-ok"):
            self._send_bytes(200, b'{"value": NaN}')
        elif self.path.startswith("/inf-err"):
            self._send_bytes(502, b'{"value": Infinity}')
        elif self.path.startswith("/overflow-err"):
            self._send_bytes(500, b'{"value": 1e400}')
        elif self.path.startswith("/overflow-ok"):
            self._send_bytes(200, b'{"value": 1e400}')
        else:
            self._send_bytes(200, b'{"data": []}')


@pytest.fixture
def fault_relay(tmp_path):
    FaultHandler.release_event.clear()
    FaultHandler.entered_count = 0
    server = ThreadingHTTPServer(("127.0.0.1", 0), FaultHandler)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    settings = Settings(
        database_url=f"sqlite:///{tmp_path / 'relay_faults.db'}",
        artifact_dir=tmp_path / "artifacts",
        demo_mode=True,
        view_url_secret=b"relay-fault-test",
        model_router_origins=(f"http://127.0.0.1:{port}",),
    )
    db = Database(settings.database_url)
    app = create_app(settings, db)
    seed_run(db, settings, "default")
    with TestClient(app) as client:
        yield client, f"http://127.0.0.1:{port}"
    FaultHandler.release_event.set()
    server.shutdown()
    db.engine.dispose()


def test_fault8_total_deadline_stops_trickling_provider(fault_relay, monkeypatch):
    client, base = fault_relay
    assert hasattr(model_relay, "TOTAL_SECONDS")
    monkeypatch.setattr(model_relay, "TOTAL_SECONDS", 0.3)

    start = time.monotonic()
    r = client.get("/v1/model-relay/models", params={"base": base + "/trickle"},
                   headers={**CLOSER, "X-Provider-Key": KEY})
    elapsed = time.monotonic() - start
    assert r.status_code == 504
    assert "error" in r.json() and "message" in r.json()["error"]
    assert elapsed < 3.0


def test_fault8_concurrency_cap_returns_429(fault_relay):
    _client, base = fault_relay
    url = base + "/slow-slot/models"

    def call(_i):
        return model_relay._forward("GET", url, f"Bearer {KEY}", None)

    with ThreadPoolExecutor(max_workers=10) as pool:
        futures = [pool.submit(call, i) for i in range(10)]
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            with FaultHandler.entered_lock:
                if FaultHandler.entered_count >= 8:
                    break
            time.sleep(0.02)
        FaultHandler.release_event.set()
        results = [f.result(timeout=5) for f in futures]

    statuses = sorted(r.status_code for r in results)
    assert statuses.count(200) == 8
    assert statuses.count(429) == 2
    for r in results:
        if r.status_code == 429:
            assert b"message" in r.body


def test_fault9_truncated_chunked_and_nonstandard_json(fault_relay):
    client, base = fault_relay

    # Truncated chunked error body preserves 503 with plain error JSON.
    r = client.get("/v1/model-relay/models", params={"base": base + "/trunc-err"},
                   headers={**CLOSER, "X-Provider-Key": KEY})
    assert r.status_code == 503
    assert "message" in r.json()["error"]

    # Truncated chunked 2xx body returns 502 with plain error JSON.
    r = client.get("/v1/model-relay/models", params={"base": base + "/trunc-ok"},
                   headers={**CLOSER, "X-Provider-Key": KEY})
    assert r.status_code == 502
    assert "message" in r.json()["error"]

    # NaN / Infinity / 1e400 in error and 2xx bodies become plain error JSON.
    for path, expected in (
        ("/nan-err", 500),
        ("/nan-ok", 502),
        ("/inf-err", 502),
        ("/overflow-err", 500),
        ("/overflow-ok", 502),
    ):
        r = client.get("/v1/model-relay/models", params={"base": base + path},
                       headers={**CLOSER, "X-Provider-Key": KEY})
        assert r.status_code == expected, f"{path}: got {r.status_code} {r.text}"
        assert "message" in r.json()["error"]
