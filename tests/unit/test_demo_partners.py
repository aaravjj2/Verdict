"""The simulated partner sites that `tools/serve.py --demo` starts by itself."""
from __future__ import annotations

import socket
import sys
from pathlib import Path

import httpx
import pytest
from starlette.testclient import TestClient

from mortgage.db import ROOT

sys.path.insert(0, str(ROOT / "tools"))
import serve  # noqa: E402
import serve_peers  # noqa: E402

SETTINGS = ("INSURANCE_ORIGIN", "TITLE_ORIGIN", "FRONTEND_OVERLAY_DIR")


@pytest.fixture
def no_partner_settings(monkeypatch):
    for name in SETTINGS:
        monkeypatch.delenv(name, raising=False)


def test_only_the_files_agents_read_are_open_to_other_sites():
    site = TestClient(serve_peers.PartnerSite(ROOT / "peers" / "hazard_insurance"))
    manifest = site.get("/agent-manifest.json")
    assert manifest.status_code == 200 and manifest.headers["access-control-allow-origin"] == "*"
    page = site.get("/")
    assert page.status_code == 200 and "access-control-allow-origin" not in page.headers
    assert page.headers["x-content-type-options"] == "nosniff" and page.headers["cache-control"] == "no-store"
    assert "content-security-policy" in site.get("/runtime/sandbox-worker.js").headers
    assert site.get("/%2e%2e/title_escrow/agent-manifest.json").status_code == 404


@pytest.mark.parametrize("name", SETTINGS)
def test_partner_sites_the_operator_named_are_left_alone(monkeypatch, no_partner_settings, name):
    monkeypatch.setenv(name, "https://partner.example.com")
    monkeypatch.setattr(serve_peers, "start_for", lambda origin: pytest.fail("started its own partners"))
    assert serve.start_demo_partners("http://127.0.0.1:8100") is None


def test_the_demo_still_starts_when_partners_cannot(monkeypatch, no_partner_settings, capsys):
    def no_ipv6(origin):
        raise OSError("no IPv6")
    monkeypatch.setattr(serve_peers, "start_for", no_ipv6)
    assert serve.start_demo_partners("http://127.0.0.1:8100") is None
    assert serve.start_demo_partners("http://localhost:8100") is None
    assert "not started: no IPv6" in capsys.readouterr().err


def test_partners_name_the_lender_they_were_started_for():
    try:
        socket.create_server(("::1", 0), family=socket.AF_INET6).close()
    except OSError:
        pytest.skip("this machine has no IPv6 loopback")
    holder, env = serve_peers.start_for("http://127.0.0.1:8123")
    try:
        assert set(env) == set(SETTINGS)
        for name in ("INSURANCE_ORIGIN", "TITLE_ORIGIN"):
            writer = httpx.get(f"{env[name]}/bridge/write-window.js", trust_env=False)
            assert writer.status_code == 200 and "http://127.0.0.1:8123" in writer.text and ":8010" not in writer.text
            reader = httpx.get(f"{env[name]}/bridge/bridge-actions.js", trust_env=False)
            assert reader.status_code == 200 and '["*"]' in reader.text and ":8010" not in reader.text
        lender = Path(env["FRONTEND_OVERLAY_DIR"])
        text = "".join(p.read_text() for p in lender.rglob("*.json"))
        assert env["INSURANCE_ORIGIN"] in text and env["TITLE_ORIGIN"] in text
    finally:
        holder.cleanup()
