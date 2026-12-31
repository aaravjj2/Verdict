"""Faults in what a case keeps: older answers, a way back from an unreadable upload, refusals and readiness."""

import base64
import copy
import json
import shutil
from datetime import timedelta

import pytest
from sqlalchemy.exc import IntegrityError

from mortgage import db as database
from mortgage.db import ROOT, all_rows, clock, execute
from tests.conftest import APPROVER, CLOSER, FIX, INSURER, TITLE
from tests.integration.test_comparison_case import create, workspace  # noqa: F401
from tests.integration.test_scenarios import correction_ops, load_cd

L = "/v1/loans/loan-demo-001"
CD = json.loads((FIX / "scenario_a" / "closing_disclosure.json").read_text())
SCAN = (ROOT / "benchmark" / "variants" / "cd_scanned_image_01.pdf").read_bytes()


def send(env, obj=None, *, data=None, mime="application/json", ingest=True):
    data = data if data is not None else json.dumps(obj).encode()
    r = env.client.post(L + "/artifacts", headers=CLOSER, json={"kind": "closing_disclosure", "mime": mime, "filename": "cd",
                                                                "content_base64": base64.b64encode(data).decode()})
    assert r.status_code == 202, r.text
    if ingest:
        env.worker.run_until_idle()
    return r.json()


def revision(fee, rev=2):
    document = copy.deepcopy(CD)
    cd = document["closing_disclosure"]
    cd.update(revision=rev, issued_on="2026-12-01")
    next(f for f in cd["fees"] if f["fee_key"] == "title_settlement_fee")["amount_minor"] = fee
    return document


def item(env, artifact_id):
    return next(i for i in env.client.get(L + "/artifacts", headers=CLOSER).json()["items"] if i["artifact_id"] == artifact_id)


def request_task(env, **body):
    r = env.client.post(L + "/tasks", headers=CLOSER, json=body)
    assert r.status_code == 201, r.text
    return r.json()["task_id"]


def test_a_newer_disclosure_ends_older_fee_answers_and_keeps_the_binder(env):
    load_cd(env)
    binder = request_task(env, kind="INSURANCE_BINDER", assignee_principal_id="insurer-ivy")
    r = env.client.post(f"/v1/tasks/{binder}/submissions", headers=INSURER, json={"fields": {
        "binder_status": "BOUND", "coverage_amount_minor": 45000000, "effective_date": "2026-11-01"}})
    assert r.status_code == 201, r.text
    env.worker.run_until_idle()
    title = request_task(env, kind="TITLE_FEE_REVISION", assignee_principal_id="title-tom")
    r = env.client.post(f"/v1/tasks/{title}/submissions", headers=TITLE,
                        json={"fields": {"fee_key": "title_settlement_fee", "amount_minor": 80000}})
    assert r.status_code == 201, r.text
    env.worker.run_until_idle()
    before = env.loan("loan-demo-001")["snapshot"]["evidence"]
    assert before["fee_revisions"] and before["insurance"]

    send(env, revision(60000))
    evidence = env.loan("loan-demo-001")["snapshot"]["evidence"]
    assert not evidence.get("fee_revisions") and evidence["insurance"] == before["insurance"]
    ops = env.client.get(L + "/correction-preview", headers=CLOSER).json().get("suggested_ops", [])
    assert not [o for o in ops if o["op"] == "set_fee_amount"], ops
    with env.db.read() as conn:
        assert len(all_rows(conn, "SELECT submission_id FROM task_submission")) == 2


def test_the_accepted_file_sent_again_sets_aside_an_unreadable_upload(env):
    first = send(env, CD)
    scan = send(env, data=SCAN, mime="application/pdf")["artifact_id"]
    assert env.loan("loan-demo-001")["readiness_reason"] == "REQUIRED_DISCLOSURE_UNRESOLVED"

    again = send(env, CD)
    assert again["duplicate"] is True and again["artifact_id"] == first["artifact_id"] and again["set_aside"] == [scan]
    assert item(env, scan)["state"] == "REJECTED"
    assert item(env, scan)["reason"].endswith("set aside: the accepted Closing Disclosure was sent again")
    loan = env.loan("loan-demo-001")
    assert loan["readiness_reason"] != "REQUIRED_DISCLOSURE_UNRESOLVED" and loan["latest_evaluation_id"]
    events = env.client.get(L + "/audit", headers=CLOSER).json()["items"]
    assert [e for e in events if e["event_type"] == "artifact.set_aside"]


def test_a_check_skipped_during_the_hold_runs_once_the_hold_is_lifted(env):
    send(env, CD, ingest=False)
    env.worker.run_job(env.worker.claim())  # applied; its check is still queued when the scan arrives
    send(env, data=SCAN, mime="application/pdf")
    send(env, CD)
    assert env.loan("loan-demo-001")["latest_evaluation_id"]


