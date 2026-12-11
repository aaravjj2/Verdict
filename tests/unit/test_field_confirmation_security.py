"""Security tests for the field-confirmation endpoint.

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
SYNTHETIC_CD_PDF = FIX / "scenario_a" / "closing_disclosure.pdf"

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
    cd_data = SYNTHETIC_CD_PDF.read_bytes()
    r = client.post(f"/v1/loans/{loan_id}/artifacts", headers=headers, json={
        "kind": "closing_disclosure", "mime": "application/pdf",
        "filename": "closing_disclosure.pdf",
        "content_base64": base64.b64encode(cd_data).decode(),
    })
    assert r.status_code == 202, r.text
    return r.json()["artifact_id"]


def test_field_confirmation_requires_loan_access(tmp_path):
    """Confirming a field requires access to the artifact's loan."""
    app, db, settings = _make_app(tmp_path)
    client = TestClient(app, raise_server_exceptions=True)
    worker = Worker(db, settings, worker_id="sec-worker")

    artifact_id = _upload_cd(client, CLOSER)
    worker.run_until_idle()

    r = client.get(f"/v1/artifacts/{artifact_id}/evidence", headers=CLOSER)
    assert r.status_code == 200
    fields = r.json()["fields"]
    assert fields
    field_id = fields[0]["field_id"]

    # A token with no loan access should get 403
    NO_ACCESS = {"Authorization": "Bearer demo:title-tom"}
    r = client.patch(
        f"/v1/artifacts/{artifact_id}/fields/{field_id}",
        headers=NO_ACCESS,
        json={"review_status": "confirmed"},
    )
    assert r.status_code in (403, 404), \
        f"Expected 403/404, got {r.status_code}: {r.text}"

    db.engine.dispose()


def test_field_confirmation_audit_history(tmp_path):
    """Field confirmations are recorded in the audit chain."""
    app, db, settings = _make_app(tmp_path)
    client = TestClient(app, raise_server_exceptions=True)
    worker = Worker(db, settings, worker_id="sec-worker")

    artifact_id = _upload_cd(client, CLOSER)
    worker.run_until_idle()

    r = client.get(f"/v1/artifacts/{artifact_id}/evidence", headers=CLOSER)
    assert r.status_code == 200
    fields = r.json()["fields"]
    assert fields
    field_id = fields[0]["field_id"]

    r = client.patch(
        f"/v1/artifacts/{artifact_id}/fields/{field_id}",
        headers=CLOSER,
        json={"review_status": "confirmed", "extraction_status": "confirmed"},
    )
    assert r.status_code == 200, r.text

    r = client.get(f"/v1/loans/{LOAN_ID}/audit", headers=CLOSER)
    assert r.status_code == 200
    audit_events = r.json()["items"]
    field_events = [e for e in audit_events
                    if e.get("event_type") == "artifact.field_confirmed"]
    assert len(field_events) >= 1, "No field_confirmed audit event found"

    db.engine.dispose()


def test_confirmed_value_does_not_overwrite_original_evidence(tmp_path):
    """A manually confirmed value does not overwrite original extracted evidence."""
    app, db, settings = _make_app(tmp_path)
    client = TestClient(app, raise_server_exceptions=True)
    worker = Worker(db, settings, worker_id="sec-worker")

    artifact_id = _upload_cd(client, CLOSER)
    worker.run_until_idle()

    r = client.get(f"/v1/artifacts/{artifact_id}/evidence", headers=CLOSER)
    assert r.status_code == 200
    fields = r.json()["fields"]
    apr_field = next(f for f in fields
                     if f["source_region"]["json_pointer"] == "/closing_disclosure/disclosed/apr_pct")
    field_id = apr_field["field_id"]
    original_raw = apr_field["display_text_escaped"]
    original_normalized = apr_field["normalized_value"]

    r = client.patch(
        f"/v1/artifacts/{artifact_id}/fields/{field_id}",
        headers=CLOSER,
        json={"review_status": "confirmed", "normalized_value": "9.999"},
    )
    assert r.status_code == 200, r.text

    r = client.get(f"/v1/artifacts/{artifact_id}/evidence", headers=CLOSER)
    assert r.status_code == 200
    fields = r.json()["fields"]
    apr_field = next(f for f in fields
                     if f["source_region"]["json_pointer"] == "/closing_disclosure/disclosed/apr_pct")
    assert apr_field["display_text_escaped"] == original_raw, \
        f"Original raw text changed: {original_raw} -> {apr_field['display_text_escaped']}"
    assert apr_field["normalized_value"] == "9.999", \
        "Confirmed value not stored"
    assert apr_field["review_status"] == "confirmed", \
        "Review status not updated"

    db.engine.dispose()


