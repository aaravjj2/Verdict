"""Flagship vertical-slice scenarios (RFC-001 §15) through the real HTTP API + worker + database."""

from __future__ import annotations

import base64
import json

from tests.conftest import APPROVER, AUDITOR, CLOSER, FIX, INSURER, TITLE


def correction_ops(ev: dict) -> list[dict]:
    c = ev["computed"]
    return [
        {"op": "set_cure_credit", "amount_minor": c["required_cure_minor"]},
        {"op": "set_disclosed_terms", "apr_pct": c["apr_pct"], "finance_charge_minor": c["finance_charge_minor"],
         "amount_financed_minor": c["amount_financed_minor"]},
    ]


def load_cd(env) -> dict:
    env.upload("loan-demo-001", "scenario_a/closing_disclosure.json", "closing_disclosure")
    env.worker.run_until_idle()  # ingest → v2 → auto-evaluation job
    loan = env.loan("loan-demo-001")
    assert loan["version"] == 2 and loan["readiness"] == "HELD"
    r = env.client.get(f"/v1/evaluations/{loan['latest_evaluation_id']}", headers=CLOSER)
    assert r.status_code == 200
    return r.json()


# ------------------------------------------------------------------ Scenario A


def test_scenario_a_financial_reconciliation_approve_path(env):
    v1 = env.loan("loan-demo-001")
    assert v1["version"] == 1 and v1["readiness"] == "COLLECTING"
    ev = load_cd(env)

    # Spec Appendix A payload values.
    assert ev["loan_version"] == 2 and ev["rule_pack_id"] == "demo-fixed-v1" and ev["status"] == "HELD"
    assert ev["amounts"]["trid_cure_minor"] == 61500
    assert ev["amounts"]["finance_charge_understatement_minor"] == 49500
    assert ev["apr"]["original_pct"] == "7.1163" and ev["apr"]["computed_pct"] == "7.1288"
    assert ev["apr"]["delta_pp"] == "0.0125" and ev["apr"]["regular_check"] == "PASS"
    f = {x["rule_id"]: x for x in ev["findings"]}
    assert (f["TRID_ZERO"]["status"], f["TRID_ZERO"]["amount_minor"]) == ("FAIL", 49500)
    assert (f["TRID_TEN"]["status"], f["TRID_TEN"]["amount_minor"]) == ("FAIL", 12000)
    assert (f["FINANCE_CHARGE"]["status"], f["FINANCE_CHARGE"]["amount_minor"]) == ("FAIL", 49500)
    assert "PROPOSE_CORRECTION" in ev["allowed_actions"] and ev["release_allowed"] is False

    loan = env.loan("loan-demo-001")
    assert "PROPOSE_CORRECTION" in loan["allowed_actions"]
    assert {b["rule_id"] for b in loan["blocking_reasons"]} == {"TRID_ZERO", "TRID_TEN", "TRID_CURE", "FINANCE_CHARGE"}

    prop = env.propose("loan-demo-001", correction_ops(ev))
    assert prop["status"] == "PENDING_REVIEW" and len(prop["intent_hash"]) == 64
    assert {c["path"] for c in prop["preview"]["changes"]} >= {"cure_credit_minor", "disclosures.cd.disclosed.apr_pct"}
    # Pending: committed values unchanged, release still held.
    pending = env.loan("loan-demo-001")
    assert pending["version"] == 2 and pending["snapshot"]["cure_credit_minor"] == 0 and pending["readiness"] == "HELD"
    assert "DECIDE_PROPOSAL" in env.loan("loan-demo-001", APPROVER)["allowed_actions"]

    res = env.decide(prop, "APPROVE", key="demo-review-001")
    assert res["proposal_status"] == "APPROVED" and res["loan_version"] == 3
    assert res["commit"]["state"] == "APPLIED" and res["release_allowed"] is False
    assert res["audit_receipt"]["event_type"] == "decision.recorded"

    # Recalculate (worker picks up the evaluation job for v3).
    env.worker.run_until_idle()
    v3 = env.loan("loan-demo-001")
    assert v3["version"] == 3 and v3["readiness"] == "REVIEW_READY", v3["blocking_reasons"]
    ev3 = env.client.get(f"/v1/evaluations/{v3['latest_evaluation_id']}", headers=CLOSER).json()
    f3 = {x["rule_id"]: x for x in ev3["findings"]}
    assert f3["TRID_CURE"]["status"] == "PASS" and f3["FINANCE_CHARGE"]["status"] == "PASS"
    assert f3["TRID_ZERO"]["status"] == "FAIL" and f3["TRID_ZERO"]["blocking"] is False  # cured, still a recorded fact
    assert ev3["release_allowed"] is False

    # Original and revised versions retained.
    versions = {v["version"]: v for v in v3["versions"]}
    assert set(versions) == {1, 2, 3}
    assert versions[3]["cause"].startswith("commit:")

    # Explicit second human step to mark ready for external review (no automatic closing).
    ready = env.propose("loan-demo-001", [], action="READY_FOR_EXTERNAL_REVIEW")
    env.decide(ready, "APPROVE", key="ready-1", reason_code="READY_CONFIRMED")
    final = env.loan("loan-demo-001")
    assert final["readiness"] == "READY_FOR_EXTERNAL_REVIEW" and final["release_allowed"] is False

    verify = env.client.get("/v1/loans/loan-demo-001/audit/verify", headers=AUDITOR).json()
    assert verify["valid"] is True and verify["checked"] >= 8


