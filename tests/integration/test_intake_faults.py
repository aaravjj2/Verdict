"""Intake that fails says so: parser timeouts retry, dead jobs name the next step, and missing things are refused."""

from __future__ import annotations

import base64
import json
import subprocess
from datetime import timedelta

import pytest

from mortgage.db import all_rows, clock, one

from ..conftest import CLOSER, FIX

L = "/v1/loans/loan-demo-001"
CD = (FIX / "scenario_a" / "closing_disclosure.json").read_bytes()
PDF = (FIX / "scenario_a" / "closing_disclosure.pdf").read_bytes()


def send(env, data, mime="application/json", kind="closing_disclosure"):
    return env.client.post(L + "/artifacts", headers=CLOSER, json={
        "kind": kind, "mime": mime, "filename": "f", "content_base64": base64.b64encode(data).decode()})


def item(env, artifact_id):
    return next(i for i in env.client.get(L + "/artifacts", headers=CLOSER).json()["items"] if i["artifact_id"] == artifact_id)


def drain(env, n=5):
    for _ in range(n):
        env.worker.run_until_idle()
        clock.offset += timedelta(seconds=120)


def job(env, job_id):
    with env.db.read() as conn:
        return one(conn, "SELECT state, attempt FROM job WHERE job_id = :j", j=job_id)


def broken_store(monkeypatch, env):
    def boom(*a, **k):
        raise OSError("disk")
    good = env.worker.store.get
    monkeypatch.setattr(env.worker.store, "get", boom)
    return lambda: monkeypatch.setattr(env.worker.store, "get", good)


@pytest.mark.parametrize("error", [subprocess.TimeoutExpired("parser", 6), OSError("cannot start")])
def test_a_parser_that_could_not_run_is_tried_again(env, monkeypatch, error):
    real, calls = subprocess.run, []

    def once(*a, **k):
        calls.append(1)
        if len(calls) == 1:
            raise error
        return real(*a, **k)

    monkeypatch.setattr(subprocess, "run", once)
    sent = send(env, PDF, "application/pdf").json()
    drain(env)
    assert item(env, sent["artifact_id"])["state"] == "APPLIED"
    assert job(env, sent["job_id"])["attempt"] == 2


def test_a_parser_that_always_times_out_ends_dead_with_a_reason(env, monkeypatch):
    def slow(*a, **k):
        raise subprocess.TimeoutExpired(a[0], 6)

    monkeypatch.setattr(subprocess, "run", slow)
    sent = send(env, PDF, "application/pdf").json()
    drain(env)
    assert job(env, sent["job_id"]) == {"state": "DEAD", "attempt": 3}
    assert "again" in item(env, sent["artifact_id"])["reason"]


@pytest.mark.parametrize("outcome", ["crash", "rubbish"])
def test_a_parser_that_crashes_or_answers_rubbish_is_not_retried(env, monkeypatch, outcome):
    def bad(*a, **k):
        if outcome == "crash":
            raise subprocess.CalledProcessError(1, a[0])
        return subprocess.CompletedProcess(a[0], 0, b"not json")

    monkeypatch.setattr(subprocess, "run", bad)
    sent = send(env, PDF, "application/pdf").json()
    drain(env)
    assert item(env, sent["artifact_id"])["state"] == "EVIDENCE_ONLY"
    assert job(env, sent["job_id"]) == {"state": "SUCCEEDED", "attempt": 1}


def visitor_case(env):
    """A case made by a visitor: the seeded demo loans carry no workflow block."""
    who = next({"Authorization": "Bearer " + i["token"]} for i in env.client.post("/v1/demo/sessions", json={}).json()["identities"]
               if i.get("base_id") == "closer-ana")
    fees = env.loan("loan-demo-001")["snapshot"]["disclosures"]["le"]["fees"]
    made = env.client.post("/v1/loans", headers={**who, "Idempotency-Key": "intake"}, json={
        "external_ref": "SYN-INTAKE", "terms": {"closing_date": "2026-12-31", "principal_minor": 40000000, "note_rate_pct": "7.000",
                                                "payment_minor": 266121, "term_months": 360},
        "loan_estimate": {"revision": 1, "issued_on": "2026-11-01", "fees": fees,
                          "disclosed": json.loads(CD)["closing_disclosure"]["disclosed"]}})
    assert made.status_code == 201, made.text
    loan_id = made.json().get("loan_id") or made.json()["loan"]["loan_id"]
    return who, "/v1/loans/" + loan_id, json.dumps({**json.loads(CD), "loan_external_ref": "SYN-INTAKE"}).encode()


