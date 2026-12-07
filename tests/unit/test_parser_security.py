"""Security tests for the standard PDF parser fallback.

Verifies that the parser fallback cannot bypass existing document security checks.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from mortgage.services.standard_disclosure import parse


def test_corrupt_pdf_rejected():
    """A corrupt/truncated PDF is rejected."""
    result = parse(b"%PDF-1.4\ntruncated corrupt content without proper structure")
    assert "document" not in result
    assert "reason" in result


def test_non_disclosure_pdf_rejected():
    """A PDF that is not a LE/CD is rejected."""
    from pypdf import PdfWriter
    from pypdf.generic import DecodedStreamObject
    import tempfile

    writer = PdfWriter()
    page = writer.add_blank_page(width=612, height=792)
    stream = DecodedStreamObject()
    stream.set_data(b"BT /F1 12 Tf 32 700 Td (Hello World, this is not a disclosure) Tj T* ET")
    page.replace_contents(stream)
    with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
        tmp_path = Path(tmp.name)
        writer.write(tmp.name)
        data = tmp_path.read_bytes()
    tmp_path.unlink(missing_ok=True)

    result = parse(data)
    assert "document" not in result
    assert "reason" in result


def test_oversized_pdf_rejected():
    """A PDF exceeding size limits is rejected."""
    large_data = b"%PDF-1.4\n" + b"x" * (1_000_001)
    result = parse(large_data)
    assert "document" not in result
    assert "reason" in result


def test_empty_input_rejected():
    """Empty input is rejected."""
    result = parse(b"")
    assert "document" not in result
    assert "reason" in result