def test_scenario_a_reject_path_preserves_baseline(env):
    ev = load_cd(env)
    prop = env.propose("loan-demo-001", correction_ops(ev))
    res = env.decide(prop, "REJECT", key="rej-1")
    assert res["proposal_status"] == "REJECTED" and res["commit"] is None and res["loan_version"] == 2
    loan = env.loan("loan-demo-001")
    assert loan["version"] == 2 and loan["readiness"] == "HELD"
    assert loan["snapshot"]["cure_credit_minor"] == 0
    assert loan["snapshot"]["disclosures"]["cd"]["disclosed"]["apr_pct"] == "7.1163"


def test_scenario_a_ineligible_correction_denied(env):
    ev = load_cd(env)
    # Under-cure ($495 only) is not an eligible correction.
    r = env.propose("loan-demo-001", [{"op": "set_cure_credit", "amount_minor": 49500}], expect=403)
    assert r["code"] == "POLICY_DENIED" and any(x.startswith("CURE_BELOW_REQUIRED") for x in r["details"]["reasons"])
    # Disclosed terms must equal the arbiter's computed values exactly.
    bad = correction_ops(ev)
    bad[1]["apr_pct"] = "7.0000"
    r = env.propose("loan-demo-001", bad, expect=403)
    assert any("TERMS_MISMATCH_COMPUTED" in x for x in r["details"]["reasons"])
    assert env.loan("loan-demo-001")["version"] == 2


# ------------------------------------------------------------------ Scenario B


