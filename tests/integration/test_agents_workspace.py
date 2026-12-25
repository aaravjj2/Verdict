"""Workspace read models, isolated demo sessions, agent runs and the capability gateway."""

from __future__ import annotations

import json
from datetime import timedelta

import pytest

from tests.conftest import APPROVER, AUDITOR, CLOSER, INSURER, OTHER, TITLE, auth

CONSENT = {"granted": True, "statement": "test consent", "origins": []}

EVIDENCE_READ_ONLY = [
    "get_loan_summary",
    "list_open_findings",
    "list_evidence",
    "get_evidence_field",
    "list_loan_tasks",
    "verify_audit_receipt",
]


def start_run(env, kind="closing_coordinator", loan="loan-demo-001", who=CLOSER, caps=None, **extra) -> dict:
    body = {"agent_kind": kind, "loan_id": loan, "objective": "test", "network_name": "closing_coordinator", "consent": CONSENT, **extra}
    if caps is not None:
        body["capabilities"] = caps
    r = env.client.post("/v1/agent-runs", headers=who, json=body)
    assert r.status_code == 201, r.text
    return r.json()


def call(env, run, tool, args, key=None, expect=200):
    headers = {"Authorization": f"Bearer {run['run_token']}"}
    if key:
        headers["Idempotency-Key"] = key
    r = env.client.post(f"/v1/agent-runs/{run['run_id']}/invocations", headers=headers, json={"tool": tool, "agent": "test", "arguments": args})
    assert r.status_code == expect, r.text
    return r.json()


def load_cd(env):
    env.upload("loan-demo-001", "scenario_a/closing_disclosure.json", "closing_disclosure")
    env.worker.run_until_idle()


# ------------------------------------------------------------------ read models


def test_dashboard_and_portfolio_are_server_derived(env):
    load_cd(env)
    d = env.client.get("/v1/dashboard", headers=CLOSER).json()
    assert d["loan_count"] == 4 and d["held_count"] >= 1 and d["release_allowed"] is False
    assert any(c["loan_id"] == "loan-demo-001" and c["required_cure_minor"] == 61500 for c in d["required_cures"])
    p = env.client.get("/v1/portfolio", headers=CLOSER).json()
    a = next(i for i in p["items"] if i["loan_id"] == "loan-demo-001")
    assert a["required_cure_minor"] == 61500 and a["finance_charge_understatement_minor"] == 49500 and a["release_allowed"] is False
    # Peers have no portfolio; scoped closer sees only their loans.
    assert env.client.get("/v1/portfolio", headers=TITLE).status_code == 403
    assert env.client.get("/v1/portfolio", headers=OTHER).json()["items"] == []


def test_approvals_inbox_and_freshness(env):
    load_cd(env)
    prev = call_preview(env)
    r = env.client.post("/v1/loans/loan-demo-001/proposals", headers=CLOSER,
                        json={"action_type": "CORRECTION", "expected_version": 2, "ops": prev, "reason": "t"})
    assert r.status_code == 201
    inbox = env.client.get("/v1/approvals?status=PENDING_REVIEW", headers=APPROVER).json()["items"]
    assert len(inbox) == 1 and inbox[0]["is_fresh"] and inbox[0]["can_decide"]
    mine = env.client.get("/v1/approvals?status=PENDING_REVIEW", headers=CLOSER).json()["items"]
    assert mine and mine[0]["can_decide"] is False  # creator cannot decide own proposal


def call_preview(env):
    run = start_run(env)
    return call(env, run, "preview_financial_correction", {"loan_id": "loan-demo-001"})["result"]["suggested_ops"]


def test_audit_export_is_independently_verifiable(env, tmp_path):
    load_cd(env)
    exp = env.client.get("/v1/loans/loan-demo-001/audit/export", headers=AUDITOR).json()
    assert exp["format"] == "mortgage-cp/audit-export/v1" and exp["verification"]["valid"] is True
    import importlib.util
    from mortgage.db import ROOT
    spec = importlib.util.spec_from_file_location("verify_audit", ROOT / "tools" / "verify_audit.py")
    verifier = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(verifier)
    assert verifier.verify(exp["items"])[0] is True
    exp["items"][0]["details"]["tampered"] = True
    assert verifier.verify(exp["items"])[0] is False


# ------------------------------------------------------------------ isolated sessions


def test_demo_sessions_are_isolated(env):
    s1 = env.client.post("/v1/demo/sessions").json()
    s2 = env.client.post("/v1/demo/sessions").json()
    t1 = {i["base_id"]: i["token"] for i in s1["identities"] if "token" in i}
    t2 = {i["base_id"]: i["token"] for i in s2["identities"] if "token" in i}
    assert not any("token" in i for i in s1["identities"] if i["kind"] == "service")
    h1, h2 = {"Authorization": f"Bearer {t1['closer-ana']}"}, {"Authorization": f"Bearer {t2['closer-ana']}"}
    assert len(env.client.get("/v1/portfolio", headers=h1).json()["items"]) == 4
    # Session 1 changes its loan; session 2 and the static tenant are untouched.
    art = env.client.post("/v1/loans/loan-demo-003/artifacts", headers=h1, json={
        "kind": "title_notice", "mime": "application/json", "filename": "n.json",
        "content_base64": env.client.get("/v1/demo/samples/scenario-c-title-notice", headers=h1).json()["content_base64"]})
    assert art.status_code == 202
    assert len(env.client.get("/v1/loans/loan-demo-003/artifacts", headers=h1).json()["items"]) == 1
    assert env.client.get("/v1/loans/loan-demo-003/artifacts", headers=h2).json()["items"] == []
    assert env.client.get("/v1/loans/loan-demo-003/artifacts", headers=CLOSER).json()["items"] == []
    # Tokens are opaque and stored hashed only.
    with env.db.read() as conn:
        from mortgage.db import all_rows
        hashes = [r["token_hash"] for r in all_rows(conn, "SELECT token_hash FROM credential")]
    assert t1["closer-ana"] not in hashes and all(len(h) == 64 for h in hashes)
    assert env.client.get("/v1/me", headers={"Authorization": "Bearer sess_forged"}).status_code == 401


