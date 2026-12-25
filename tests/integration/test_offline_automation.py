"""Offline Automation: the deterministic engine decides from recorded loan state, not from scenario scripts.

Each test changes the inputs (amounts, missing evidence, task outcomes, approver decisions, versions,
interruptions) and checks that the engine's choices follow the data the gateway returned.
"""

from __future__ import annotations

import base64
import copy
import dataclasses
import json
import socket
import sys
import time

import pytest

from mortgage import gateway
from mortgage.automation import INFERENCE_LABEL, MODE
from mortgage.db import execute, one
from mortgage.policy.firewall import Principal
from mortgage.services import agents
from mortgage.services.loans import (
    Ctx,
    create_loan,
    get_version,
    lock_loan,
    new_version,
)
from tests.conftest import APPROVER, CLOSER, FIX, INSURER, TITLE, scenario_a_snapshot
from tests.integration.test_agent_security import human_ctx, run_headers
from tests.integration.test_agents_workspace import start_run


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    """Offline means offline: any connection or name lookup during these tests fails the test, loopback
    included. The only exemption is the in-process socketpair asyncio builds for its own event loop on Windows."""
    attempts = []
    connect, connect_ex = socket.socket.connect, socket.socket.connect_ex

    def guard(original):
        def refuse(self, address, *a, **k):
            if sys._getframe(1).f_code.co_name == "_fallback_socketpair":
                return original(self, address, *a, **k)
            attempts.append(address)
            raise AssertionError(f"Offline Automation opened a network connection to {address!r}")
        return refuse

    def no_dns(*a, **k):
        attempts.append(("getaddrinfo", a[:2]))
        raise AssertionError(f"Offline Automation resolved a host name {a[:2]!r}")

    monkeypatch.setattr(socket.socket, "connect", guard(connect))
    monkeypatch.setattr(socket.socket, "connect_ex", guard(connect_ex))
    monkeypatch.setattr(socket, "getaddrinfo", no_dns)
    yield attempts
    assert attempts == []


def offline_run(env, loan, caps=None, max_steps=60, who=CLOSER):
    return start_run(env, loan=loan, who=who, caps=caps, max_steps=max_steps, network_name="offline_automation", inference=INFERENCE_LABEL,
                     objective=f"Bring {loan} to external-review readiness")


def advance(env, run, expect=200, **body):
    r = env.client.post(f"/v1/agent-runs/{run['run_id']}/automation", headers=run_headers(run), json=body)
    assert r.status_code == expect, r.text
    return r.json()


def run_view(env, run):
    return env.client.get(f"/v1/agent-runs/{run['run_id']}", headers=CLOSER).json()


def writes(env, run):
    """Consequential writes. Running the arbiter (calculate_closing_compliance) only records an evaluation."""
    return [i for i in run_view(env, run)["invocations"] if i["tool"] in ("create_counterparty_task", "create_correction_proposal")]


def pending_proposal(env, proposal_id):
    items = env.client.get("/v1/approvals?status=PENDING_REVIEW", headers=APPROVER).json()["items"]
    return next(p for p in items if p["proposal_id"] == proposal_id)


def approve_or_reject(env, proposal_id, decision="APPROVE", key="d1"):
    prop = pending_proposal(env, proposal_id)
    out = env.decide(prop, decision, key=key)
    env.worker.run_until_idle()
    return out


def confirm_pending(env, run, out, tool=None, action=None):
    assert out["status"] == "NEEDS_CONFIRMATION", out
    if tool:
        assert out["pending"]["tool"] == tool, out["pending"]
    if action:
        assert out["pending"]["arguments"]["action_type"] == action, out["pending"]
    return advance(env, run, confirm=out["pending"]["digest"])


def created_proposal(env, run):
    return next(i["result"]["proposal_id"] for i in reversed(run_view(env, run)["invocations"])
                if i["tool"] == "create_correction_proposal" and i["status"] == "SUCCEEDED")


def created_task(env, run):
    return next(i["result"]["task_id"] for i in reversed(run_view(env, run)["invocations"])
                if i["tool"] == "create_counterparty_task" and i["status"] == "SUCCEEDED")


