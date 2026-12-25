"""Unit tests for errorNotice 409 handling in frontend/shared/ws/core.js."""

from __future__ import annotations

import json
import shutil
import subprocess

import pytest

from mortgage.db import ROOT


def _extract_js_block(src: str, start_marker: str, end_marker: str) -> str:
    start = src.index(start_marker)
    end = src.index(end_marker, start) + len(end_marker)
    return src[start:end].removeprefix("export ")


def test_error_notice_409_shows_server_message_for_non_version_conflicts():
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is not installed")
    src = (ROOT / "frontend" / "shared" / "ws" / "core.js").read_text(encoding="utf-8")
    esc_fn = _extract_js_block(src, "export const esc = ", "}[ch]));")
    notice_fn = _extract_js_block(src, "export function notice(", "\n}")
    error_notice_fn = _extract_js_block(src, "export function errorNotice(", "\n}")
    script = f"""
{esc_fn}
{notice_fn}
{error_notice_fn}
const out = {{
  duplicate: errorNotice({{ status: 409, code: "LOAN_REF_EXISTS", message: "a loan with this reference already exists" }}),
  staleVersion: errorNotice({{ status: 409, code: "STALE_VERSION", message: "loan version changed" }}),
  proposalStale: errorNotice({{ status: 409, code: "PROPOSAL_STALE", message: "proposal is stale" }}),
  concurrentWrite: errorNotice({{ status: 409, code: "CONCURRENT_WRITE", message: "draft changed" }}),
  escaped: errorNotice({{ status: 409, code: "DRAFT_LOCKED", message: "<script>bad</script>" }}),
  noCode: errorNotice({{ status: 409, message: "conflict detail" }}),
}};
console.log(JSON.stringify(out));
"""
    proc = subprocess.run([node, "-e", script], capture_output=True, text=True, check=True)
    out = json.loads(proc.stdout)

    assert "The case moved while you were working" not in out["duplicate"]
    assert "a loan with this reference already exists" in out["duplicate"]

    for key in ("staleVersion", "proposalStale", "concurrentWrite"):
        assert "The case moved while you were working" in out[key]

    assert "The case moved while you were working" not in out["escaped"]
    assert "&lt;script&gt;bad&lt;/script&gt;" in out["escaped"]
    assert "<script>" not in out["escaped"]

    assert "The case moved while you were working" not in out["noCode"]
    assert "conflict detail" in out["noCode"]