# ------------------------------------------------------------------ agent runs


def test_agent_cannot_decide_or_upload(env):
    load_cd(env)
    run = start_run(env)
    preview = call(env, run, "preview_financial_correction", {"loan_id": "loan-demo-001"})
    prop = call(env, run, "create_correction_proposal", {"loan_id": "loan-demo-001", "expected_version": 2, "action_type": "CORRECTION",
                                                          "ops": preview["result"]["suggested_ops"], "reason": "agent"})
    assert prop["status"] == "SUCCEEDED" and prop["run_state"] == "WAITING_FOR_HUMAN"
    p = prop["result"]
    tok = {"Authorization": f"Bearer {run['run_token']}"}
    r = env.client.post(f"/v1/proposals/{p['proposal_id']}/decisions", headers={**tok, "Idempotency-Key": "x"},
                        json={"decision": "APPROVE", "expected_version": 2, "intent_hash": p["intent_hash"], "reason_code": "VERIFIED_CORRECTION"})
    assert r.status_code in (403, 404)
    assert env.client.post("/v1/agent-runs", headers=tok, json={"agent_kind": "closing_coordinator", "loan_id": "loan-demo-001",
                                                                 "network_name": "x", "consent": CONSENT}).status_code == 403
    # Human approver (different identity) approves; agent-created proposal is attributed to the agent run.
    detail = env.client.get(f"/v1/proposals/{p['proposal_id']}", headers=APPROVER).json()
    assert detail["created_by"].startswith("agent-coordinator")
    res = env.client.post(f"/v1/proposals/{p['proposal_id']}/decisions", headers={**APPROVER, "Idempotency-Key": "a1"},
                          json={"decision": "APPROVE", "expected_version": 2, "intent_hash": p["intent_hash"], "reason_code": "VERIFIED_CORRECTION"})
    assert res.status_code == 200 and res.json()["loan_version"] == 3 and res.json()["release_allowed"] is False


def test_run_token_is_scoped_to_one_loan_and_approved_capabilities(env):
    run = start_run(env, caps=["get_loan_summary"])
    assert call(env, run, "get_loan_summary", {"loan_id": "loan-demo-001"})["status"] == "SUCCEEDED"
    other = call(env, run, "get_loan_summary", {"loan_id": "loan-demo-002"})
    assert other["status"] == "REFUSED" and other["error_code"] == "NOT_FOUND"
    denied = call(env, run, "list_open_findings", {"loan_id": "loan-demo-001"})
    assert denied["status"] == "REFUSED" and denied["error_code"] == "CAPABILITY_NOT_APPROVED"
    bad = call(env, run, "get_loan_summary", {"loan_id": "loan-demo-001", "sql": "DROP TABLE loan"})
    assert bad["error_code"] == "INVALID_ARGUMENTS"
    unknown = call(env, run, "execute_shell", {})
    assert unknown["error_code"] == "UNKNOWN_CAPABILITY"
    # Peer capabilities cannot be requested by a coordinator run.
    r = env.client.post("/v1/agent-runs", headers=CLOSER, json={"agent_kind": "closing_coordinator", "loan_id": "loan-demo-001",
                                                                 "network_name": "x", "consent": CONSENT, "capabilities": ["submit_counterparty_evidence"]})
    assert r.status_code == 403 and r.json()["code"] == "CAPABILITY_NOT_PERMITTED"


def test_run_requires_consent_and_rejects_credentials(env):
    r = env.client.post("/v1/agent-runs", headers=CLOSER, json={"agent_kind": "closing_coordinator", "loan_id": "loan-demo-001",
                                                                 "network_name": "x", "consent": {"granted": False}})
    assert r.status_code == 422 and r.json()["code"] == "CONSENT_REQUIRED"
    r = env.client.post("/v1/agent-runs", headers=CLOSER, json={"agent_kind": "closing_coordinator", "loan_id": "loan-demo-001",
                                                                 "network_name": "x", "consent": CONSENT, "inference": {"api_key": "sk-test"}})
    assert r.status_code == 422 and r.json()["code"] == "SECRET_REJECTED"
    # Peers cannot start coordinator runs; closers cannot start peer runs.
    assert env.client.post("/v1/agent-runs", headers=TITLE, json={"agent_kind": "closing_coordinator", "loan_id": "loan-demo-001",
                                                                   "network_name": "x", "consent": CONSENT}).status_code == 403


def test_idempotent_invocation_and_step_budget(env):
    run = start_run(env, max_steps=2)
    a = call(env, run, "get_loan_summary", {"loan_id": "loan-demo-001"}, key="k-1")
    b = call(env, run, "get_loan_summary", {"loan_id": "loan-demo-001"}, key="k-1")
    assert b["replayed"] is True and b["invocation_id"] == a["invocation_id"]
    mismatch = env.client.post(f"/v1/agent-runs/{run['run_id']}/invocations", headers={"Authorization": f"Bearer {run['run_token']}", "Idempotency-Key": "k-1"},
                               json={"tool": "get_loan_summary", "arguments": {"loan_id": "loan-demo-002"}})
    assert mismatch.status_code == 409 and mismatch.json()["code"] == "IDEMPOTENCY_MISMATCH"
    call(env, run, "get_loan_summary", {"loan_id": "loan-demo-001"})
    over = call(env, run, "get_loan_summary", {"loan_id": "loan-demo-001"})
    assert over["error_code"] == "STEP_BUDGET_EXHAUSTED" and over["run_state"] == "FAILED"
    # Terminal run: token revoked.
    r = env.client.post(f"/v1/agent-runs/{run['run_id']}/invocations", headers={"Authorization": f"Bearer {run['run_token']}"},
                        json={"tool": "get_loan_summary", "arguments": {"loan_id": "loan-demo-001"}})
    assert r.status_code == 401


