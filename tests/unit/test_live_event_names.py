"""The case page only hears the events it names, so it must name every event the server sends."""

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def test_the_case_page_listens_for_every_event_the_server_sends():
    source = "\n".join(path.read_text() for path in sorted((ROOT / "src/mortgage").rglob("*.py")))
    sent = set(re.findall(r'events\.emit\([^"]*?event_type="([a-z_]+\.[a-z_]+)"', source))
    assert len(sent) > 15, sent
    heard = (ROOT / "frontend/shared/ws/live.js").read_text()
    assert {name for name in sent if f'"{name}"' not in heard} == set()