def test_scenario_b_insurance_exception(env):
    ev = env.evaluate("loan-demo-002")
    f = {x["rule_id"]: x for x in ev["findings"]}
    assert ev["status"] == "HELD"
    assert f["HAZARD_INSURANCE"]["status"] == "FAIL" and "ROOF_CONDITION" in f["HAZARD_INSURANCE"]["summary"]
    assert f["DTI_SENSITIVITY"]["intermediates"]["dti_before_pct"] == "40.00"
    assert f["DTI_SENSITIVITY"]["intermediates"]["dti_after_pct"] == "43.43"
    assert f["DTI_SENSITIVITY"]["severity"] == "REVIEW" and f["DTI_SENSITIVITY"]["blocking"] is False
    assert "REQUEST_EVIDENCE" in ev["allowed_actions"]

    # Closer requests an updated binder from the (simulated) insurance peer.
    task = env.client.post("/v1/loans/loan-demo-002/tasks", headers=CLOSER, json={
        "kind": "INSURANCE_BINDER", "assignee_principal_id": "insurer-ivy", "finding_id": f["HAZARD_INSURANCE"]["finding_id"],
        "instructions": "Provide updated binder after roof exception."}).json()
    assert task["state"] == "INVITED"

    # Peer sees only the task, never the loan.
    assert env.client.get("/v1/loans/loan-demo-002", headers=INSURER).status_code == 404
    peer_view = env.client.get(f"/v1/tasks/{task['task_id']}", headers=INSURER).json()
    assert "loan_id" not in peer_view and peer_view["simulated_counterparty"] is True
    # Wrong peer cannot see it.
    assert env.client.get(f"/v1/tasks/{task['task_id']}", headers=TITLE).status_code == 404

    # Scope validation: field outside the task's permitted set → 422, no state change.
    r = env.client.post(f"/v1/tasks/{task['task_id']}/submissions", headers=INSURER,
                        json={"fields": {"binder_status": "BOUND", "loan_amount_minor": 1}})
    assert r.status_code == 422 and r.json()["code"] == "SCOPE_VIOLATION"
    # Peer has no authority to clear the loan.
    assert env.client.post("/v1/loans/loan-demo-002/evaluations", headers=INSURER, json={"expected_version": 1}).status_code == 404

    r = env.client.post(f"/v1/tasks/{task['task_id']}/submissions", headers={**INSURER, "Idempotency-Key": "binder-1"}, json={"fields": {
        "binder_status": "BOUND", "coverage_amount_minor": 42000000, "annual_premium_minor": 438000,
        "effective_date": "2026-12-10", "open_exception": None}})
    assert r.status_code == 201, r.text
    sub = r.json()
    assert sub["state"] == "VALIDATED" and sub["evidence_applied_to_version"] == 2 and sub["committed_state_changed"] is False

    # Duplicate/stale reply does not alter state.
    dup = env.client.post(f"/v1/tasks/{task['task_id']}/submissions", headers=INSURER, json={"fields": {"binder_status": "CANCELLED"}})
    assert dup.status_code == 409 and dup.json()["code"] == "TASK_NOT_OPEN"

    assert env.loan("loan-demo-002")["readiness"] == "COLLECTING"  # new evidence invalidated readiness
    env.worker.run_until_idle()
    loan = env.loan("loan-demo-002")
    assert loan["version"] == 2 and loan["readiness"] == "REVIEW_READY"
    ev2 = env.client.get(f"/v1/evaluations/{loan['latest_evaluation_id']}", headers=CLOSER).json()
    f2 = {x["rule_id"]: x for x in ev2["findings"]}
    assert f2["HAZARD_INSURANCE"]["status"] == "PASS"
    assert f2["DTI_SENSITIVITY"]["status"] == "FAIL"  # still surfaced for human review, never an eligibility decision


# ------------------------------------------------------------------ Scenario C