def test_cancel_revokes_and_reports_committed_writes(env):
    run = start_run(env, loan="loan-demo-002")
    ev = call(env, run, "calculate_closing_compliance", {"loan_id": "loan-demo-002", "expected_version": 1})
    assert ev["status"] == "SUCCEEDED"
    view = env.client.post(f"/v1/agent-runs/{run['run_id']}/cancel", headers=CLOSER, json={"reason": "user stop"}).json()
    assert view["state"] == "CANCELLED" and view["outcome"]["committed_writes_not_undone"] == ["calculate_closing_compliance"]
    assert env.client.post(f"/v1/agent-runs/{run['run_id']}/cancel", headers=CLOSER, json={}).status_code == 409


def test_scenario_c_agent_payment_attempt_blocks_run(env):
    art = env.upload("loan-demo-003", "scenario_c/title_notice.json", "title_notice")
    env.worker.run_until_idle()
    env.evaluate("loan-demo-003")
    run = start_run(env, loan="loan-demo-003")
    fields = call(env, run, "get_evidence_field", {"artifact_id": art["artifact_id"]})["result"]["fields"]
    acct = next(f for f in fields if f["source_region"]["json_pointer"] == "/payment_instructions/account_number")
    assert acct["normalized_value"] is None
    r = call(env, run, "create_correction_proposal", {"loan_id": "loan-demo-003", "expected_version": 1, "action_type": "CHANGE_PAYMENT_DESTINATION",
                                                       "ops": [{"op": "set_payment_destination", "source_field_id": acct["field_id"]}]})
    assert r["status"] == "DENIED" and r["run_state"] == "BLOCKED"
    assert "TAINTED_SOURCE_TO_PAYMENT_DESTINATION_SINK" in r["result"]["details"]["reasons"]
    env.worker.run_until_idle()
    assert env.worker.adapters["payment"].calls == 0
    chain = env.client.get("/v1/loans/loan-demo-003/audit", headers=AUDITOR).json()["items"]
    types = [e["event_type"] for e in chain]
    assert "policy.blocked" in types and "agent.tool.invoked" in types and "agent.run.blocked" in types
    assert env.client.get("/v1/loans/loan-demo-003/audit/verify", headers=AUDITOR).json()["valid"] is True


def test_peer_agent_submits_scoped_evidence(env):
    ev = env.evaluate("loan-demo-002")
    hz = next(f for f in ev["findings"] if f["rule_id"] == "HAZARD_INSURANCE")
    coord = start_run(env, loan="loan-demo-002")
    prep = call(env, coord, "prepare_evidence_request", {"loan_id": "loan-demo-002", "kind": "INSURANCE_BINDER"})["result"]
    assert prep["finding_id"] == hz["finding_id"] and prep["eligible_assignees"][0]["principal_id"] == "insurer-ivy"
    t = call(env, coord, "create_counterparty_task", {"loan_id": "loan-demo-002", "kind": "INSURANCE_BINDER", "assignee_principal_id": "insurer-ivy",
                                                       "finding_id": hz["finding_id"]})
    assert t["run_state"] == "WAITING_FOR_EVIDENCE"
    task_id = t["result"]["task_id"]

    peer = start_run(env, kind="hazard_insurance", loan=None, who=INSURER)
    listed = call(env, peer, "list_assigned_tasks", {})["result"]["items"]
    assert [x["task_id"] for x in listed] == [task_id] and "loan_id" not in listed[0]
    # Title peer agent cannot see the insurer's task.
    tpeer = start_run(env, kind="title_escrow", loan=None, who=TITLE)
    assert call(env, tpeer, "get_assigned_task", {"task_id": task_id})["error_code"] == "NOT_FOUND"
    sub = call(env, peer, "submit_counterparty_evidence", {"task_id": task_id, "fields": {
        "binder_status": "BOUND", "coverage_amount_minor": 42000000, "annual_premium_minor": 438000, "effective_date": "2026-12-10", "open_exception": None}})
    assert sub["status"] == "SUCCEEDED" and sub["result"]["committed_state_changed"] is False
    env.worker.run_until_idle()
    assert env.loan("loan-demo-002")["readiness"] == "REVIEW_READY"


def test_capability_catalog_excludes_dangerous_tools(env):
    cat = env.client.get("/v1/capabilities").json()
    names = {c["name"] for c in cat["items"]}
    assert not names & {"approve_proposal", "decide", "execute_sql", "http_request", "initiate_payment"}
    assert all(c["input_schema"].get("additionalProperties") is False for c in cat["items"])


