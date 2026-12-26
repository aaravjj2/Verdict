"""The hosted /agent/ page names only sites that this deployment really has."""
from __future__ import annotations

import json
import re

import pytest
from fastapi.testclient import TestClient

from mortgage.api.app import create_app
from mortgage.db import Database, Settings

FILES = ("agent-manifest.json", "verdict_closing_desk.network.json", "verdict_closing_desk.hocon")
LOCAL = re.compile(r"localhost|127\.0\.0\.1|\[::1\]")


@pytest.fixture
def hosted(tmp_path):
    def build(**origins) -> TestClient:
        settings = Settings(database_url=f"sqlite:///{tmp_path / 'hosted.db'}", artifact_dir=tmp_path / "artifacts",
                            demo_mode=False, showcase_mode=True, serve_frontend=True,
                            public_origin="https://demo.example.com", trusted_hosts=("testserver",),
                            view_url_secret=b"showcase-test-secret-0123456789abcdef", **origins)
        return TestClient(create_app(settings, Database(settings.database_url)))
    return build


def test_without_partner_sites_the_agent_offers_none(hosted):
    client = hosted()
    texts = {name: client.get(f"/agent/{name}").text for name in FILES}
    for name, text in texts.items():
        assert not LOCAL.search(text), name
        assert "hazard_insurance_desk" not in text and "title_escrow_desk" not in text, name
        assert "need to send for a binder" not in text, name
    assert json.loads(texts["agent-manifest.json"])["allowed_peers"] == []
    desk = json.loads(texts["verdict_closing_desk.network.json"])["tools"][0]
    assert desk["tools"] == ["website_get_case_status", "website_check_closing_bill", "evidence_reviewer", "controls_reviewer"]
    assert "no partner site is connected" in desk["instructions"]
    page = client.get("/agent/").text
    assert "Harborline" not in page and "shared sample cases" in page
    assert client.head("/agent/agent-manifest.json").headers["access-control-allow-origin"] == "*"


def test_configured_partner_sites_replace_the_local_ones(hosted):
    client = hosted(insurance_origin="https://insurer.example.org", title_origin="https://title.example.net")
    for name in FILES:
        text = client.get(f"/agent/{name}").text
        assert not LOCAL.search(text) and "https://insurer.example.org" in text and "https://title.example.net" in text
    desk = json.loads(client.get("/agent/verdict_closing_desk.network.json").text)["tools"][0]
    assert desk["tools"][-2:] == ["https://insurer.example.org/hazard_insurance_desk", "https://title.example.net/title_escrow_desk"]
    page = client.get("/agent/").text
    assert "Harborline" in page and "shared sample cases" in page


def test_a_hosted_visitor_lands_where_the_agent_and_the_introduction_are_linked(monkeypatch):
    for name, value in {"SHOWCASE_MODE": "true", "DEMO_MODE": "false", "SERVE_FRONTEND": "true", "STATIC_DEMO_TOKENS": "false",
                        "DATABASE_URL": "sqlite://", "VIEW_URL_SECRET": "x" * 40}.items():
        monkeypatch.setenv(name, value)
    monkeypatch.delenv("FRONTEND_HOME", raising=False)
    settings = Settings.from_env()
    client = TestClient(create_app(settings, Database(settings.database_url)))
    page = client.get("/")
    assert page.url.path == "/" and 'href="agent/"' in page.text and 'href="intro3d/"' in page.text
    assert not LOCAL.search(client.get("/dossier/").text)
