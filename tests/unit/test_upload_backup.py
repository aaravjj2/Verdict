"""`tools/upload_backup.py` must not store a dump that stopped half way as if it were a backup."""
from __future__ import annotations

import gzip
import io
import sys
from types import SimpleNamespace

import pytest

from mortgage.db import ROOT

sys.path.insert(0, str(ROOT / "tools"))
import upload_backup  # noqa: E402

DUMP = b"CREATE TABLE t (x int);\n" * 500 + b"--\n-- PostgreSQL database dump complete\n--\n\n"


def run(monkeypatch, data: bytes) -> list[bytes]:
    stored: list[bytes] = []
    pages = SimpleNamespace(paginate=lambda **_: [])
    client = SimpleNamespace(put_object=lambda **kw: stored.append(kw["Body"]), get_paginator=lambda _: pages)
    monkeypatch.setitem(sys.modules, "boto3", SimpleNamespace(client=lambda *_, **__: client))
    monkeypatch.setattr(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(data)))
    monkeypatch.setattr(sys, "argv", ["upload_backup.py", "--store", "s3://bucket/prefix"])
    upload_backup.main()
    return stored


def test_a_complete_dump_is_stored(monkeypatch):
    data = gzip.compress(DUMP)
    assert run(monkeypatch, data) == [data]


@pytest.mark.parametrize("data", [b"", gzip.compress(b""), gzip.compress(DUMP[:-60]), gzip.compress(DUMP)[:-30]],
                         ids=["nothing", "empty dump", "pg_dump stopped", "gzip stopped"])
def test_an_unfinished_dump_is_refused(monkeypatch, data):
    with pytest.raises(SystemExit, match="refusing"):
        run(monkeypatch, data)