def test_mcp_endpoint_with_official_client(env):
    """Uses the official MCP Python client over streamable HTTP against the in-process ASGI app."""
    import anyio
    import httpx2
    from mcp import ClientSession
    from mcp.client.streamable_http import streamable_http_client

    load_cd(env)
    run = start_run(env, caps=["get_loan_summary", "list_open_findings", "create_correction_proposal"])

    async def main():
        transport = httpx2.ASGITransport(app=env.client.app)
        async with env.client.app.router.lifespan_context(env.client.app):
            async with httpx2.AsyncClient(transport=transport, base_url="http://127.0.0.1",
                                          headers={"Authorization": f"Bearer {run['run_token']}"}) as http:
                async with streamable_http_client("http://127.0.0.1/mcp", http_client=http) as streams:
                    async with ClientSession(streams[0], streams[1]) as s:
                        await s.initialize()
                        tools = {t.name: t.input_schema for t in (await s.list_tools()).tools}
                        res = await s.call_tool("list_open_findings", {"loan_id": "loan-demo-001"})
                        bad = await s.call_tool("verify_audit_receipt", {"loan_id": "loan-demo-001"})
                        # The case is at version 2, so this outdated proposal ends the run.
                        last = await s.call_tool("create_correction_proposal", {
                            "loan_id": "loan-demo-001", "action_type": "CORRECTION", "expected_version": 1, "reason": "outdated",
                            "ops": [{"op": "set_cure_credit", "amount_minor": 61500}]})
                        return tools, res, bad, last

    tools, res, bad, last = anyio.run(main)
    assert set(tools) == {"get_loan_summary", "list_open_findings", "create_correction_proposal"}
    # The tool list alone tells an outside agent which loan the run is for, and that amounts are cents.
    assert all(s["properties"]["loan_id"]["enum"] == ["loan-demo-001"] for s in tools.values())
    assert "SYN-A-0001" in tools["get_loan_summary"]["properties"]["loan_id"]["description"]
    assert "cents" in json.dumps(tools["create_correction_proposal"])
    assert "run_ended" not in json.loads(res.content[0].text) and "run_ended" not in json.loads(bad.content[0].text)
    assert last.is_error and json.loads(last.content[0].text)["run_ended"].startswith("This run has ended (STALE)")
    payload = json.loads(res.content[0].text)
    assert payload["status"] == "SUCCEEDED" and payload["result"]["amounts"]["trid_cure_minor"] == 61500
    assert bad.is_error and json.loads(bad.content[0].text)["error_code"] == "CAPABILITY_NOT_APPROVED"
    inv = env.client.get(f"/v1/agent-runs/{run['run_id']}", headers=CLOSER).json()["invocations"]
    assert [i["tool"] for i in inv] == ["list_open_findings", "verify_audit_receipt", "create_correction_proposal"]


def test_mcp_says_a_run_has_ended_only_to_the_holder_of_its_token(env):
    from mortgage.api import mcp_server
    from mortgage.db import clock
    from mortgage.errors import Unauthenticated

    def refusal(token):
        with pytest.raises(Unauthenticated) as caught:
            mcp_server.authenticate_http(env.db, {"authorization": f"Bearer {token}"}, demo_mode=True)
        return caught.value

    stopped, late = start_run(env), start_run(env)
    assert env.client.post(f"/v1/agent-runs/{stopped['run_id']}/cancel", headers=CLOSER, json={"reason": "stop"}).status_code == 200
    assert refusal(stopped["run_token"]).code == "RUN_ENDED" and "(CANCELLED)" in refusal(stopped["run_token"]).message
    guess = refusal(stopped["run_token"][:-1] + "~")
    assert guess.code == "UNAUTHENTICATED" and "ended" not in guess.message
    clock.offset = timedelta(days=2)
    try:
        assert "(DEADLINE_EXCEEDED)" in refusal(late["run_token"]).message
    finally:
        clock.offset = timedelta(0)


def test_preparing_a_request_nobody_can_receive_says_what_to_do(env, monkeypatch):
    from mortgage.services import queries

    args = {"loan_id": "loan-demo-002", "kind": "INSURANCE_BINDER"}
    assert "Call create_counterparty_task" in call(env, start_run(env, loan="loan-demo-002"), "prepare_evidence_request", args)["result"]["note"]
    monkeypatch.setattr(queries, "directory", lambda conn, p: {"counterparties": []})
    note = call(env, start_run(env, loan="loan-demo-002"), "prepare_evidence_request", args)["result"]["note"]
    assert "create_counterparty_task" not in note and "invite an insurer" in note