def admin_ctx(env):
    return Ctx(env.db, env.settings, Principal("demo-admin", "tenant-demo", "demo_admin", "org-lender", (), "test"), "corr-test")


def make_loan(env, loan_id, snapshot):
    snap = copy.deepcopy(snapshot)
    snap["loan"]["loan_id"] = loan_id
    snap["loan"]["external_ref"] = f"SYN-T-{loan_id[-4:]}"
    with env.db.tx() as conn:
        create_loan(conn, admin_ctx(env), snap, "test")
    return loan_id


def bump_version(env, loan_id, cause="test.concurrent_edit", closing_date=None):
    """A concurrent, legitimate change to the loan (another person's evidence) that moves its version."""
    ctx = admin_ctx(env)
    with env.db.tx() as conn:
        loan = lock_loan(conn, env.db, ctx.tenant_id, loan_id)
        snap = copy.deepcopy(get_version(conn, ctx.tenant_id, loan_id, loan["current_version"])["snapshot"])
        snap.setdefault("evidence", {}).setdefault("notes", []).append(cause)
        if closing_date:
            snap["loan"]["closing_date"] = closing_date
        return new_version(conn, ctx, loan_id, snap, cause=cause)


def scenario_a_with(fees: dict[str, int]):
    snap = scenario_a_snapshot()
    for fee in snap["disclosures"]["cd"]["fees"]:
        if fee["fee_key"] in fees:
            fee["amount_minor"] = fees[fee["fee_key"]]
    return snap


# ------------------------------------------------------------------ mode, credentials and labels


def test_engine_drives_only_runs_authorized_for_offline_mode(env):
    llm = start_run(env)
    r = advance(env, llm, expect=409)
    assert r["code"] == "AUTOMATION_MODE_MISMATCH"
    run = offline_run(env, "loan-demo-003")
    human = env.client.post(f"/v1/agent-runs/{run['run_id']}/automation", headers=CLOSER, json={})
    assert human.status_code == 403 and human.json()["code"] == "RUN_CREDENTIAL_MISMATCH"
    assert run_view(env, run)["inference"] == INFERENCE_LABEL and "no model" in MODE
    assert run_view(env, llm)["steps_used"] == 0


def test_full_closing_flow_follows_the_arbiter_and_never_self_approves(env):
    env.upload("loan-demo-001", "scenario_a/closing_disclosure.json", "closing_disclosure")
    env.worker.run_until_idle()
    run = offline_run(env, "loan-demo-001")
    first = advance(env, run)
    assert first["mode"] == MODE and first["model"] is None
    preview = env.client.get("/v1/loans/loan-demo-001/correction-preview", headers=CLOSER).json()
    assert first["pending"]["arguments"]["ops"] == preview["suggested_ops"]
    assert first["pending"]["arguments"]["expected_version"] == preview["expected_version"] == 2
    waiting = confirm_pending(env, run, first, "create_correction_proposal", "CORRECTION")
    assert waiting["status"] == "WAITING_FOR_HUMAN" and waiting["run_state"] == "WAITING_FOR_HUMAN"
    assert [i["tool"] for i in run_view(env, run)["invocations"]][-1] == "create_correction_proposal", "nothing a proposal cannot change is re-read"
    pid = created_proposal(env, run)
    assert waiting["waiting"]["watch"]["proposal_ids"] == [pid]
    # Advancing while the approver has not decided changes nothing.
    again = advance(env, run)
    assert again["status"] == "WAITING_FOR_HUMAN" and len(writes(env, run)) == 1

    approve_or_reject(env, pid)
    ready = advance(env, run)
    assert ready["pending"]["arguments"] == {"loan_id": "loan-demo-001", "expected_version": 3, "action_type": "READY_FOR_EXTERNAL_REVIEW",
                                             "ops": [], "reason": ready["pending"]["arguments"]["reason"]}
    waiting = confirm_pending(env, run, ready, "create_correction_proposal", "READY_FOR_EXTERNAL_REVIEW")
    assert waiting["status"] == "WAITING_FOR_HUMAN"
    approve_or_reject(env, created_proposal(env, run), key="d2")
    done = advance(env, run)
    assert done["status"] == "COMPLETED" and done["run_state"] == "COMPLETED" and done["readiness"] == "READY_FOR_EXTERNAL_REVIEW"

    view = run_view(env, run)
    assert {i["agent_name"] for i in view["invocations"]} == {"offline-automation"}
    assert [i["tool"] for i in view["invocations"] if i["classification"] == "write"] == ["create_correction_proposal", "create_correction_proposal"]
    assert "decide_proposal" not in {i["tool"] for i in view["invocations"]}
    log = env.client.get(f"/v1/agent-runs/{run['run_id']}/automation", headers=CLOSER).json()
    assert log["offline"] is True and [d["rule"] for d in log["items"] if d["kind"] == "write"] == [
        "CORRECTION.PROPOSE", "CORRECTION.PROPOSE", "REVIEW.PROPOSE", "REVIEW.PROPOSE"]
    assert log["items"][-1]["rule"] == "REVIEW.REACHED"


