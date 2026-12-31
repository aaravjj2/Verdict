"""The model relay forwards a browser key only to an allowlisted provider, never storing it."""

from __future__ import annotations

import asyncio
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlencode

import pytest
from fastapi.testclient import TestClient

from mortgage.api.app import create_app
from mortgage.api.model_relay import MAX_RELAY_BODY
from mortgage.db import Database, Settings
from mortgage.seed import seed_run
from tests.conftest import CLOSER

KEY = "sk-synthetic-relay-fixture-key"


class Stub(BaseHTTPRequestHandler):
    seen: list[dict] = []

    def log_message(self, *args):
        pass

    def _reply(self, status: int, body: dict) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        Stub.seen.append({"method": "GET", "path": self.path, "auth": self.headers.get("Authorization"),
                          "cookie": self.headers.get("Cookie")})
        self._reply(200, {"object": "list", "data": [{"id": "deepseek-v4.1-flash"}]})

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length) or b"{}")
        Stub.seen.append({"method": "POST", "path": self.path, "auth": self.headers.get("Authorization"),
                          "cookie": self.headers.get("Cookie"), "body": body})
        if body.get("model") == "unsupported":
            self._reply(400, {"error": {"message": "model not supported", "code": "model_not_supported"}})
        else:
            self._reply(200, {"choices": [{"message": {"role": "assistant", "content": "ok"}}]})


@pytest.fixture
def relay(tmp_path):
    Stub.seen = []
    server = ThreadingHTTPServer(("127.0.0.1", 0), Stub)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    settings = Settings(database_url=f"sqlite:///{tmp_path / 'relay.db'}", artifact_dir=tmp_path / "artifacts",
                        demo_mode=True, view_url_secret=b"relay-test", model_router_origins=(f"http://127.0.0.1:{port}",))
    db = Database(settings.database_url)
    app = create_app(settings, db)
    seed_run(db, settings, "default")
    with TestClient(app) as client:
        yield client, f"http://127.0.0.1:{port}"
    server.shutdown()
    db.engine.dispose()


def test_relay_requires_a_session_and_a_key(relay):
    client, base = relay
    assert client.get("/v1/model-relay/models", params={"base": base}).status_code == 401
    assert client.get("/v1/model-relay/models", params={"base": base}, headers=CLOSER).status_code == 422


def test_relay_forwards_the_key_and_never_a_cookie(relay):
    client, base = relay
    r = client.get("/v1/model-relay/models", params={"base": base + "/v1"},
                   headers={**CLOSER, "X-Provider-Key": KEY})
    assert r.status_code == 200 and r.json()["data"][0]["id"] == "deepseek-v4.1-flash"
    seen = Stub.seen[-1]
    assert seen["auth"] == f"Bearer {KEY}" and seen["path"] == "/v1/models"
    assert seen["cookie"] is None


def test_relay_forwards_the_chat_body_and_passes_provider_errors(relay):
    client, base = relay
    body = {"model": "deepseek-v4.1-flash", "messages": [{"role": "user", "content": "hi"}], "tools": []}
    ok = client.post("/v1/model-relay/chat/completions", params={"base": base + "/v1"},
                     headers={**CLOSER, "X-Provider-Key": KEY}, json=body)
    assert ok.status_code == 200 and Stub.seen[-1]["body"]["model"] == "deepseek-v4.1-flash"
    bad = client.post("/v1/model-relay/chat/completions", params={"base": base + "/v1"},
                      headers={**CLOSER, "X-Provider-Key": KEY}, json={**body, "model": "unsupported"})
    assert bad.status_code == 400 and bad.json()["error"]["code"] == "model_not_supported"
    assert KEY not in bad.text


def test_relay_rejects_an_unlisted_provider_origin(relay):
    client, _base = relay
    r = client.get("/v1/model-relay/models", params={"base": "http://127.0.0.1:9/v1"},
                   headers={**CLOSER, "X-Provider-Key": KEY})
    assert r.status_code == 403 and r.json()["code"] == "RELAY_ORIGIN_NOT_ALLOWED"


def test_relay_stops_reading_body_once_over_limit(relay):
    client, base = relay
    half = MAX_RELAY_BODY // 2 + 1
    chunks = [b"x" * half, b"x" * half, b"x" * 1024, b"x" * 1024]
    taken = 0
    started = False
    status = None
    reply = bytearray()
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": "/v1/model-relay/chat/completions",
        "raw_path": b"/v1/model-relay/chat/completions",
        "query_string": urlencode({"base": base + "/v1"}).encode(),
        "headers": [
            (b"host", b"testserver"),
            (b"content-type", b"application/json"),
            (b"x-provider-key", KEY.encode()),
            *((k.lower().encode(), v.encode()) for k, v in CLOSER.items()),
        ],
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
    }

    async def receive():
        nonlocal taken
        if started or taken >= len(chunks):
            return {"type": "http.disconnect"}
        chunk = chunks[taken]
        taken += 1
        return {"type": "http.request", "body": chunk, "more_body": taken < len(chunks)}

    async def send(message):
        nonlocal started, status
        if message["type"] == "http.response.start":
            started = True
            status = message["status"]
        elif message["type"] == "http.response.body":
            reply.extend(message.get("body", b""))

    asyncio.run(client.app(scope, receive, send))
    assert status == 422 and json.loads(reply)["code"] == "RELAY_BODY_TOO_LARGE"
    assert taken == 2 and Stub.seen == []


def test_relay_accepts_a_body_of_exact_limit(relay):
    client, base = relay
    prefix = b'{"model":"deepseek-v4.1-flash","messages":[{"role":"user","content":"'
    suffix = b'"}]}'
    pad = b"a" * (MAX_RELAY_BODY - len(prefix) - len(suffix))
    payload = prefix + pad + suffix
    assert len(payload) == MAX_RELAY_BODY
    r = client.post("/v1/model-relay/chat/completions", params={"base": base + "/v1"},
                    headers={**CLOSER, "X-Provider-Key": KEY, "Content-Type": "application/json"}, content=payload)
    assert r.status_code == 200
    assert Stub.seen[-1]["body"]["messages"][0]["content"] == pad.decode()