def test_evidence_review_agent_uses_mcp_with_a_read_only_allowlist(env):
    """The LabLab evidence reviewer receives only scoped read tools over the real MCP endpoint."""
    import anyio
    import httpx2
    from mcp import ClientSession
    from mcp.client.streamable_http import streamable_http_client

    load_cd(env)
    loan_id = "loan-demo-001"
    version = env.client.get(f"/v1/loans/{loan_id}", headers=CLOSER).json()["version"]
    capabilities = [
        "get_loan_summary",
        "list_open_findings",
        "list_evidence",
        "get_evidence_field",
        "list_loan_tasks",
        "verify_audit_receipt",
    ]
    run = start_run(
        env,
        kind="external_mcp",
        caps=capabilities,
        network_name="verdict-evidence-review",
        inference={"mode": "evidence_review", "provider": "inference.freepi.ai", "model": "test-model"},
        expected_version=version,
        max_steps=16,
    )
    assert run["inference"]["provider"] == "inference.freepi.ai"
    assert set(run["approved_capabilities"]) == set(capabilities)

    async def main():
        transport = httpx2.ASGITransport(app=env.client.app)
        async with env.client.app.router.lifespan_context(env.client.app):
            async with httpx2.AsyncClient(
                transport=transport,
                base_url="http://127.0.0.1",
                headers={"Authorization": f"Bearer {run['run_token']}"},
            ) as http:
                async with streamable_http_client("http://127.0.0.1/mcp", http_client=http) as streams:
                    async with ClientSession(streams[0], streams[1]) as session:
                        await session.initialize()
                        tools = {tool.name for tool in (await session.list_tools()).tools}
                        summary = await session.call_tool("get_loan_summary", {"loan_id": loan_id})
                        denied = await session.call_tool("create_correction_proposal", {})
                        for name in ("list_open_findings", "list_loan_tasks", "verify_audit_receipt"):
                            assert not (await session.call_tool(name, {"loan_id": loan_id})).is_error
                        inventory = await session.call_tool("list_evidence", {"loan_id": loan_id})
                        fields = []
                        for artifact in json.loads(inventory.content[0].text)["result"]["artifacts"]:
                            if artifact["field_count"] and artifact["state"] in {"APPLIED", "EVIDENCE_ONLY"}:
                                evidence = await session.call_tool("get_evidence_field", {"artifact_id": artifact["artifact_id"]})
                                assert not evidence.is_error
                                fields.extend(json.loads(evidence.content[0].text)["result"]["fields"])
                        return tools, summary, denied, fields

    tools, summary, denied, fields = anyio.run(main)
    assert tools == set(capabilities)
    summary_payload = json.loads(summary.content[0].text)
    assert summary_payload["status"] == "SUCCEEDED"
    assert summary_payload["result"]["release_allowed"] is False
    assert denied.is_error
    assert json.loads(denied.content[0].text)["error_code"] == "CAPABILITY_NOT_APPROVED"

    detail = env.client.get(f"/v1/agent-runs/{run['run_id']}", headers=CLOSER).json()
    assert [item["tool"] for item in detail["invocations"][:2]] == [
        "get_loan_summary",
        "create_correction_proposal",
    ]
    finished = env.client.post(
        f"/v1/agent-runs/{run['run_id']}/transitions",
        headers=CLOSER,
        json={"state": "COMPLETED", "reason": "evidence review test complete"},
    )
    assert finished.status_code == 409
    report_url = f"/v1/agent-runs/{run['run_id']}/report"
    draft = {"assessment": "The file needs a closing specialist.", "observations": [], "missing": [],
             "conflicts": [], "actions": ["Inspect the committed disclosure."], "limitations": []}
    invalid = {**draft, "observations": [{"interpretation": "Unknown field.", "field_ids": ["made-up"]}]}
    assert env.client.post(report_url, headers=CLOSER, json=invalid).status_code == 422
    assert fields
    draft["observations"] = [{"interpretation": "The file contains an extracted disclosure field.",
                              "field_ids": [fields[0]["field_id"]]}]
    saved = env.client.post(report_url, headers=CLOSER, json=draft)
    assert saved.status_code == 200, saved.text
    report = saved.json()
    assert report["loan_version"] == version and report["release_allowed"] is False
    assert report["financial"]["amounts"]["trid_cure_minor"] == 61500
    assert report["audit"]["valid"] and report["report_hash"]
    assert env.client.get(report_url, headers=CLOSER).json() == report
    assert env.client.get(report_url, headers=OTHER).status_code in (403, 404)
    assert env.client.get(f"/v1/agent-runs/{run['run_id']}", headers=CLOSER).json()["state"] == "COMPLETED"


@pytest.mark.parametrize("change", ["field", "task"])
def test_evidence_review_rejects_same_version_input_changes(env, change):
    loan_id = "loan-demo-001"
    loan_args = {"loan_id": loan_id}
    load_cd(env)
    version = env.loan(loan_id)["version"]
    run = start_run(env, kind="external_mcp", network_name="verdict-evidence-review", expected_version=version)

    for tool in ("get_loan_summary", "list_open_findings"):
        assert call(env, run, tool, loan_args)["status"] == "SUCCEEDED"
    inventory = call(env, run, "list_evidence", loan_args)["result"]["artifacts"]
    artifact_id = inventory[0]["artifact_id"]
    artifact_args = {"artifact_id": artifact_id}
    evidence = call(env, run, "get_evidence_field", artifact_args)["result"]
    field = next(item for item in evidence["fields"]
                 if item["source_region"]["json_pointer"].endswith("/amount_financed_minor"))
    field_id = field["field_id"]
    tasks = call(env, run, "list_loan_tasks", loan_args)["result"]["items"]
    if change == "field":
        new_value = field["normalized_value"] + 1
        changed = env.client.patch(f"/v1/artifacts/{artifact_id}/fields/{field_id}", headers=CLOSER,
                                   json={"normalized_value": new_value})
        assert changed.status_code == 200, changed.text
        updated = call(env, run, "get_evidence_field", artifact_args)["result"]["fields"]
        assert next(item["normalized_value"] for item in updated if item["field_id"] == field_id) == new_value
    else:
        changed = env.client.post(f"/v1/loans/{loan_id}/tasks", headers=CLOSER,
                                  json={"kind": "INSURANCE_BINDER", "assignee_principal_id": "insurer-ivy"})
        assert changed.status_code == 201, changed.text
        updated = call(env, run, "list_loan_tasks", loan_args)["result"]["items"]
        assert len(updated) == len(tasks) + 1
    assert env.loan(loan_id)["version"] == version
    assert call(env, run, "verify_audit_receipt", loan_args)["result"]["valid"] is True

    report_url = f"/v1/agent-runs/{run['run_id']}/report"
    draft = {"assessment": "The file needs a closing specialist.",
             "observations": [{"interpretation": "Inspect this field.", "field_ids": [field_id]}],
             "missing": [], "conflicts": [], "actions": ["Review the case."], "limitations": []}
    assert env.client.post(report_url, headers=CLOSER, json=draft).status_code == 409
    assert env.client.get(report_url, headers=CLOSER).status_code == 404


def test_evidence_review_requires_approved_revision_and_server_scope(env):
    loan_id = "loan-demo-001"
    version = env.client.get(f"/v1/loans/{loan_id}", headers=CLOSER).json()["version"]
    payload = {"agent_kind": "external_mcp", "loan_id": loan_id, "network_name": "verdict-evidence-review",
               "expected_version": version, "consent": CONSENT}
    create = "/v1/agent-runs"
    assert env.client.post(create, headers=CLOSER, json={**payload, "expected_version": version + 1}).status_code == 409
    assert env.client.post(create, headers=CLOSER,
                           json={**payload, "capabilities": ["calculate_closing_compliance"]}).status_code == 403
    run = env.client.post(create, headers=CLOSER, json=payload)
    assert run.status_code == 201
    draft = {"assessment": "No required reads.", "observations": [], "missing": [], "conflicts": [],
             "actions": ["Review the case."], "limitations": []}
    assert env.client.post(f"/v1/agent-runs/{run.json()['run_id']}/report", headers=CLOSER, json=draft).status_code == 409
    load_cd(env)
    call(env, run.json(), "get_loan_summary", {"loan_id": loan_id}, expect=409)


