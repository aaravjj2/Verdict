"""Text is sent compressed; the live event stream never is, because a compressor would hold events back."""

from __future__ import annotations

from tests.conftest import AUDITOR


def test_text_is_compressed_and_the_event_stream_is_not(env):
    gz = {"Accept-Encoding": "gzip"}
    page = env.client.get("/openapi.json", headers=gz)
    assert page.headers["content-encoding"] == "gzip" and "accept-encoding" in page.headers["vary"].lower()
    assert "content-encoding" not in env.client.get("/openapi.json", headers={"Accept-Encoding": "identity"}).headers
    stream = env.client.get("/v1/loans/loan-demo-001/events?wait=0", headers={**AUDITOR, **gz})
    assert stream.status_code == 200 and stream.headers["content-type"].startswith("text/event-stream")
    assert "content-encoding" not in stream.headers