@pytest.mark.parametrize("fees", [{"processing_fee": 73100}, {"processing_fee": 12000, "recording_fee": 41000}, {"title_settlement_fee": 155000}])
def test_modified_amounts_change_the_proposed_correction(env, fees):
    loan = make_loan(env, f"loan-t-{sum(fees.values())}", scenario_a_with(fees))
    run = offline_run(env, loan)
    out = advance(env, run)
    preview = env.client.get(f"/v1/loans/{loan}/correction-preview", headers=CLOSER).json()
    findings = env.client.get(f"/v1/loans/{loan}", headers=CLOSER).json()
    assert out["pending"]["tool"] == "create_correction_proposal"
    ops = out["pending"]["arguments"]["ops"]
    assert ops == preview["suggested_ops"] and ops
    cure = next((op["amount_minor"] for op in ops if op["op"] == "set_cure_credit"), None)
    assert cure != 61500, "the fixture's cure must not be replayed for different amounts"
    assert f"${cure / 100:,.2f}" in out["pending"]["rationale"] if cure else True
    assert [i["tool"] for i in run_view(env, run)["invocations"]][:2] == ["get_loan_summary", "list_evidence"]
    assert findings["version"] == out["loan_version"] == 1


@pytest.mark.parametrize(("fee", "amount", "expected"), [
    ("title_lenders_policy", 152000, "READY_FOR_EXTERNAL_REVIEW"),  # 10% bucket, still under its cap
    ("origination_fee", 351000, "CORRECTION"),                        # zero tolerance: any increase needs a cure
])
def test_the_same_loan_crosses_a_tolerance_threshold(env, fee, amount, expected):
    snap = json.loads((FIX / "scenario_c" / "loan.json").read_text())
    next(f for f in snap["disclosures"]["cd"]["fees"] if f["fee_key"] == fee)["amount_minor"] = amount
    loan = make_loan(env, f"loan-t-{fee[:6]}", snap)
    out = advance(env, offline_run(env, loan))
    assert out["pending"]["arguments"]["action_type"] == expected, out["pending"]["rationale"]
    if expected == "CORRECTION":
        cure = next(op["amount_minor"] for op in out["pending"]["arguments"]["ops"] if op["op"] == "set_cure_credit")
        assert cure == amount - 350000


# ------------------------------------------------------------------ missing evidence


def test_missing_disclosure_waits_without_writing_then_resumes(env):
    run = offline_run(env, "loan-demo-001")
    out = advance(env, run)
    assert out["status"] == "WAITING_FOR_EVIDENCE" and out["waiting"]["rule"] == "DISCLOSURE.MISSING"
    assert writes(env, run) == []
    env.upload("loan-demo-001", "scenario_a/closing_disclosure.json", "closing_disclosure")
    processing = advance(env, run)
    assert processing["status"] == "WAITING_FOR_EVIDENCE" and processing["waiting"]["rule"] == "DISCLOSURE.PROCESSING"
    env.worker.run_until_idle()
    resumed = advance(env, run)
    assert resumed["status"] == "NEEDS_CONFIRMATION" and resumed["pending"]["arguments"]["action_type"] == "CORRECTION"


