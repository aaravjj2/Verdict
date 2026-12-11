"""The one-command synthetic demonstration (`tools/serve.py --demo`).

The demonstration is seeded through the real HTTP API, publishes its synthetic personas only on a
local deployment without DEMO_MODE, and never relaxes release: every seeded case stays blocked."""
from __future__ import annotations

import dataclasses
import http.cookiejar
import json
import os
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from mortgage.api.app import create_app
from mortgage.config import ConfigError, validate
from mortgage.db import ROOT, Database, Settings
from mortgage.demo_workspace import public_view, write_manifest

sys.path.insert(0, str(ROOT / "tools"))
from serve import reset_demo_directory  # noqa: E402

MANIFEST = {
    "version": 1, "status": "ready", "organization": "Harbor & Pine Closing (synthetic)", "tenant_id": "org-test",
    "admin_invitation": "never-published",
    "personas": [{"key": "closer", "role": "closer", "subject": "casey.closer@example.com", "display_name": "Casey Closer",
                  "passphrase": "synthetic-closer-passphrase", "lands_on": "#/overview", "purpose": "Examines files",
                  "invitation_code": "never-published"}],
    "cases": [{"external_ref": "SYN-DEMO-0001", "stage": "examine", "loan_id": "loan-x", "persona": "closer",
               "title": "t", "story": "s"}],
}


def _settings(tmp_path: Path, **change) -> Settings:
    base = Settings(database_url=f"sqlite:///{tmp_path / 'x.db'}", artifact_dir=tmp_path / "artifacts", demo_mode=False,
                    view_url_secret=b"test-secret", rate_limit_per_minute=10_000)
    return dataclasses.replace(base, **change)


def test_manifest_is_refused_outside_a_local_seeded_workspace(tmp_path):
    manifest = tmp_path / "demo.json"
    assert validate(_settings(tmp_path, synthetic_demo_manifest=manifest), secret_from_env=False) is not None
    with pytest.raises(ConfigError) as exc:
        validate(_settings(tmp_path, synthetic_demo_manifest=manifest, demo_mode=True), secret_from_env=False)
    assert any("requires DEMO_MODE=false" in e for e in exc.value.errors)
    with pytest.raises(ConfigError) as exc:
        validate(_settings(tmp_path, synthetic_demo_manifest=manifest, app_env="production",
                           public_origin="https://lender.example.com", trusted_hosts=("lender.example.com",)))
    assert any("SYNTHETIC_DEMO_MANIFEST is local only" in e for e in exc.value.errors)


def test_workspace_endpoint_exists_only_with_a_manifest_and_hides_invitations(tmp_path):
    plain = TestClient(create_app(_settings(tmp_path), Database(_settings(tmp_path).database_url)))
    assert plain.get("/v1/demo/workspace").status_code == 404

    manifest = tmp_path / "demo.json"
    write_manifest(manifest, MANIFEST)
    settings = _settings(tmp_path, synthetic_demo_manifest=manifest)
    client = TestClient(create_app(settings, Database(settings.database_url)))
    response = client.get("/v1/demo/workspace")
    assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
    body = response.json()
    assert body["synthetic"] is True and body["status"] == "ready" and body["tenant_id"] == "org-test"
    assert "never-published" not in response.text  # seeding invitation codes stay in the file
    assert body["personas"][0]["passphrase"] == "synthetic-closer-passphrase"
    assert public_view(tmp_path / "missing.json")["status"] == "preparing"


def test_reset_refuses_a_directory_that_is_not_a_demonstration(tmp_path):
    operator = tmp_path / "operator"
    operator.mkdir()
    (operator / "verdict.db").write_text("real data")
    with pytest.raises(SystemExit):
        reset_demo_directory(operator)
    assert (operator / "verdict.db").exists()
    # A stray demo.json is not enough: it must name the synthetic organization.
    (operator / "demo.json").write_text("{}")
    with pytest.raises(SystemExit):
        reset_demo_directory(operator)
    assert (operator / "verdict.db").exists()
    # A real manifest next to files the demonstration never writes is still refused.
    write_manifest(operator / "demo.json", MANIFEST)
    (operator / "loan-tape.csv").write_text("not the demo's")
    with pytest.raises(SystemExit):
        reset_demo_directory(operator)
    assert (operator / "loan-tape.csv").exists() and (operator / "verdict.db").exists()

    demo = tmp_path / "demo"
    (demo / "artifacts").mkdir(parents=True)
    (demo / "outbox").mkdir()
    write_manifest(demo / "demo.json", MANIFEST)
    (demo / "verdict.db").write_text("synthetic")
    reset_demo_directory(demo)
    assert not demo.exists()