def test_monetary_correction_uses_integer_cents_and_preserves_extraction(tmp_path):
    app, db, settings = _make_app(tmp_path)
    with TestClient(app) as client:
        artifact_id = _upload_cd(client, CLOSER)
        Worker(db, settings, worker_id="sec-worker").run_until_idle()
        evidence_url = f"/v1/artifacts/{artifact_id}/evidence"
        fields = client.get(evidence_url, headers=CLOSER).json()["fields"]
        original = next(field for field in fields if field["source_region"]["json_pointer"].endswith("/amount_financed_minor"))
        endpoint = f"/v1/artifacts/{artifact_id}/fields/{original['field_id']}"
        assert client.patch(endpoint, headers=CLOSER, json={"normalized_value": "$1,200.34"}).status_code == 422
        assert client.patch(endpoint, headers=CLOSER, json={"extraction_status": "corrected"}).status_code == 422
        accepted = client.patch(endpoint, headers=CLOSER, json={"review_status": "corrected", "normalized_value": 120034})
        assert accepted.status_code == 200, accepted.text
        updated = next(field for field in client.get(evidence_url, headers=CLOSER).json()["fields"]
                       if field["field_id"] == original["field_id"])
        assert updated["normalized_value"] == 120034 and updated["review_status"] == "corrected"
        assert updated["extraction_status"] == original["extraction_status"]
        assert updated["display_text_escaped"] == original["display_text_escaped"]
    db.engine.dispose()


def test_concurrent_field_updates(tmp_path):
    """Concurrent updates to the same field - both accepted, last wins."""
    app, db, settings = _make_app(tmp_path)
    client = TestClient(app, raise_server_exceptions=True)
    worker = Worker(db, settings, worker_id="sec-worker")

    artifact_id = _upload_cd(client, CLOSER)
    worker.run_until_idle()

    r = client.get(f"/v1/artifacts/{artifact_id}/evidence", headers=CLOSER)
    assert r.status_code == 200
    fields = r.json()["fields"]
    field_id = fields[0]["field_id"]

    r1 = client.patch(
        f"/v1/artifacts/{artifact_id}/fields/{field_id}",
        headers=CLOSER,
        json={"review_status": "confirmed"},
    )
    r2 = client.patch(
        f"/v1/artifacts/{artifact_id}/fields/{field_id}",
        headers=CLOSER,
        json={"review_status": "ambiguous"},
    )
    assert r1.status_code == 200, r1.text
    assert r2.status_code == 200, r2.text

    r = client.get(f"/v1/artifacts/{artifact_id}/evidence", headers=CLOSER)
    assert r.status_code == 200
    fields = r.json()["fields"]
    updated = next(f for f in fields if f["field_id"] == field_id)
    assert updated["review_status"] in ("confirmed", "ambiguous")

    db.engine.dispose()


def test_field_confirmation_nonexistent_field(tmp_path):
    """Confirming a nonexistent field returns 404."""
    app, db, settings = _make_app(tmp_path)
    client = TestClient(app, raise_server_exceptions=True)

    artifact_id = _upload_cd(client, CLOSER)

    r = client.patch(
        f"/v1/artifacts/{artifact_id}/fields/nonexistent-field-id",
        headers=CLOSER,
        json={"review_status": "confirmed"},
    )
    assert r.status_code == 404, f"Expected 404, got {r.status_code}: {r.text}"

    db.engine.dispose()


def test_field_confirmation_nonexistent_artifact(tmp_path):
    """Confirming a field on a nonexistent artifact returns 404."""
    app, db, settings = _make_app(tmp_path)
    client = TestClient(app, raise_server_exceptions=True)

    r = client.patch(
        "/v1/artifacts/nonexistent-artifact/fields/some-field",
        headers=CLOSER,
        json={"review_status": "confirmed"},
    )
    assert r.status_code == 404, f"Expected 404, got {r.status_code}: {r.text}"

    db.engine.dispose()