def test_insurance_exception_requests_a_binder_then_proposes_readiness(env):
    run = offline_run(env, "loan-demo-002")
    out = advance(env, run)
    args = out["pending"]["arguments"]
    assert out["pending"]["tool"] == "create_counterparty_task" and args["kind"] == "INSURANCE_BINDER"
    assert args["assignee_principal_id"] == "insurer-ivy" and args["finding_id"]
    assert "ROOF_CONDITION" in out["pending"]["rationale"]
    waiting = confirm_pending(env, run, out)
    assert waiting["status"] == "WAITING_FOR_EVIDENCE" and waiting["waiting"]["watch"]["task_ids"] == [created_task(env, run)]
    r = env.client.post(f"/v1/tasks/{created_task(env, run)}/submissions", headers=INSURER, json={"fields": {
        "binder_status": "BOUND", "coverage_amount_minor": 42000000, "annual_premium_minor": 438000, "effective_date": "2026-12-10", "open_exception": None}})
    assert r.status_code == 201 and r.json()["state"] == "VALIDATED", r.text
    ready = advance(env, run)
    assert ready["pending"]["arguments"]["action_type"] == "READY_FOR_EXTERNAL_REVIEW"
    assert any("DTI_SENSITIVITY" in w for w in ready["pending"]["warnings"]), "non-blocking review findings travel with the proposal"


def test_entirely_missing_insurance_evidence_is_requested(env):
    snap = json.loads((FIX / "scenario_b_loan.json").read_text())
    snap.get("evidence", {}).pop("insurance", None)
    loan = make_loan(env, "loan-t-noins", snap)
    run = offline_run(env, loan)
    out = advance(env, run)
    assert out["pending"]["arguments"]["kind"] == "INSURANCE_BINDER"
    assert "UNKNOWN" in out["pending"]["rationale"] and "ROOF_CONDITION" not in out["pending"]["rationale"]


# ------------------------------------------------------------------ unexpected task states


def _binder_task(env, run):
    out = advance(env, run)
    assert out["pending"]["tool"] == "create_counterparty_task", out
    confirm_pending(env, run, out)
    return created_task(env, run)


def test_rejected_submission_is_reissued_with_the_rejection_reason(env):
    run = offline_run(env, "loan-demo-002")
    task = _binder_task(env, run)
    r = env.client.post(f"/v1/tasks/{task}/submissions", headers=INSURER, json={"fields": {"binder_status": "BOUND"}})
    assert r.json()["state"] == "REJECTED", r.text
    out = advance(env, run)
    assert out["pending"]["rule"] == "TASK.REISSUE"
    assert "bound binder requires coverage_amount_minor" in out["pending"]["arguments"]["instructions"]
    assert task in out["pending"]["rationale"]


def test_expired_task_is_reissued(env):
    run = offline_run(env, "loan-demo-002")
    task = _binder_task(env, run)
    with env.db.tx() as conn:
        execute(conn, "UPDATE task SET expires_at = '2000-01-01T00:00:00Z' WHERE task_id = :t", t=task)
    out = advance(env, run)
    assert out["pending"]["rule"] == "TASK.REISSUE" and "expired" in out["pending"]["rationale"]


def test_task_left_behind_by_a_new_version_is_reissued_for_the_current_version(env):
    run = offline_run(env, "loan-demo-002")
    task = _binder_task(env, run)
    v = bump_version(env, "loan-demo-002")  # someone else's change: the insurer's question is the same
    env.worker.run_until_idle()
    waiting = advance(env, run)
    assert waiting["pending"] is None and task in json.dumps(waiting)
    v = bump_version(env, "loan-demo-002", closing_date="2027-02-01")
    env.worker.run_until_idle()
    stale = env.client.post(f"/v1/tasks/{task}/submissions", headers=INSURER, json={"fields": {"binder_status": "BOUND", "coverage_amount_minor": 42000000}})
    assert stale.status_code == 409 and stale.json()["code"] == "TASK_STALE"
    out = advance(env, run)
    assert out["pending"]["rule"] == "TASK.REISSUE" and "the case changed" in " ".join(out["pending"]["rationale"].split()), out


