"""The Verdict dossier is the canonical introduction: / redirects to it, the legacy film stays served."""

from dataclasses import replace

from fastapi.testclient import TestClient

from mortgage.api.app import create_app


def test_homepage_redirects_to_the_dossier_and_the_legacy_film_stays_reachable(env):
    assert env.settings.frontend_home == "/dossier/"
    settings = replace(env.settings, serve_frontend=True)
    with TestClient(create_app(settings, env.db), raise_server_exceptions=True) as client:
        home = client.get("/", follow_redirects=False)
        assert home.status_code == 307 and home.headers["location"] == "/dossier/"
        assert client.get("/dossier/").status_code == 200
        assert client.get("/v3-performance/").status_code == 200


def test_static_assets_are_reused_when_unchanged_but_pages_and_api_are_never_stored(env):
    client = TestClient(create_app(replace(env.settings, serve_frontend=True), env.db))
    for path in ("/intro3d/vendor/three.module.min.js", "/fonts/inter-normal-400.woff2", "/product.css"):
        first = client.get(path)
        assert first.status_code == 200 and first.headers["cache-control"] == "no-cache", path
        again = client.get(path, headers={"If-None-Match": first.headers["etag"]})
        assert again.status_code == 304 and again.headers["cache-control"] == "no-cache" and not again.content
    # A page holding a person's screens must not come back from a cache after they sign out.
    for path in ("/", "/app.html", "/app.html?x=.js", "/healthz", "/v1/me", "/missing.js"):
        assert client.get(path).headers["cache-control"] == "no-store", path
