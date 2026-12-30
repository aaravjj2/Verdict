"""The /agent/ files as the hosted showcase serves them.

The checked-in files name the local partner sites. A hosted showcase either has its own partner sites
(TITLE_ORIGIN and INSURANCE_ORIGIN, both set) or has none, and then the agent must not offer them.
"""
from __future__ import annotations

import json
import re
from pathlib import Path
from tempfile import TemporaryDirectory

from .db import ROOT, Settings

INSURANCE, TITLE = "http://localhost:8082", "http://[::1]:8083"
FILES = ("agent-manifest.json", "verdict_closing_desk.network.json", "verdict_closing_desk.hocon")
PARTNER_COPY = re.compile(r'<p class="lede-copy">Ask what the insurer.*?</p>', re.DOTALL)
ASK_FIRST = " The agent can also ask other companies’ sites. It asks you first, every time."
SHARED_CASES = ('<p class="lede-copy">These are shared sample cases, the same for every visitor. '
                'What you change in your own workspace stays there and does not appear here.</p>')
# Wording that only makes sense with partner sites, and what replaces it. The HOCON source and the
# built network hold the same sentences, so one list serves both.
NO_PARTNERS = (
    (r"- For what the insurance or title company must send,[^\n\\]*",
     "- For what the insurance or title company must send, say that no partner site is connected to this page, "
     "and report the requested_fields of the stored tasks that evidence_reviewer returns."),
    (r"Partner tools ask another organization's site.*?do not guess its requirements\.", ""),
    (r" Its only outside contact is asking a partner site[^.]*\.", ""),
    (r"The public closing desk may ask these two simulated partner sites[^\"]*", "No partner site is connected to this page."),
    (r'"What would the insurance company need to send for a binder\?"\s*,?', ""),
    (r'"(?:http://localhost:8082|http://\[::1\]:8083)[^"]*"(?:\s*:\s*"[^"]*")?\s*,?', ""),
    (r",(\s*[\]}])", r"\1"),  # the comma left in front of a removed last item
)


def write_hosted_files(settings: Settings) -> tuple[TemporaryDirectory, Path]:
    """Write the files to a temporary directory that lies in front of frontend/ while the server runs."""
    holder = TemporaryDirectory(prefix="verdict-hosted-")
    source, target = ROOT / "frontend" / "agent", Path(holder.name) / "agent"
    target.mkdir()
    partners = bool(settings.insurance_origin and settings.title_origin)
    for name in FILES:
        text = (source / name).read_text(encoding="utf-8")
        if partners:
            text = text.replace(INSURANCE, settings.insurance_origin).replace(TITLE, settings.title_origin)
        else:
            for pattern, replacement in NO_PARTNERS:
                text = re.sub(pattern, replacement, text, flags=re.DOTALL)
        if name.endswith(".json"):
            json.loads(text)  # a broken edit stops the server at start, not the visitor's page
        (target / name).write_text(text, encoding="utf-8", newline="\n")
    page = (source / "index.html").read_text(encoding="utf-8")
    page = PARTNER_COPY.sub(lambda m: (m.group() + "\n      " if partners else "") + SHARED_CASES, page)
    if not partners:
        page = page.replace(ASK_FIRST, "")
    (target / "index.html").write_text(page, encoding="utf-8", newline="\n")
    return holder, Path(holder.name)