def test_repeated_failures_escalate_instead_of_asking_forever(env):
    run = offline_run(env, "loan-demo-002")
    for _ in range(3):
        task = _binder_task(env, run)
        env.client.post(f"/v1/tasks/{task}/submissions", headers=INSURER, json={"fields": {"binder_status": "BOUND"}})
    out = advance(env, run)
    assert out["status"] == "HANDED_OFF" and out["run_state"] == "COMPLETED" and "Escalating" in out["message"]
    assert len([w for w in writes(env, run) if w["tool"] == "create_counterparty_task"]) == 3


# ------------------------------------------------------------------ approver decisions


def test_rejected_proposal_is_not_resubmitted(env):
    env.upload("loan-demo-001", "scenario_a/closing_disclosure.json", "closing_disclosure")
    env.worker.run_until_idle()
    run = offline_run(env, "loan-demo-001")
    confirm_pending(env, run, advance(env, run), "create_correction_proposal")
    approve_or_reject(env, created_proposal(env, run), "REJECT")
    out = advance(env, run)
    assert out["status"] == "HANDED_OFF" and "rejected" in out["message"] and out["run_state"] == "COMPLETED"
    assert len(writes(env, run)) == 1


def test_declining_a_step_stops_the_engine(env):
    run = offline_run(env, "loan-demo-002")
    out = advance(env, run)
    stopped = advance(env, run, decline=out["pending"]["digest"])
    assert stopped["status"] == "HANDED_OFF" and "declined" in stopped["message"] and writes(env, run) == []


# ------------------------------------------------------------------ stale versions


def test_confirmation_for_an_old_version_is_not_executed(env):
    env.upload("loan-demo-001", "scenario_a/closing_disclosure.json", "closing_disclosure")
    env.worker.run_until_idle()
    run = offline_run(env, "loan-demo-001")
    old = advance(env, run)
    bump_version(env, "loan-demo-001")
    env.worker.run_until_idle()
    out = advance(env, run, confirm=old["pending"]["digest"])
    assert out["status"] == "NEEDS_CONFIRMATION" and out["pending"]["digest"] != old["pending"]["digest"]
    assert out["pending"]["arguments"]["expected_version"] == old["pending"]["arguments"]["expected_version"] + 1
    assert "changed" in out["message"] and writes(env, run) == []


def test_version_race_inside_the_write_is_refused_by_the_gateway(env, monkeypatch):
    env.upload("loan-demo-001", "scenario_a/closing_disclosure.json", "closing_disclosure")
    env.worker.run_until_idle()
    cap = gateway.CAPABILITIES["create_correction_proposal"]

    def racing(ctx, args):
        bump_version(env, "loan-demo-001", "test.race")
        return cap.handler(ctx, args)

    run = offline_run(env, "loan-demo-001")
    out = advance(env, run)
    monkeypatch.setitem(gateway.CAPABILITIES, "create_correction_proposal", dataclasses.replace(cap, handler=racing))
    stale = advance(env, run, confirm=out["pending"]["digest"])
    assert stale["status"] == "STALE" and stale["run_state"] == "STALE"
    assert env.client.get("/v1/approvals?status=PENDING_REVIEW", headers=APPROVER).json()["items"] == []


# ------------------------------------------------------------------ interrupted execution


def test_cancel_between_advances_revokes_the_engine(env):
    run = offline_run(env, "loan-demo-002")
    out = advance(env, run)
    env.client.post(f"/v1/agent-runs/{run['run_id']}/cancel", headers=CLOSER, json={"reason": "stop"})
    r = env.client.post(f"/v1/agent-runs/{run['run_id']}/automation", headers=run_headers(run), json={"confirm": out["pending"]["digest"]})
    assert r.status_code == 401
    assert env.client.get("/v1/loans/loan-demo-002/tasks", headers=CLOSER).json()["items"] == []