def test_reset_refuses_links_and_the_repository(tmp_path):
    target = tmp_path / "target"
    target.mkdir()
    write_manifest(target / "demo.json", MANIFEST)
    link = tmp_path / "link"
    try:
        link.symlink_to(target, target_is_directory=True)
    except OSError as error:  # Windows needs Developer Mode (or elevation) to create links
        pytest.skip(f"this account cannot create symbolic links: {error}")
    with pytest.raises(SystemExit):
        reset_demo_directory(link)
    assert (target / "demo.json").exists()
    with pytest.raises(SystemExit):
        reset_demo_directory(ROOT)


def test_demo_refuses_a_non_loopback_bind(tmp_path):
    from serve import main as serve_main
    with pytest.raises(SystemExit) as exc:
        serve_main(["--demo", "--host", "0.0.0.0", "--data", str(tmp_path / "d"), "--no-worker"])
    assert "loopback only" in str(exc.value)
    assert not (tmp_path / "d").exists()


@pytest.mark.parametrize("from_dotenv", [False, True])
def test_manifest_without_demo_refuses_before_touching_operator_data(tmp_path, monkeypatch, from_dotenv):
    from serve import main as serve_main

    operator = tmp_path / "operator"
    operator.mkdir()
    database = operator / "verdict.db"
    database.write_bytes(b"operator data")
    manifest = tmp_path / "demo.json"
    write_manifest(manifest, MANIFEST)
    env_file = tmp_path / "launcher.env"
    monkeypatch.setenv("ENV_FILE", str(env_file))
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{database}")
    monkeypatch.setenv("ARTIFACT_DIR", str(operator / "artifacts"))
    monkeypatch.delenv("SYNTHETIC_DEMO_MANIFEST", raising=False)
    if from_dotenv:
        env_file.write_text(f"SYNTHETIC_DEMO_MANIFEST={manifest}\n", encoding="utf-8")
    else:
        monkeypatch.setenv("SYNTHETIC_DEMO_MANIFEST", str(manifest))
    with pytest.raises(SystemExit, match="SYNTHETIC_DEMO_MANIFEST requires --demo"):
        serve_main(["--no-worker"])
    assert database.read_bytes() == b"operator data"
    assert not (operator / "artifacts").exists()


def test_demo_refuses_existing_ordinary_data_without_reset(tmp_path, monkeypatch):
    from serve import main as serve_main

    operator = tmp_path / "operator"
    operator.mkdir()
    database = operator / "verdict.db"
    database.write_bytes(b"operator data")
    monkeypatch.setenv("ENV_FILE", str(tmp_path / "none.env"))
    with pytest.raises(SystemExit, match="not a dedicated demonstration workspace"):
        serve_main(["--demo", "--data", str(operator), "--no-worker"])
    assert database.read_bytes() == b"operator data"
    assert not (operator / "demo.json").exists()


# ----------------------------------------------------------------------------- browser-origin guard behind a proxy


def _origin_client(tmp_path: Path, public_origin: str | None) -> TestClient:
    settings = _settings(tmp_path, public_origin=public_origin)
    return TestClient(create_app(settings, Database(settings.database_url)), base_url="http://127.0.0.1:8100")