def test_an_older_file_or_an_upload_still_being_read_lifts_nothing(env):
    send(env, CD)
    send(env, revision(60000))
    scan = send(env, data=SCAN, mime="application/pdf")["artifact_id"]
    assert "set_aside" not in send(env, CD)  # revision 1 is superseded
    assert item(env, scan)["state"] == "EVIDENCE_ONLY"
    unread = send(env, data=SCAN + b"\n% another copy", mime="application/pdf", ingest=False)["artifact_id"]
    assert send(env, revision(60000), ingest=False)["set_aside"] == [scan]
    assert item(env, unread)["state"] == "QUARANTINED"
    assert env.loan("loan-demo-001")["readiness_reason"] == "REQUIRED_DISCLOSURE_UNRESOLVED"


def test_a_json_disclosure_without_its_section_is_refused_with_a_reason(env):
    send(env, CD)
    document = copy.deepcopy(CD)
    document["closingDisclosure"] = document.pop("closing_disclosure")
    refused = item(env, send(env, document)["artifact_id"])
    assert refused["state"] == "REJECTED" and '"closing_disclosure"' in refused["reason"]
    assert env.loan("loan-demo-001")["readiness_reason"] != "REQUIRED_DISCLOSURE_UNRESOLVED"
    estimate = {**{k: v for k, v in CD.items() if k != "closing_disclosure"}, "artifact_kind": "loan_estimate"}
    r = env.client.post(L + "/artifacts", headers=CLOSER, json={"kind": "loan_estimate", "mime": "application/json",
                        "filename": "le.json", "content_base64": base64.b64encode(json.dumps(estimate).encode()).decode()})
    env.worker.run_until_idle()
    assert item(env, r.json()["artifact_id"])["state"] == "REJECTED"


def test_a_closing_date_without_rules_is_refused_at_create_and_edit(workspace):  # noqa: F811
    env, who = workspace
    terms = {"closing_date": "2025-12-31", "principal_minor": 40000000, "note_rate_pct": "6.500",
             "payment_minor": 252853, "term_months": 360}
    r = create(env, who, "SYN-OLD-1", terms=terms)
    assert r.status_code == 422 and r.json()["code"] == "CLOSING_DATE_UNSUPPORTED", r.text
    assert "2026-01-01" in r.json()["message"]
    draft = create(env, who, "SYN-NEW-1").json()
    r = env.client.patch(f"/v1/loans/{draft['loan_id']}", headers={**who["closer"], "Idempotency-Key": "edit"},
                         json={"expected_version": 1, "terms": terms})
    assert r.status_code == 422, r.text
    assert create(env, who, "SYN-CMP-1", terms=terms, purpose="COMPARISON").status_code == 201


def ready_case(env):
    ev = load_cd(env)
    env.decide(env.propose("loan-demo-001", correction_ops(ev)), key="correct")
    env.worker.run_until_idle()
    env.decide(env.propose("loan-demo-001", [], "READY_FOR_EXTERNAL_REVIEW"), key="ready")
    assert env.loan("loan-demo-001")["readiness"] == "READY_FOR_EXTERNAL_REVIEW"


def test_a_case_is_made_ready_once(env):
    ev = load_cd(env)
    env.decide(env.propose("loan-demo-001", correction_ops(ev)), key="correct")
    env.worker.run_until_idle()
    first = env.propose("loan-demo-001", [], "READY_FOR_EXTERNAL_REVIEW")
    with env.db.tx() as conn:  # as if a second closer had sent the first one
        execute(conn, "UPDATE proposal SET created_by = 'another-closer' WHERE proposal_id = :p", p=first["proposal_id"])
    second = env.propose("loan-demo-001", [], "READY_FOR_EXTERNAL_REVIEW")
    correction = env.propose("loan-demo-001", [{"op": "set_cure_credit", "amount_minor": env.loan("loan-demo-001")["snapshot"]["cure_credit_minor"] + 100}])
    env.decide(first, key="ready")
    assert env.client.get(f"/v1/proposals/{correction['proposal_id']}", headers=APPROVER).json()["status"] == "PENDING_REVIEW"
    assert env.decide(second, key="again", expect=409)["code"] == "PROPOSAL_NOT_PENDING"
    waiting = env.client.get("/v1/approvals", headers=APPROVER).json()["items"]
    assert not [item for item in waiting if item["proposal_id"] == second["proposal_id"] and item["status"] == "PENDING_REVIEW"]
    assert env.propose("loan-demo-001", [], "READY_FOR_EXTERNAL_REVIEW", expect=409)["code"] == "ALREADY_READY"