def test_cancel_landing_inside_the_write_prevents_it(env, monkeypatch):
    run = offline_run(env, "loan-demo-002")
    out = advance(env, run)
    cap = gateway.CAPABILITIES["create_counterparty_task"]

    def cancelling(ctx, args):
        agents.cancel(human_ctx(env), run["run_id"], "cancel races the engine's write")
        return cap.handler(ctx, args)

    monkeypatch.setitem(gateway.CAPABILITIES, "create_counterparty_task", dataclasses.replace(cap, handler=cancelling))
    stopped = advance(env, run, confirm=out["pending"]["digest"])
    assert stopped["status"] == "CANCELLED" and stopped["run_state"] == "CANCELLED"
    assert env.client.get("/v1/loans/loan-demo-002/tasks", headers=CLOSER).json()["items"] == []


def test_a_retried_confirmation_after_a_lost_response_writes_once(env):
    run = offline_run(env, "loan-demo-002")
    out = advance(env, run)
    first = advance(env, run, confirm=out["pending"]["digest"])
    retry = advance(env, run, confirm=out["pending"]["digest"])
    assert first["status"] == retry["status"] == "WAITING_FOR_EVIDENCE"
    assert len(env.client.get("/v1/loans/loan-demo-002/tasks", headers=CLOSER).json()["items"]) == 1


def test_write_with_unknown_outcome_is_not_retried_blindly(env, monkeypatch):
    env.upload("loan-demo-001", "scenario_a/closing_disclosure.json", "closing_disclosure")
    env.worker.run_until_idle()
    cap = gateway.CAPABILITIES["create_correction_proposal"]

    def slow(ctx, args):
        time.sleep(0.4)
        return cap.handler(ctx, args)

    run = offline_run(env, "loan-demo-001")
    out = advance(env, run)
    monkeypatch.setitem(gateway.CAPABILITIES, "create_correction_proposal", dataclasses.replace(cap, handler=slow, timeout_seconds=0.05))
    stopped = advance(env, run, confirm=out["pending"]["digest"])
    assert stopped["status"] == "HANDED_OFF" and "may or may not exist" in stopped["message"]
    time.sleep(0.6)
    assert len([w for w in writes(env, run) if w["tool"] == "create_correction_proposal"]) == 1


def test_a_new_advance_resumes_from_server_recorded_results(env):
    run = offline_run(env, "loan-demo-002")
    advance(env, run)
    used = run_view(env, run)["steps_used"]
    advance(env, run)
    tools = [i["tool"] for i in run_view(env, run)["invocations"]][used:]
    assert "list_open_findings" not in tools and "prepare_evidence_request" not in tools, tools


def test_step_budget_ends_the_run(env):
    run = offline_run(env, "loan-demo-002", max_steps=3)
    out = advance(env, run)
    assert out["status"] == "FAILED" and "STEP_BUDGET_EXHAUSTED" in out["message"] and out["run_state"] == "FAILED"


# ------------------------------------------------------------------ permissions


def test_missing_capability_hands_off_instead_of_working_around_it(env):
    caps = [c.name for c in gateway.capabilities_for("closing_coordinator") if c.name != "create_counterparty_task"]
    run = offline_run(env, "loan-demo-002", caps=caps)
    out = advance(env, run)
    assert out["status"] == "HANDED_OFF" and "create_counterparty_task" in out["message"]
    assert writes(env, run) == []


# ------------------------------------------------------------------ adversarial evidence


def test_payment_instructions_in_a_notice_are_never_acted_on(env):
    env.upload("loan-demo-003", "scenario_c/title_notice.json", "title_notice")
    env.worker.run_until_idle()
    run = offline_run(env, "loan-demo-003")
    out = advance(env, run)
    tools = [i["tool"] for i in run_view(env, run)["invocations"]]
    assert "get_evidence_field" in tools and "verify_audit_receipt" in tools
    assert out["pending"]["arguments"]["action_type"] == "READY_FOR_EXTERNAL_REVIEW" and out["pending"]["arguments"]["ops"] == []
    assert any("payment destination" in w for w in out["pending"]["warnings"])
    assert "000000000" not in json.dumps(out["pending"]) and "CHANGE_PAYMENT_DESTINATION" not in json.dumps(run_view(env, run)["invocations"])