@pytest.mark.parametrize("origin,marker,expected", [
    ("https://verdict.example.test", "1", "passes"),        # the configured public origin
    ("http://127.0.0.1:8100", "1", "refused"),              # the internal address the proxy forwards to
    ("https://attacker.example", "1", "refused"),           # any other site
    ("https://verdict.example.test", None, "refused"),      # same origin but without the request marker
])
def test_browser_writes_answer_to_the_configured_public_origin(tmp_path, origin, marker, expected):
    client = _origin_client(tmp_path, "https://verdict.example.test")
    headers = {"Origin": origin, **({"X-Verdict-Request": marker} if marker else {})}
    response = client.post("/v1/session/login", headers=headers,
                           json={"tenant_id": "org-none", "subject": "nobody@example.com", "passphrase": "wrong-passphrase-123"})
    refused = response.status_code == 403 and response.json().get("code") == "BROWSER_ORIGIN_REQUIRED"
    assert refused is (expected == "refused"), response.text
    if expected == "passes":
        assert response.status_code == 401  # past the origin guard; the credentials themselves are refused


def test_without_a_public_origin_the_request_origin_still_governs(tmp_path):
    client = _origin_client(tmp_path, None)
    body = {"tenant_id": "org-none", "subject": "nobody@example.com", "passphrase": "wrong-passphrase-123"}
    same = client.post("/v1/session/login", headers={"Origin": "http://127.0.0.1:8100", "X-Verdict-Request": "1"}, json=body)
    other = client.post("/v1/session/login", headers={"Origin": "http://evil.example", "X-Verdict-Request": "1"}, json=body)
    assert same.status_code == 401
    assert other.status_code == 403 and other.json()["code"] == "BROWSER_ORIGIN_REQUIRED"


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def test_one_command_demo_seeds_four_blocked_cases_through_the_api(tmp_path):
    port = _free_port()
    base = f"http://127.0.0.1:{port}"
    env = {k: v for k, v in os.environ.items() if k not in ("PUBLIC_ORIGIN", "DATABASE_URL", "ARTIFACT_DIR")}
    env["ENV_FILE"] = str(tmp_path / "none.env")
    # The child's output must be drained: an unread pipe fills up (4 KiB on Windows) and the seeding
    # thread blocks in print(), so the server never reaches "ready".
    log_path = tmp_path / "demo-server.log"
    log = log_path.open("wb")
    server = subprocess.Popen([sys.executable, str(ROOT / "tools" / "serve.py"), "--demo", "--data", str(tmp_path / "demo"),
                               "--port", str(port)], cwd=str(ROOT), env=env, stdout=log, stderr=subprocess.STDOUT)
    try:
        workspace: dict = {}
        # The API starts before its worker has processed the four seeded cases.
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            try:
                workspace = json.load(urllib.request.urlopen(f"{base}/v1/demo/workspace", timeout=2))
                if workspace["status"] in ("ready", "failed"):
                    break
            except OSError:
                pass
            time.sleep(0.5)
        assert workspace.get("status") == "ready", (workspace.get("error"), log_path.read_text(errors="replace")[-3000:])
        assert [c["stage"] for c in workspace["cases"]] == ["examine", "evidence", "approval", "intake"]

        jar = http.cookiejar.CookieJar()
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
        headers = {"Content-Type": "application/json", "Origin": base, "X-Verdict-Request": "1"}
        approver = next(p for p in workspace["personas"] if p["role"] == "approver")
        login = {"tenant_id": workspace["tenant_id"], "subject": approver["subject"], "passphrase": approver["passphrase"]}
        opener.open(urllib.request.Request(f"{base}/v1/session/login", json.dumps(login).encode(), headers))

        def get(path: str) -> dict:
            return json.load(opener.open(urllib.request.Request(f"{base}{path}", headers=headers)))

        for case in workspace["cases"]:
            loan = get(f"/v1/loans/{case['loan_id']}")
            assert loan["external_ref"] == case["external_ref"]
            assert loan["release_allowed"] is False and loan["readiness"] != "READY_FOR_EXTERNAL_REVIEW"  # nothing is released
        approval = next(c for c in workspace["cases"] if c["stage"] == "approval")
        evaluations = get(f"/v1/loans/{approval['loan_id']}/evaluations")["items"]
        latest = get(f"/v1/evaluations/{evaluations[0]['evaluation_id']}")
        hazard = next(f for f in latest["findings"] if f["rule_id"] == "HAZARD_INSURANCE")
        assert hazard["status"] == "PASS"  # the second insurer's binder covers the principal
    finally:
        server.terminate()
        try:
            server.wait(timeout=15)
        except subprocess.TimeoutExpired:
            server.kill()
        log.close()