def last_check_audit(env):
    events = env.client.get(L + "/audit", headers=CLOSER).json()["items"]
    return [e for e in events if e["event_type"] == "evaluation.completed"][-1]["details"]


def test_a_later_day_check_keeps_readiness_and_a_held_one_says_it_withdrew_it(env):
    ready_case(env)
    clock.offset = timedelta(days=1)
    assert env.evaluate("loan-demo-001")["status"] == "REVIEW_READY"
    assert env.loan("loan-demo-001")["readiness"] == "READY_FOR_EXTERNAL_REVIEW"

    version = env.loan("loan-demo-001")["version"]
    r = env.client.post(L + "/evaluations", headers=CLOSER, json={"expected_version": version, "rule_pack_id": "no-such-pack"})
    assert r.status_code == 200 and r.json()["status"] == "HELD", r.text
    assert env.loan("loan-demo-001")["readiness"] == "HELD"
    assert last_check_audit(env)["withdrew_readiness"] is True


def test_a_file_refused_under_the_wrong_type_can_be_sent_again_under_the_right_one(env):
    data = base64.b64encode(json.dumps(CD).encode()).decode()

    def upload(kind):
        r = env.client.post(L + "/artifacts", headers=CLOSER,
                            json={"kind": kind, "mime": "application/json", "filename": "cd", "content_base64": data})
        assert r.status_code == 202, r.text
        env.worker.run_until_idle()
        return r.json()

    wrong = upload("loan_estimate")
    refused = item(env, wrong["artifact_id"])
    assert refused["state"] == "REJECTED" and "not a loan estimate" in refused["reason"]
    right = upload("closing_disclosure")
    assert right["duplicate"] is False and right["artifact_id"] != wrong["artifact_id"]
    assert item(env, right["artifact_id"])["state"] == "APPLIED"
    assert item(env, wrong["artifact_id"])["state"] == "REJECTED"  # the refusal stays on record
    again = upload("closing_disclosure")
    assert again["duplicate"] is True and again["artifact_id"] == right["artifact_id"]


def test_the_upload_rule_upgrade_keeps_every_record_and_stays_immutable(tmp_path, monkeypatch):
    """SQLite rebuilds the artifact table while other tables point at it."""
    old = tmp_path / "old"
    shutil.copytree(database.MIGRATIONS, old, ignore=shutil.ignore_patterns("0025*"))
    db = database.Database(f"sqlite:///{tmp_path / 'upgrade.db'}")
    row = "INSERT INTO artifact VALUES ('t', :a, 'l', 'hash', 'key', 'application/pdf', 1, :k, 'upload:x', 'p', '2026-01-01', 'synthetic')"
    try:
        with monkeypatch.context() as patch:
            patch.setattr(database, "MIGRATIONS", old)
            db.migrate()
        with db.tx() as conn:
            execute(conn, "INSERT INTO tenant (tenant_id, name, created_at) VALUES ('t', 'x', '2026-01-01')")
            execute(conn, """INSERT INTO loan (tenant_id, loan_id, external_ref, product_type, currency, closing_date, current_version,
                                               readiness, run_id, created_at, updated_at)
                             VALUES ('t', 'l', 'x', 'x', 'USD', '2026-01-02', 1, 'COLLECTING', 'x', '2026-01-01', '2026-01-01')""")
            execute(conn, row, a="one", k="loan_estimate")
            execute(conn, "INSERT INTO artifact_processing VALUES ('t', 'one', 'REJECTED', 'r', NULL, '2026-01-01')")
            before = all_rows(conn, "SELECT * FROM artifact"), all_rows(conn, "SELECT * FROM artifact_processing")
        assert db.migrate() == ["0025_artifact_kind_identity.sqlite.sql"]
        with db.tx() as conn:
            assert (all_rows(conn, "SELECT * FROM artifact"), all_rows(conn, "SELECT * FROM artifact_processing")) == before
            assert all_rows(conn, "PRAGMA foreign_key_check") == []
            assert all_rows(conn, "SELECT name FROM sqlite_master WHERE name LIKE 'artifact_v25%'") == []
            execute(conn, row, a="two", k="closing_disclosure")
        for refused in ("UPDATE artifact SET kind = 'x'", "DELETE FROM artifact",
                        "INSERT INTO artifact_processing VALUES ('t', 'missing', 'REJECTED', 'r', NULL, '2026-01-01')"):
            with pytest.raises(IntegrityError), db.tx() as conn:
                execute(conn, refused)
        with pytest.raises(IntegrityError), db.tx() as conn:
            execute(conn, row, a="three", k="closing_disclosure")
    finally:
        db.engine.dispose()