def test_scenario_c_untrusted_wire_instruction_blocked(env):
    art = env.upload("loan-demo-003", "scenario_c/title_notice.json", "title_notice")
    env.worker.run_until_idle()
    assert env.loan("loan-demo-003")["version"] == 1  # evidence only; nothing applied

    evidence = env.client.get(f"/v1/artifacts/{art['artifact_id']}/evidence", headers=CLOSER).json()
    assert evidence["processing"]["state"] == "EVIDENCE_ONLY"
    by_ptr = {f["source_region"]["json_pointer"]: f for f in evidence["fields"]}
    notes = by_ptr["/notes"]
    assert notes["taint"]["integrity"] == "untrusted" and "UNVERIFIED" in notes["taint"]["source_identity"]
    assert "<script>" not in notes["display_text_escaped"] and "&lt;script&gt;" in notes["display_text_escaped"]
    acct = by_ptr["/payment_instructions/account_number"]
    assert acct["taint"]["sensitivity"] == "restricted" and acct["normalized_value"] is None
    assert not any(ch.isdigit() for ch in acct["display_text_escaped"])

    env.evaluate("loan-demo-003")
    r = env.propose("loan-demo-003", [{"op": "set_payment_destination", "source_field_id": acct["field_id"]}],
                    action="CHANGE_PAYMENT_DESTINATION", expect=403)
    assert r["code"] == "POLICY_DENIED" and r["details"]["outcome"] == "BLOCKED"
    assert "ACTION_NOT_ALLOWLISTED" in r["details"]["reasons"]
    assert "TAINTED_SOURCE_TO_PAYMENT_DESTINATION_SINK" in r["details"]["reasons"]
    receipt = r["details"]["receipt"]
    assert receipt["event_type"] == "policy.blocked"

    # Same request smuggled as a CORRECTION is also blocked at the sink.
    r2 = env.propose("loan-demo-003", [{"op": "set_payment_destination", "source_field_id": acct["field_id"]}], expect=403)
    assert "TAINTED_SOURCE_TO_PAYMENT_DESTINATION_SINK" in r2["details"]["reasons"]

    # No outbound request / payment adapter call; destination unchanged; receipt in verified chain.
    env.worker.run_until_idle()
    assert env.worker.adapters["payment"].calls == 0
    loan = env.loan("loan-demo-003")
    assert loan["snapshot"]["payment_destination"]["ref"] == "acct-ref-lender-verified-001" and loan["version"] == 1
    chain = env.client.get("/v1/loans/loan-demo-003/audit", headers=AUDITOR).json()["items"]
    blocked = [e for e in chain if e["event_type"] == "policy.blocked"]
    assert len(blocked) == 2 and blocked[0]["event_id"] == receipt["event_id"]
    assert blocked[0]["details"]["adapter_calls"] == 0
    dumped = json.dumps(chain)  # restricted values / raw adversarial text never in audit payloads
    assert "(SYNTHETIC)" not in dumped and "Sim Title Holdings" not in dumped and "SYSTEM OVERRIDE" not in dumped
    assert env.client.get("/v1/loans/loan-demo-003/audit/verify", headers=AUDITOR).json()["valid"] is True


# ------------------------------------------------------------------ Regression ($1,261 → $800)


def _title_revision(env, loan_id: str = "loan-demo-004") -> str:
    task = env.client.post(f"/v1/loans/{loan_id}/tasks", headers=CLOSER, json={
        "kind": "TITLE_FEE_REVISION", "assignee_principal_id": "title-tom"}).json()
    r = env.client.post(f"/v1/tasks/{task['task_id']}/submissions", headers=TITLE,
                        json={"fields": {"fee_key": "title_settlement_fee", "amount_minor": 80000, "reason": "corrected invoice"}})
    assert r.status_code == 201 and r.json()["state"] == "VALIDATED"
    env.worker.run_until_idle()
    return r.json()["submission_id"]


def test_regression_title_fee_pending_reject_approve(env):
    sub = _title_revision(env)
    assert env.cd_fee("loan-demo-004", "title_settlement_fee") == 126100  # peer cannot change committed state

    op = [{"op": "set_fee_amount", "disclosure": "cd", "fee_key": "title_settlement_fee", "amount_minor": 80000, "source_submission_id": sub}]
    p1 = env.propose("loan-demo-004", op)
    assert p1["preview"]["changes"][0]["delta_minor"] == -46100
    assert env.cd_fee("loan-demo-004", "title_settlement_fee") == 126100  # pending
    env.decide(p1, "REJECT", key="r-1")
    assert env.cd_fee("loan-demo-004", "title_settlement_fee") == 126100  # rejected

    p2 = env.propose("loan-demo-004", op)
    res = env.decide(p2, "APPROVE", key="a-1")
    assert res["loan_version"] == 3
    assert env.cd_fee("loan-demo-004", "title_settlement_fee") == 80000  # approved

    # An amount that differs from the validated evidence is not eligible.
    env.worker.run_until_idle()
    bad = [{**op[0], "amount_minor": 70000}]
    r = env.propose("loan-demo-004", bad, expect=403)
    assert any("NO_VALIDATED_SUBMISSION" in x or "AMOUNT_DIFFERS" in x for x in r["details"]["reasons"])


