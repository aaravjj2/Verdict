"""Unit tests for PDF active-content screening with hex-escaped names."""

from __future__ import annotations

import pytest

from mortgage.errors import Invalid
from mortgage.services.artifacts import screen


@pytest.mark.parametrize("payload", [
    b"%PDF-1.4\n/#4aavaScript 1 0 R",
    b"%PDF-1.4\n/#4A#61vaScript 1 0 R",
    b"%PDF-1.4\n/#4a#53 (alert)",
    b"%PDF-1.4\n/Open#41ction 2 0 R",
    b"%PDF-1.4\n/#4caunch << /F (cmd) >>",
    b"%PDF-1.4\n/#41#41 << >>",
    b"%PDF-1.4\n/#58FA 3 0 R",
    b"%PDF-1.4\n/#45mbeddedFile 4 0 R",
])
def test_pdf_screen_rejects_hex_escaped_active_content(payload):
    with pytest.raises(Invalid) as exc:
        screen(payload, "application/pdf", 1_000_000)
    assert exc.value.code == "ARTIFACT_ACTIVE_CONTENT"


def test_pdf_screen_allows_benign_hex_sequences():
    screen(b"%PDF-1.4\n1 0 obj << /Type /Catalog /Color (#ff00aa) >> endobj", "application/pdf", 1_000_000)


@pytest.mark.parametrize("payload", [b"/AA<< >>", b"/AA 3 0 R", b"/JS(x)", b"/OpenAction[1]", b"/EmbeddedFiles 2 0 R", b"/XFA"])
def test_pdf_screen_still_rejects_the_names_themselves(payload):
    with pytest.raises(Invalid):
        screen(b"%PDF-1.4\n<<" + payload, "application/pdf", 1_000_000)


def test_pdf_screen_allows_a_font_whose_name_begins_like_one():
    screen(b"%PDF-1.4\n<</BaseFont/AAAAAA+Tahoma/JSans 1>>", "application/pdf", 1_000_000)