@pytest.mark.parametrize("lost_worker", [False, True])
def test_a_dead_intake_asks_for_the_file_again_and_sending_it_recovers(env, monkeypatch, lost_worker):
    who, url, data = visitor_case(env)

    def upload():
        r = env.client.post(url + "/artifacts", headers=who, json={
            "kind": "closing_disclosure", "mime": "application/json", "filename": "f",
            "content_base64": base64.b64encode(data).decode()})
        assert r.status_code == 202, r.text
        return r.json()

    def seen():
        return env.client.get(url + "/artifacts", headers=who).json()["items"][0]

    def workflow():
        return env.client.get(url, headers=who).json()["workflow"]

    sent = upload()
    if lost_worker:
        for _ in range(3):
            assert env.worker.claim()["job_id"] == sent["job_id"]
            clock.offset += timedelta(seconds=120)
        env.worker.run_until_idle()
    else:
        mend = broken_store(monkeypatch, env)
        drain(env)
        mend()
    assert job(env, sent["job_id"])["state"] == "DEAD"
    assert seen()["state"] == "QUARANTINED" and "again" in seen()["reason"]
    wf = workflow()
    assert (wf["responsible_role"], wf["next_action"]) == ("closer", "UPLOAD_ARTIFACT"), wf
    queued = next(i for i in env.client.get("/v1/queue", headers=who).json()["items"] if i["kind"] == "LOAN_BLOCKER"
                  and i["loan_ref"] == "SYN-INTAKE")
    assert (queued["waiting_on"]["role"], queued["next_action"]) == ("closer", "UPLOAD_ARTIFACT"), queued
    with env.db.read() as conn:
        assert len(all_rows(conn, "SELECT 1 FROM audit_event WHERE event_type = 'artifact.intake_failed'")) == 1
    assert upload()["requeued"] is True
    assert not seen()["reason"]
    assert workflow()["responsible_role"] == "system"
    drain(env, 2)
    assert seen()["state"] == "APPLIED" and not seen()["reason"]


def test_sending_the_accepted_file_sets_a_dead_upload_aside(env, monkeypatch):
    accepted = send(env, CD).json()
    drain(env, 1)
    mend = broken_store(monkeypatch, env)
    newer = send(env, CD + b"\n").json()
    drain(env)
    mend()
    assert env.loan("loan-demo-001")["readiness_reason"] == "REQUIRED_DISCLOSURE_UNRESOLVED"
    assert send(env, CD).json()["set_aside"] == [newer["artifact_id"]]
    assert item(env, newer["artifact_id"])["state"] == "REJECTED"
    assert accepted["artifact_id"] != newer["artifact_id"]
    assert env.loan("loan-demo-001")["readiness_reason"] != "REQUIRED_DISCLOSURE_UNRESOLVED"


@pytest.mark.parametrize("depth,status", [(40, 202), (60, 422), (600, 422), (100_000, 422)])
def test_json_nested_too_deep_is_refused_at_upload(env, depth, status):
    body = ('{"artifact_kind":"title_notice","x":%s}' % ("[" * depth + "]" * depth)).encode()
    r = send(env, body, kind="title_notice")
    assert r.status_code == status, r.text


@pytest.mark.parametrize("given,status", [({"capabilities": []}, 422), ({"capabilities": None}, 201), ({}, 201)])
def test_an_empty_capability_list_is_not_every_capability(env, given, status):
    r = env.client.post("/v1/agent-runs", headers=CLOSER, json={
        "agent_kind": "external_mcp", "loan_id": "loan-demo-001", "network_name": "n", "consent": {"granted": True}, **given})
    assert r.status_code == status, r.text


@pytest.mark.parametrize("tail", ["offers", "offers/selected", "documents/history", "questions", "discrepancies",
                                  "financial-outcome", "lender-question-report", "proposals"])
def test_a_case_that_is_not_here_is_not_found(env, tail):
    r = env.client.get(f"/v1/loans/loan-nobody/{tail}", headers=CLOSER)
    assert r.status_code == 404, r.text


@pytest.mark.parametrize("method,tail,body", [
    ("post", "offers", {"lender_name": "a", "external_ref": "b", "note_rate_pct": "6.500", "principal_minor": 1,
                        "term_months": 12, "monthly_payment_minor": 1}),
    ("post", "offers/ofr-x/select", {}),
    ("post", "documents/history", {"artifact_id": "art-x", "document_kind": "loan_estimate"}),
    ("post", "questions", {"explanation": "a", "question_text": "b"}),
    ("patch", "questions/qst-x/status", {"status": "resolved"}),
    ("post", "questions/qst-x/explanations", {"explanation_text": "a"}),
    ("patch", "explanations/exp-x/assess", {"assessment": "accepted"}),
    ("post", "discrepancies", {"question_id": "q", "field_id": "f", "artifact_id": "a"}),
])
def test_writes_on_a_case_that_is_not_here_are_not_found(env, method, tail, body):
    r = getattr(env.client, method)(f"/v1/loans/loan-nobody/{tail}", headers=CLOSER, json=body)
    assert r.status_code == 404, r.text