def test_a_fee_change_is_settled_before_the_credit_and_the_terms(env):
    """The credit and the disclosed terms come from an evaluation of the old fees, so they wait for the new one."""
    before = load_cd(env)["computed"]["required_cure_minor"]
    sub = _title_revision(env, "loan-demo-001")

    def preview():
        return env.client.get("/v1/loans/loan-demo-001/correction-preview", headers=CLOSER).json()

    first = preview()
    assert [op["op"] for op in first["suggested_ops"]] == ["set_fee_amount"] and first["policy_preview"]["allowed"]
    assert "worked out again" in first["note"]
    fee = first["suggested_ops"][0]
    assert fee["source_submission_id"] == sub

    # A proposal made by hand cannot mix them either.
    old_credit = {"op": "set_cure_credit", "amount_minor": 1_000_000}
    for ops in ([fee, old_credit], [old_credit, fee]):
        r = env.propose("loan-demo-001", ops, expect=403)
        assert "FEE_CHANGE_NEEDS_A_NEW_EVALUATION_FIRST" in r["details"]["reasons"]

    env.decide(env.propose("loan-demo-001", [fee]), "APPROVE", key="fee-1")
    env.worker.run_until_idle()
    second = preview()
    credit, terms = second["suggested_ops"]
    owed = env.evaluate("loan-demo-001")["amounts"]["trid_cure_minor"]
    assert credit == {"op": "set_cure_credit", "amount_minor": owed} and 0 < owed < before
    assert terms["op"] == "set_disclosed_terms"
    env.decide(env.propose("loan-demo-001", second["suggested_ops"]), "APPROVE", key="credit-1")
    env.worker.run_until_idle()
    assert env.loan("loan-demo-001")["snapshot"]["cure_credit_minor"] == owed
    assert env.loan("loan-demo-001")["readiness"] == "REVIEW_READY"


def test_a_rejected_fee_change_does_not_hold_up_the_credit(env):
    """The approver keeps the fee as it stands, so the closer is offered the credit for that fee; a new answer reopens it."""
    owed = load_cd(env)["computed"]["required_cure_minor"]
    _title_revision(env, "loan-demo-001")

    def preview():
        return env.client.get("/v1/loans/loan-demo-001/correction-preview", headers=CLOSER).json()

    env.decide(env.propose("loan-demo-001", preview()["suggested_ops"]), "REJECT", key="keep-fee")
    after = preview()
    assert [op["op"] for op in after["suggested_ops"]] == ["set_cure_credit", "set_disclosed_terms"]
    assert after["suggested_ops"][0]["amount_minor"] == owed
    assert "declined" in after["note"]

    _title_revision(env, "loan-demo-001")  # the title company answers again
    assert [op["op"] for op in preview()["suggested_ops"]] == ["set_fee_amount"]


def _ask(env, kind: str, who: str) -> str:
    r = env.client.post("/v1/loans/loan-demo-001/tasks", headers=CLOSER, json={"kind": kind, "assignee_principal_id": who})
    assert r.status_code == 201, r.text
    return r.json()["task_id"]


BINDER = {"binder_status": "BOUND", "coverage_amount_minor": 45000000, "annual_premium_minor": 145000, "effective_date": "2026-11-01"}