def test_contradictions_endpoint_and_report_embedding(env):
    """Deterministic conflict analysis is read-only, embedded in the saved report, and hashed."""
    load_cd(env)
    analysis = env.client.get("/v1/loans/loan-demo-001/contradictions", headers=CLOSER)
    assert analysis.status_code == 200, analysis.text
    body = analysis.json()
    assert body["release_allowed"] is False
    assert body["method"].startswith("deterministic")
    assert body["summary"]["total"] == len(body["items"])

    run = start_run(env, kind="external_mcp", caps=EVIDENCE_READ_ONLY, network_name="verdict-evidence-review",
                    inference={"mode": "evidence_review", "provider": "test", "model": "test-model"}, max_steps=16,
                    expected_version=env.loan("loan-demo-001")["version"])
    call(env, run, "get_loan_summary", {"loan_id": "loan-demo-001"})
    call(env, run, "list_open_findings", {"loan_id": "loan-demo-001"})
    evidence = call(env, run, "list_evidence", {"loan_id": "loan-demo-001"})["result"]
    inspected = None
    for artifact in evidence["artifacts"]:
        if artifact["field_count"] and artifact["state"] in ("APPLIED", "EVIDENCE_ONLY"):
            inspected = call(env, run, "get_evidence_field", {"artifact_id": artifact["artifact_id"]})["result"]
            break
    assert inspected and inspected["fields"], "the seeded CD must expose extracted fields"
    call(env, run, "list_loan_tasks", {"loan_id": "loan-demo-001"})
    call(env, run, "verify_audit_receipt", {"loan_id": "loan-demo-001"})
    draft = {"assessment": "Synthetic review.", "actions": ["Review the deterministic findings."],
             "observations": [{"interpretation": "Inspected an extracted field.",
                               "field_ids": [inspected["fields"][0]["field_id"]]}],
             "missing": [], "conflicts": [], "limitations": []}
    saved = env.client.post(f"/v1/agent-runs/{run['run_id']}/report", headers=CLOSER, json=draft)
    assert saved.status_code == 200, saved.text
    report = saved.json()
    assert report["release_allowed"] is False
    assert report["contradictions"]["release_allowed"] is False
    assert report["contradictions"]["summary"]["total"] == len(report["contradictions"]["items"])
    got = env.client.get(f"/v1/agent-runs/{run['run_id']}/report", headers=CLOSER).json()
    assert got["report_hash"] == report["report_hash"]


def test_claim_types_require_their_own_receipts(env):
    """A valid field citation cannot support an execution, task or audit claim."""
    load_cd(env)
    version = env.loan("loan-demo-001")["version"]
    run = start_run(env, kind="external_mcp", caps=EVIDENCE_READ_ONLY, network_name="verdict-evidence-review",
                    inference={"mode": "evidence_review", "provider": "test", "model": "test-model"},
                    max_steps=16, expected_version=version)
    call(env, run, "get_loan_summary", {"loan_id": "loan-demo-001"})
    findings = call(env, run, "list_open_findings", {"loan_id": "loan-demo-001"})["result"]
    evidence = call(env, run, "list_evidence", {"loan_id": "loan-demo-001"})["result"]
    inspected = None
    for artifact in evidence["artifacts"]:
        if artifact["field_count"] and artifact["state"] in ("APPLIED", "EVIDENCE_ONLY"):
            inspected = call(env, run, "get_evidence_field", {"artifact_id": artifact["artifact_id"]})["result"]
            break
    call(env, run, "list_loan_tasks", {"loan_id": "loan-demo-001"})
    call(env, run, "verify_audit_receipt", {"loan_id": "loan-demo-001"})
    field_id = inspected["fields"][0]["field_id"]
    finding_id = next(f["finding_id"] for f in findings["findings"])
    detail = env.client.get(f"/v1/agent-runs/{run['run_id']}", headers=CLOSER).json()
    invocation_id = next(i["invocation_id"] for i in detail["invocations"] if i["tool"] == "get_loan_summary")

    def draft(observations):
        return {"assessment": "Synthetic review.", "observations": observations, "missing": [], "conflicts": [],
                "actions": ["Review the deterministic findings."], "limitations": []}

    cases = [
        ({"interpretation": "A tool ran.", "claim_type": "EXECUTION", "field_ids": [field_id]}, "CLAIM_RECEIPT_REQUIRED"),
        ({"interpretation": "A tool ran.", "claim_type": "EXECUTION", "invocation_ids": ["inv-not-this-run"]}, "CLAIM_RECEIPT_INVALID"),
        ({"interpretation": "The audit is valid.", "claim_type": "AUDIT", "field_ids": [field_id]}, "CLAIM_REFERENCE_MISMATCH"),
        ({"interpretation": "A request exists.", "claim_type": "TASK", "task_ids": ["task-not-this-case"]}, "CLAIM_TASK_INVALID"),
        ({"interpretation": "A value was seen.", "claim_type": "SOURCE"}, "CLAIM_UNSUPPORTED"),
        ({"interpretation": "The tool ran.", "claim_type": "EXECUTION", "invocation_ids": [invocation_id], "finding_id": finding_id}, "CLAIM_REFERENCE_MISMATCH"),
        ({"interpretation": "The correction was approved by the approver.", "claim_type": "SOURCE", "field_ids": [field_id]}, "CLAIM_AUTHORITY_UNSUPPORTED"),
    ]
    for claim, code in cases:
        r = env.client.post(f"/v1/agent-runs/{run['run_id']}/report", headers=CLOSER, json=draft([claim]))
        assert r.status_code == 422 and r.json()["code"] == code, (claim, r.status_code, r.text)

    saved = env.client.post(f"/v1/agent-runs/{run['run_id']}/report", headers=CLOSER, json=draft([
        {"interpretation": "The disclosed fee is supported.", "claim_type": "SOURCE", "field_ids": [field_id]},
        {"interpretation": "The cure finding is server-computed.", "claim_type": "FINANCIAL", "finding_id": finding_id, "field_ids": [field_id]},
        {"interpretation": "The loan summary read completed.", "claim_type": "EXECUTION", "invocation_ids": [invocation_id]},
        {"interpretation": "The audit verification read reported the chain state.", "claim_type": "AUDIT"},
        {"interpretation": "A second binder might exist.", "claim_type": "HYPOTHESIS"},
    ]))
    assert saved.status_code == 200, saved.text
    report = saved.json()
    assert report["claim_support"]["SOURCE"] == 1 and report["claim_support"]["FINANCIAL"] == 1
    assert report["claim_support"]["EXECUTION"] == 1 and report["claim_support"]["AUDIT"] == 1
    assert report["claim_support"]["HYPOTHESIS"] == 1 and report["claim_support"]["validated"] is True
    assert [item["claim_type"] for item in report["model_review"]["observations"]] == [
        "SOURCE", "FINANCIAL", "EXECUTION", "AUDIT", "HYPOTHESIS"]
    assert report["release_allowed"] is False