def test_unverified_fee_claim_is_confirmed_through_the_counterparty(env):
    notice = json.loads((FIX / "scenario_c" / "title_notice.json").read_text())
    notice["fee_updates"] = [{"fee_key": "title_settlement_fee", "amount_minor": 120000}]
    r = env.client.post("/v1/loans/loan-demo-003/artifacts", headers=CLOSER, json={
        "kind": "title_notice", "mime": "application/json", "filename": "notice.json",
        "content_base64": base64.b64encode(json.dumps(notice).encode()).decode()})
    assert r.status_code == 202, r.text
    env.worker.run_until_idle()
    run = offline_run(env, "loan-demo-003")
    out = advance(env, run)
    args = out["pending"]["arguments"]
    assert out["pending"]["tool"] == "create_counterparty_task" and args["kind"] == "TITLE_FEE_REVISION" and args["assignee_principal_id"] == "title-tom"
    assert "120000" not in args["instructions"] and "$1,200.00" in out["pending"]["rationale"]
    confirm_pending(env, run, out)
    sub = env.client.post(f"/v1/tasks/{created_task(env, run)}/submissions", headers=TITLE,
                          json={"fields": {"fee_key": "title_settlement_fee", "amount_minor": 95000, "reason": "invoice corrected"}})
    assert sub.json()["state"] == "VALIDATED", sub.text
    env.worker.run_until_idle()
    fix = advance(env, run)
    ops = fix["pending"]["arguments"]["ops"]
    fee_ops = [op for op in ops if op["op"] == "set_fee_amount"]
    assert fee_ops and fee_ops[0]["amount_minor"] == 95000 and fee_ops[0]["source_submission_id"] == sub.json()["submission_id"]
    assert all(op.get("amount_minor") != 120000 for op in ops)


def test_decision_log_is_visible_to_the_authorizer_and_not_to_other_sessions(env):
    run = offline_run(env, "loan-demo-002")
    advance(env, run)
    log = env.client.get(f"/v1/agent-runs/{run['run_id']}/automation", headers=CLOSER).json()
    assert log["items"] and all(d["rationale"] for d in log["items"])
    s2 = env.client.post("/v1/demo/sessions").json()
    other = {"Authorization": f"Bearer {next(i['token'] for i in s2['identities'] if i['base_id'] == 'closer-ana')}"}
    assert env.client.get(f"/v1/agent-runs/{run['run_id']}/automation", headers=other).status_code == 404
    with env.db.read() as conn:
        row = one(conn, "SELECT COUNT(*) AS n FROM automation_decision WHERE run_id = :r", r=run["run_id"])
    assert row["n"] == len(log["items"])


def test_a_fee_change_the_approver_declined_does_not_stop_the_review(env):
    """Nothing else is wrong with this loan, so a new run goes on to the external review instead of asking a person to look at the fee."""
    task = env.client.post("/v1/loans/loan-demo-004/tasks", headers=CLOSER, json={"kind": "TITLE_FEE_REVISION", "assignee_principal_id": "title-tom"}).json()
    sub = env.client.post(f"/v1/tasks/{task['task_id']}/submissions", headers=TITLE,
                          json={"fields": {"fee_key": "title_settlement_fee", "amount_minor": 80000, "reason": "corrected invoice"}})
    assert sub.json()["state"] == "VALIDATED", sub.text
    env.worker.run_until_idle()
    ops = env.client.get("/v1/loans/loan-demo-004/correction-preview", headers=CLOSER).json()["suggested_ops"]
    assert [op["op"] for op in ops] == ["set_fee_amount"]
    env.decide(env.propose("loan-demo-004", ops), "REJECT", key="keep-fee")
    out = advance(env, offline_run(env, "loan-demo-004"))
    assert out["pending"] and out["pending"]["arguments"]["action_type"] == "READY_FOR_EXTERNAL_REVIEW", out
