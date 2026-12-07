"""Security tests for document comparison.

Uses pre-seeded loan-demo-001 from seed_run("default").
"""

from __future__ import annotations

import base64
import json
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from mortgage.api.app import create_app
from mortgage.db import Database, Settings
from mortgage.seed import seed_run
from mortgage.worker.main import Worker

FIX = Path(__file__).resolve().parents[2] / "fixtures" / "synthetic"
CFPB_CD = Path(__file__).resolve().parents[2] / "benchmark" / "source-documents" / "cfpb" / "cd_fixed_rate_sample.pdf"

LOAN_ID = "loan-demo-001"
CLOSER = {"Authorization": "Bearer demo:closer-ana"}
def _make_app(tmp_path):
    settings = Settings(
        database_url=f"sqlite:///{tmp_path / 'test.db'}",
        artifact_dir=tmp_path / "artifacts",
        demo_mode=True,
        view_url_secret=b"test-secret",
        rate_limit_per_minute=10_000,
    )
    db = Database(settings.database_url)
    db.migrate()
    app = create_app(settings, db)
    seed_run(db, settings, "default")
    return app, db, settings


def _upload_cd(client, headers, loan_id=LOAN_ID):
    cd_data = CFPB_CD.read_bytes()
    r = client.post(f"/v1/loans/{loan_id}/artifacts", headers=headers, json={
        "kind": "closing_disclosure", "mime": "application/pdf",
        "filename": "cd.pdf",
        "content_base64": base64.b64encode(cd_data).decode(),
    })
    assert r.status_code == 202, r.text
    return r.json()["artifact_id"]


def test_comparison_requires_loan_access(tmp_path):
    """Comparing documents requires access to the loan."""
    app, db, settings = _make_app(tmp_path)
    client = TestClient(app, raise_server_exceptions=True)
    worker = Worker(db, settings, worker_id="cmp-worker")

    artifact_id = _upload_cd(client, CLOSER)
    worker.run_until_idle()

    # A token with no loan access should get 403
    NO_ACCESS = {"Authorization": "Bearer demo:title-tom"}
    r = client.get(
        f"/v1/loans/{LOAN_ID}/documents/compare",
        headers=NO_ACCESS,
        params={"artifact1": artifact_id, "artifact2": artifact_id},
    )
    assert r.status_code in (403, 404), \
        f"Expected 403/404, got {r.status_code}: {r.text}"

    db.engine.dispose()


def test_comparison_returns_empty_for_nonexistent_artifacts(tmp_path):
    """Comparison with nonexistent artifact IDs returns empty/error."""
    app, db, settings = _make_app(tmp_path)
    client = TestClient(app, raise_server_exceptions=True)

    r = client.get(
        f"/v1/loans/{LOAN_ID}/documents/compare",
        headers=CLOSER,
        params={"artifact1": "nonexistent-1", "artifact2": "nonexistent-2"},
    )
    assert r.status_code in (200, 400, 404), \
        f"Unexpected status: {r.status_code}: {r.text}"

    db.engine.dispose()


def test_comparison_same_loan_same_artifact(tmp_path):
    """Comparison of the same artifact with itself returns no changes."""
    app, db, settings = _make_app(tmp_path)
    client = TestClient(app, raise_server_exceptions=True)
    worker = Worker(db, settings, worker_id="cmp-worker2")

    artifact_id = _upload_cd(client, CLOSER)
    worker.run_until_idle()

    r = client.get(
        f"/v1/loans/{LOAN_ID}/documents/compare",
        headers=CLOSER,
        params={"artifact1": artifact_id, "artifact2": artifact_id},
    )
    assert r.status_code == 200, r.text
    result = r.json()
    assert result["summary"]["added"] == 0
    assert result["summary"]["removed"] == 0
    assert result["summary"]["changed"] == 0

    db.engine.dispose()