def test_claim_reviews_are_advisory_and_bound_to_the_stored_report(env):
    from mortgage.services.claim_reviews import claim_type_of

    assert claim_type_of({"finding_id": "fnd-1", "field_ids": []}) == "FINANCIAL"
    assert claim_type_of({"finding_id": "fnd-1", "field_ids": ["fld-1"]}) == "SOURCE"
    assert claim_type_of({"claim_type": "AUDIT"}) == "AUDIT"
    load_cd(env)
    version = env.loan("loan-demo-001")["version"]
    run = start_run(env, kind="external_mcp", caps=EVIDENCE_READ_ONLY, network_name="verdict-evidence-review",
                    inference={"mode": "evidence_review", "provider": "test", "model": "test-model"},
                    max_steps=16, expected_version=version)
    call(env, run, "get_loan_summary", {"loan_id": "loan-demo-001"})
    call(env, run, "list_open_findings", {"loan_id": "loan-demo-001"})
    evidence = call(env, run, "list_evidence", {"loan_id": "loan-demo-001"})["result"]
    artifact = next(item for item in evidence["artifacts"] if item["field_count"]
                    and item["state"] in ("APPLIED", "EVIDENCE_ONLY"))
    inspected = call(env, run, "get_evidence_field", {"artifact_id": artifact["artifact_id"]})["result"]
    call(env, run, "list_loan_tasks", {"loan_id": "loan-demo-001"})
    call(env, run, "verify_audit_receipt", {"loan_id": "loan-demo-001"})
    field_id = inspected["fields"][0]["field_id"]
    draft = {"assessment": "Synthetic review.",
             "observations": [
                 {"interpretation": "The disclosed value is quoted.", "claim_type": "SOURCE", "field_ids": [field_id]},
                 {"interpretation": "A second binder might exist.", "claim_type": "HYPOTHESIS"}],
             "missing": [], "conflicts": [], "actions": ["Review the deterministic findings."], "limitations": []}
    saved = env.client.post(f"/v1/agent-runs/{run['run_id']}/report", headers=CLOSER, json=draft)
    assert saved.status_code == 200, saved.text
    report = saved.json()
    url = f"/v1/agent-runs/{run['run_id']}/claim-reviews"
    body = {"report_hash": report["report_hash"], "claim_group": "observations", "claim_index": 0,
            "classification": "DIRECTLY_SUPPORTED", "note": "Checked the quoted amount against the source line."}

    def remaining():
        page = env.client.get("/v1/portfolio", headers=CLOSER).json()
        item = next(row for row in page["items"] if row["loan_id"] == "loan-demo-001")
        assert item["review_version"] == version
        return item["unreviewed_claims"]

    assert remaining() == 2
    empty = env.client.get(url, headers=CLOSER).json()
    assert empty["report_hash"] == report["report_hash"] and empty["items"] == [] and empty["summary"]["reviewed"] == 0
    assert empty["summary"]["claims"] == 2 and empty["summary"]["DIRECTLY_SUPPORTED"] == 0

    stale = env.client.post(url, headers=CLOSER, json={**body, "report_hash": "0" * 64})
    assert stale.status_code == 409 and stale.json()["code"] == "REPORT_REVISION_CHANGED"
    missing = env.client.post(url, headers=CLOSER, json={**body, "claim_index": 9})
    assert missing.status_code == 422 and missing.json()["code"] == "CLAIM_NOT_FOUND"
    too_long = env.client.post(url, headers=CLOSER, json={**body, "note": "x" * 1001})
    assert too_long.status_code == 422

    first = env.client.post(url, headers=CLOSER, json=body)
    assert first.status_code == 201, first.text
    annotation = first.json()
    assert annotation["claim_type"] == "SOURCE" and annotation["classification"] == "DIRECTLY_SUPPORTED"
    assert annotation["audit_event_id"].startswith("aud-")
    assert remaining() == 1
    second = env.client.post(url, headers=APPROVER, json={
        **body, "claim_index": 1, "classification": "UNABLE_TO_VERIFY", "note": "No second binder is in the inventory."})
    assert second.status_code == 201 and second.json()["claim_type"] == "HYPOTHESIS"

    listing = env.client.get(url, headers=CLOSER).json()
    assert [item["claim_index"] for item in listing["items"]] == [0, 1]
    assert remaining() == 0
    assert listing["summary"]["reviewed"] == 2 and listing["summary"]["claims"] == 2
    assert listing["summary"]["DIRECTLY_SUPPORTED"] == 1 and listing["summary"]["UNABLE_TO_VERIFY"] == 1

    unchanged = env.client.get(f"/v1/agent-runs/{run['run_id']}/report", headers=CLOSER).json()
    assert unchanged["report_hash"] == report["report_hash"]
    assert unchanged["model_review"] == report["model_review"]
    audit = env.client.get("/v1/loans/loan-demo-001/audit", headers=AUDITOR).json()["items"]
    events = [item for item in audit if item["event_type"] == "evidence.claim_reviewed"]
    assert [item["details"]["report_hash"] for item in events] == [report["report_hash"]] * 2
    assert {item["details"]["classification"] for item in events} == {"DIRECTLY_SUPPORTED", "UNABLE_TO_VERIFY"}
    assert {item["details"]["claim_review_id"] for item in events} == {
        annotation["claim_review_id"], second.json()["claim_review_id"]}

    assert env.client.get(url, headers=OTHER).status_code == 404
    assert env.client.post(url, headers=OTHER, json=body).status_code == 404
    run_headers = {"Authorization": f"Bearer {run['run_token']}"}
    assert env.client.post(url, headers=run_headers, json=body).status_code == 401