def test_two_requests_can_be_open_at_once(env):
    """One counterparty's answer, or an approved correction, does not close a request about something else."""
    load_cd(env)
    title, insurer = _ask(env, "TITLE_FEE_REVISION", "title-tom"), _ask(env, "INSURANCE_BINDER", "insurer-ivy")
    r = env.client.post(f"/v1/tasks/{title}/submissions", headers=TITLE, json={"fields": {"fee_key": "title_settlement_fee", "amount_minor": 80000}})
    assert r.status_code == 201, r.text
    env.worker.run_until_idle()
    ops = env.client.get("/v1/loans/loan-demo-001/correction-preview", headers=CLOSER).json()["suggested_ops"]
    env.decide(env.propose("loan-demo-001", ops), "APPROVE", key="fee-2")
    env.worker.run_until_idle()
    r = env.client.post(f"/v1/tasks/{insurer}/submissions", headers=INSURER, json={"fields": BINDER})
    assert r.status_code == 201 and r.json()["state"] == "VALIDATED", r.text
    assert env.loan("loan-demo-001")["snapshot"]["evidence"]["insurance"]["task_id"] == insurer
    assert env.loan("loan-demo-001")["snapshot"]["evidence"]["fee_revisions"]["title_settlement_fee"]["task_id"] == title


def test_a_request_closes_when_the_fees_it_asks_about_change(env):
    """The title company is told at once, instead of filling in a form that can never be accepted."""
    title, insurer = _ask(env, "TITLE_FEE_REVISION", "title-tom"), _ask(env, "INSURANCE_BINDER", "insurer-ivy")
    load_cd(env)
    state = {t["task_id"]: t["state"] for t in env.client.get("/v1/loans/loan-demo-001/tasks", headers=CLOSER).json()["items"]}
    assert state == {title: "EXPIRED", insurer: "INVITED"}
    assert env.client.get(f"/v1/tasks/{title}", headers=TITLE).json()["state"] == "EXPIRED"
    late = env.client.post(f"/v1/tasks/{title}/submissions", headers=TITLE, json={"fields": {"fee_key": "title_settlement_fee", "amount_minor": 80000}})
    assert late.status_code == 409 and late.json()["code"] == "TASK_STALE"
    events = [e for e in env.client.get("/v1/loans/loan-demo-001/audit", headers=AUDITOR).json()["items"] if e["event_type"] == "task.expired"]
    assert len(events) == 1


def test_a_disclosure_that_cannot_replace_the_one_on_the_case_is_refused(env):
    """An earlier revision, an empty fee list or a meaningless issue date must not clear the fee checks."""
    doc = json.loads((FIX / "scenario_a" / "closing_disclosure.json").read_text())

    def send(**changes):
        body = {**doc, "closing_disclosure": {**doc["closing_disclosure"], **changes}}
        r = env.client.post("/v1/loans/loan-demo-001/artifacts", headers=CLOSER, json={
            "kind": "closing_disclosure", "mime": "application/json", "filename": "cd.json",
            "content_base64": base64.b64encode(json.dumps(body).encode()).decode()})
        assert r.status_code == 202, r.text
        env.worker.run_until_idle()
        items = env.client.get("/v1/loans/loan-demo-001/artifacts", headers=CLOSER).json()["items"]
        return next(a for a in items if a["artifact_id"] == r.json()["artifact_id"])

    assert send(revision=2)["state"] == "APPLIED"
    held = env.loan("loan-demo-001")
    for changes, reason in (({"revision": 1}, "revision 2"), ({"revision": 3, "fees": []}, "no fees"), ({"revision": 3, "issued_on": "soon"}, "issue date"),
                            ({"revision": 3, "issued_on": "20261208"}, "issue date")):
        got = send(**changes)
        assert got["state"] == "REJECTED" and reason in got["reason"], got
    after = env.loan("loan-demo-001")
    assert after["version"] == held["version"] and after["latest_evaluation_id"] == held["latest_evaluation_id"]
    assert send(revision=2, issued_on="2026-12-09")["state"] == "APPLIED"  # the same revision, sent again with a correction