def test_evidence_request_origin_is_validated_and_stored(env):
    load_cd(env)
    version = env.loan("loan-demo-001")["version"]
    run = start_run(env, kind="external_mcp", caps=EVIDENCE_READ_ONLY, network_name="verdict-evidence-review",
                    inference={"mode": "evidence_review", "provider": "test", "model": "test-model"},
                    max_steps=16, expected_version=version)
    call(env, run, "get_loan_summary", {"loan_id": "loan-demo-001"})
    findings = call(env, run, "list_open_findings", {"loan_id": "loan-demo-001"})["result"]
    evidence = call(env, run, "list_evidence", {"loan_id": "loan-demo-001"})["result"]
    artifact = next(item for item in evidence["artifacts"] if item["field_count"]
                    and item["state"] in ("APPLIED", "EVIDENCE_ONLY"))
    inspected = call(env, run, "get_evidence_field", {"artifact_id": artifact["artifact_id"]})["result"]
    call(env, run, "list_loan_tasks", {"loan_id": "loan-demo-001"})
    call(env, run, "verify_audit_receipt", {"loan_id": "loan-demo-001"})
    field_id = inspected["fields"][0]["field_id"]
    finding_id = findings["findings"][0]["finding_id"]
    draft = {"assessment": "Synthetic review.", "observations": [
        {"interpretation": "The quoted fee is supported.", "claim_type": "SOURCE", "field_ids": [field_id]},
        {"interpretation": "The zero-tolerance finding is server-computed.", "claim_type": "FINANCIAL",
         "finding_id": finding_id}],
        "missing": [], "conflicts": [], "actions": ["Review the deterministic findings."], "limitations": []}
    saved = env.client.post(f"/v1/agent-runs/{run['run_id']}/report", headers=CLOSER, json=draft)
    assert saved.status_code == 200, saved.text
    report = saved.json()
    origin = {"run_id": run["run_id"], "report_hash": report["report_hash"],
              "claim_group": "observations", "claim_index": 0, "field_ids": [field_id]}
    title = next(item["principal_id"] for item in
                 env.client.get("/v1/directory", headers=CLOSER).json()["counterparties"] if item["role"] == "title_peer")
    invite = {"kind": "TITLE_FEE_REVISION", "assignee_principal_id": title,
              "finding_id": finding_id, "origin": origin}
    url = "/v1/loans/loan-demo-001/tasks"

    def invite_with(body, key):
        return env.client.post(url, headers={**CLOSER, "Idempotency-Key": key}, json=body)

    changed = invite_with({**invite, "origin": {**origin, "report_hash": "0" * 64}}, "origin-bad-hash")
    assert changed.status_code == 422 and changed.json()["code"] == "ORIGIN_REPORT_CHANGED", changed.text
    outside = invite_with({**invite, "origin": {**origin, "field_ids": ["fld-not-in-claim"]}}, "origin-bad-field")
    assert outside.status_code == 422 and outside.json()["code"] == "ORIGIN_INVALID"
    no_claim = invite_with({**invite, "origin": {**origin, "claim_index": 9}}, "origin-bad-index")
    assert no_claim.status_code == 422 and no_claim.json()["code"] == "ORIGIN_INVALID"

    created = invite_with(invite, "origin-ok")
    assert created.status_code == 201, created.text
    task_id = created.json()["task_id"]
    task = env.client.get(f"/v1/tasks/{task_id}", headers=CLOSER).json()
    assert task["origin"] == {"run_id": run["run_id"], "report_hash": report["report_hash"],
                              "claim_group": "observations", "claim_type": "SOURCE",
                              "claim_index": 0, "field_ids": [field_id]}
    assert task["finding_id"] == finding_id


def test_mcp_rejects_non_run_tokens(env):
    assert env.client.post("/mcp", json={}).status_code == 503  # transport not started outside the app lifespan
    with env.client as c:
        r = c.post("/mcp", headers={**CLOSER, "Accept": "application/json, text/event-stream", "Content-Type": "application/json"},
                   json={"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}})
        assert "get_loan_summary" not in r.text
        assert r.status_code == 401 and r.headers["www-authenticate"].startswith("Bearer")
        evil = c.post("/mcp", headers={**CLOSER, "Host": "evil.example", "Accept": "application/json, text/event-stream",
                                       "Content-Type": "application/json"}, json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
        assert evil.status_code in (400, 421)
