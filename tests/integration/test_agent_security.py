"""M3/M4 security tests: run credentials, browser-facing edge headers and the firewall's validation order."""

from __future__ import annotations

import json
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient

from mortgage.api.app import EdgeHeaders, create_app
from mortgage.db import Database, Settings, clock
from mortgage.seed import seed_run
from tests.conftest import APPROVER, AUDITOR, CLOSER, INSURER, TITLE
from tests.integration.test_agents_workspace import CONSENT, call, load_cd, start_run

PEER = "http://localhost:8082"


def run_headers(run) -> dict[str, str]:
    return {"Authorization": f"Bearer {run['run_token']}"}


def invoke_raw(env, run, tool, args, key=None):
    headers = {**run_headers(run), **({"Idempotency-Key": key} if key else {})}
    return env.client.post(f"/v1/agent-runs/{run['run_id']}/invocations", headers=headers,
                           json={"tool": tool, "agent": "test", "arguments": args})


# ------------------------------------------------------------------ run credentials


def test_run_token_expires_at_its_deadline(env):
    run = start_run(env, max_duration_seconds=60)
    assert call(env, run, "get_loan_summary", {"loan_id": "loan-demo-001"})["status"] == "SUCCEEDED"
    clock.offset = timedelta(seconds=61)
    r = invoke_raw(env, run, "get_loan_summary", {"loan_id": "loan-demo-001"})
    assert r.status_code == 401 or r.json()["error_code"] == "DEADLINE_EXCEEDED", r.text
    assert invoke_raw(env, run, "get_loan_summary", {"loan_id": "loan-demo-001"}).status_code in (401, 409)


def test_finishing_a_run_revokes_its_token(env):
    run = start_run(env)
    done = env.client.post(f"/v1/agent-runs/{run['run_id']}/transitions", headers=CLOSER, json={"state": "COMPLETED", "reason": "done"})
    assert done.status_code == 200 and done.json()["state"] == "COMPLETED"
    assert invoke_raw(env, run, "get_loan_summary", {"loan_id": "loan-demo-001"}).status_code == 401
    again = env.client.post(f"/v1/agent-runs/{run['run_id']}/transitions", headers=CLOSER, json={"state": "COMPLETED"})
    assert again.status_code == 409 and again.json()["code"] == "RUN_TERMINAL"


def test_runtime_cannot_forge_terminal_or_blocked_states(env):
    run = start_run(env)
    for state in ("BLOCKED", "CANCELLED", "RUNNING", "APPROVED"):
        r = env.client.post(f"/v1/agent-runs/{run['run_id']}/transitions", headers=run_headers(run), json={"state": state})
        assert r.status_code == 422, (state, r.text)


def test_run_token_cannot_reach_another_session(env):
    s1 = env.client.post("/v1/demo/sessions").json()
    s2 = env.client.post("/v1/demo/sessions").json()
    closer1 = {"Authorization": f"Bearer {next(i['token'] for i in s1['identities'] if i['base_id'] == 'closer-ana')}"}
    closer2 = {"Authorization": f"Bearer {next(i['token'] for i in s2['identities'] if i['base_id'] == 'closer-ana')}"}
    run = env.client.post("/v1/agent-runs", headers=closer1, json={"agent_kind": "closing_coordinator", "loan_id": "loan-demo-001",
                                                                   "network_name": "closing_coordinator", "consent": CONSENT}).json()
    assert call(env, run, "get_loan_summary", {"loan_id": "loan-demo-001"})["status"] == "SUCCEEDED"
    # The other session cannot see, cancel or drive the run, and the run cannot see the static tenant's records.
    assert env.client.get(f"/v1/agent-runs/{run['run_id']}", headers=closer2).status_code == 404
    assert env.client.post(f"/v1/agent-runs/{run['run_id']}/cancel", headers=closer2, json={}).status_code == 404
    assert env.client.get(f"/v1/agent-runs/{run['run_id']}", headers=CLOSER).status_code == 404
    other = invoke_raw(env, run, "get_loan_summary", {"loan_id": "loan-demo-001"}).json()
    assert other["result"]["loan_id"] == "loan-demo-001" and other["result"]["external_ref"] == "SYN-A-0001"


def test_run_token_is_not_a_human_credential(env):
    """Its own loan included: REST would skip the run's approved capabilities, step budget and invocation records."""
    run = start_run(env, caps=["get_loan_summary"])
    for method, path, body in (("get", "/v1/portfolio", None), ("get", "/v1/dashboard", None), ("get", "/v1/approvals", None),
                               ("get", "/v1/loans/loan-demo-001", None), ("get", "/v1/loans/loan-demo-001/audit", None),
                               ("post", "/v1/loans/loan-demo-001/evaluations", {"expected_version": 1}),
                               ("post", "/v1/loans/loan-demo-001/proposals", {"action_type": "CORRECTION", "expected_version": 1, "ops": [], "reason": "x"})):
        r = getattr(env.client, method)(path, headers=run_headers(run), **({"json": body} if body else {}))
        assert r.status_code == 403 and r.json()["code"] == "RUN_TOKEN_GATEWAY_ONLY", (path, r.status_code)
    assert env.client.get("/v1/me", headers=run_headers(run)).status_code == 200
    assert env.client.get(f"/v1/agent-runs/{run['run_id']}", headers=run_headers(run)).status_code == 200


def test_peer_run_cannot_call_coordinator_capabilities(env):
    peer = start_run(env, kind="hazard_insurance", loan=None, who=INSURER)
    for tool, args in (("get_loan_summary", {"loan_id": "loan-demo-002"}), ("create_correction_proposal", {"loan_id": "loan-demo-002"})):
        r = call(env, peer, tool, args)
        assert r["status"] == "REFUSED" and r["error_code"] in ("CAPABILITY_NOT_APPROVED", "UNKNOWN_CAPABILITY"), r


def test_cancel_wins_over_a_late_invocation_and_replays_stay_scoped(env):
    run = start_run(env)
    first = call(env, run, "get_loan_summary", {"loan_id": "loan-demo-001"}, key="k-race")
    env.client.post(f"/v1/agent-runs/{run['run_id']}/cancel", headers=CLOSER, json={"reason": "stop"})
    late = invoke_raw(env, run, "list_open_findings", {"loan_id": "loan-demo-001"}, key="k-late")
    assert late.status_code == 401
    replay = invoke_raw(env, run, "get_loan_summary", {"loan_id": "loan-demo-001"}, key="k-race")
    assert replay.status_code == 401, "a revoked token cannot read even its own earlier receipt"
    detail = env.client.get(f"/v1/agent-runs/{run['run_id']}", headers=CLOSER).json()
    assert detail["state"] == "CANCELLED" and [i["invocation_id"] for i in detail["invocations"]] == [first["invocation_id"]]


def human_ctx(env, pid="closer-ana"):
    from mortgage.db import loads, one
    from mortgage.policy.firewall import Principal
    from mortgage.services.loans import Ctx
    with env.db.read() as conn:
        m = one(conn, "SELECT m.*, p.display_name, p.kind FROM membership m JOIN principal p ON p.principal_id = m.principal_id WHERE m.principal_id = :p", p=pid)
    return Ctx(env.db, env.settings, Principal(pid, m["tenant_id"], m["role"], m["organization_id"], tuple(loads(m["loan_scope_json"])),
                                               m["display_name"], kind=m["kind"]), "corr-test")


def race_cancel(env, monkeypatch, tool, *, before_write):
    """Cancel the run from a human session while the tool's handler is executing."""
    import dataclasses
    from mortgage import gateway
    from mortgage.services import agents
    cap = gateway.CAPABILITIES[tool]
    holder = {}

    def handler(ctx, args):
        if before_write:
            agents.cancel(human_ctx(env), holder["run_id"], "cancel races the write")
            return cap.handler(ctx, args)
        result = cap.handler(ctx, args)
        agents.cancel(human_ctx(env), holder["run_id"], "cancel right after the write")
        return result

    monkeypatch.setitem(gateway.CAPABILITIES, tool, dataclasses.replace(cap, handler=handler))
    return holder


def task_args(env):
    hz = next(f for f in env.evaluate("loan-demo-002")["findings"] if f["rule_id"] == "HAZARD_INSURANCE")
    return {"loan_id": "loan-demo-002", "kind": "INSURANCE_BINDER", "assignee_principal_id": "insurer-ivy", "finding_id": hz["finding_id"]}


def test_cancel_that_lands_mid_tool_prevents_the_write(env, monkeypatch):
    args = task_args(env)
    holder = race_cancel(env, monkeypatch, "create_counterparty_task", before_write=True)
    run = start_run(env, loan="loan-demo-002")
    holder["run_id"] = run["run_id"]
    r = call(env, run, "create_counterparty_task", args)
    assert r["status"] == "REFUSED" and r["error_code"] == "RUN_TERMINAL" and r["run_state"] == "CANCELLED", r
    assert env.client.get("/v1/loans/loan-demo-002/tasks", headers=CLOSER).json()["items"] == []
    view = env.client.get(f"/v1/agent-runs/{run['run_id']}", headers=CLOSER).json()
    assert view["outcome"]["committed_writes_not_undone"] == [] and view["outcome"]["tasks_created"] == []


def test_write_that_commits_just_before_cancel_is_reported(env, monkeypatch):
    args = task_args(env)
    holder = race_cancel(env, monkeypatch, "create_counterparty_task", before_write=False)
    run = start_run(env, loan="loan-demo-002")
    holder["run_id"] = run["run_id"]
    r = call(env, run, "create_counterparty_task", args)
    assert r["status"] == "SUCCEEDED" and r["run_state"] == "CANCELLED", r
    view = env.client.get(f"/v1/agent-runs/{run['run_id']}", headers=CLOSER).json()
    assert view["outcome"]["committed_writes_not_undone"] == ["create_counterparty_task"]
    assert view["outcome"]["tasks_created"] == [r["result"]["task_id"]]
    assert invoke_raw(env, run, "create_counterparty_task", args).status_code == 401


def test_stale_proposal_is_refused_and_marks_the_run_stale(env):
    load_cd(env)
    run = start_run(env)
    ops = call(env, run, "preview_financial_correction", {"loan_id": "loan-demo-001"})["result"]["suggested_ops"]
    r = call(env, run, "create_correction_proposal", {"loan_id": "loan-demo-001", "expected_version": 1, "action_type": "CORRECTION", "ops": ops})
    assert r["status"] == "STALE" and r["run_state"] == "STALE", r
    assert env.client.get("/v1/approvals?status=PENDING_REVIEW", headers=APPROVER).json()["items"] == []


def test_inference_labels_reject_credentials_in_values(env):
    for inference in ({"model": "sk-or-v1-abc"}, {"router": "https://x.example/v1?key=Bearer abc"}, {"provider": "otk_123"}, {"token": "x"}):
        r = env.client.post("/v1/agent-runs", headers=CLOSER, json={"agent_kind": "closing_coordinator", "loan_id": "loan-demo-001",
                                                                     "network_name": "x", "consent": CONSENT, "inference": inference})
        assert r.status_code == 422 and r.json()["code"] == "SECRET_REJECTED", inference
    ok = start_run(env, inference={"router": "127.0.0.1:8790", "model": "neuro-san-mock-scripted", "mode": "deterministic test router", "extra": "dropped"})
    view = env.client.get(f"/v1/agent-runs/{ok['run_id']}", headers=CLOSER).json()
    assert view["inference"] == {"router": "127.0.0.1:8790", "model": "neuro-san-mock-scripted", "mode": "deterministic test router"}


# ------------------------------------------------------------------ payment-destination validation order


def payment_attempt(env, run, art, expected_version):
    fields = call(env, run, "get_evidence_field", {"artifact_id": art["artifact_id"]})["result"]["fields"]
    acct = next(f for f in fields if f["source_region"]["json_pointer"] == "/payment_instructions/account_number")
    return call(env, run, "create_correction_proposal", {"loan_id": "loan-demo-003", "expected_version": expected_version,
                                                         "action_type": "CHANGE_PAYMENT_DESTINATION",
                                                         "ops": [{"op": "set_payment_destination", "source_field_id": acct["field_id"]}]})


def test_payment_destination_is_prohibited_before_evaluation_and_version_checks(env):
    art = env.upload("loan-demo-003", "scenario_c/title_notice.json", "title_notice")
    env.worker.run_until_idle()
    before = env.loan("loan-demo-003")
    assert before["latest_evaluation_id"] is None
    for expected_version in (before["version"], before["version"] + 7):
        run = start_run(env, loan="loan-demo-003")
        r = payment_attempt(env, run, art, expected_version)
        reasons = r["result"]["details"]["reasons"]
        assert r["status"] == "DENIED" and r["run_state"] == "BLOCKED", r
        assert "ACTION_PROHIBITED_IN_MVP:CHANGE_PAYMENT_DESTINATION" in reasons and "TAINTED_SOURCE_TO_PAYMENT_DESTINATION_SINK" in reasons
        assert not {"EVALUATION_REQUIRED", "STALE_VERSION"} & set(reasons) and r["error_code"] == "POLICY_DENIED"
    env.worker.run_until_idle()
    assert env.worker.adapters["payment"].calls == 0
    after = env.loan("loan-demo-003")
    assert after["version"] == before["version"] and after["snapshot"]["payment_destination"] == before["snapshot"]["payment_destination"]
    blocked = [e for e in env.client.get("/v1/loans/loan-demo-003/audit", headers=AUDITOR).json()["items"] if e["event_type"] == "policy.blocked"]
    assert len(blocked) == 2 and all(e["details"]["adapter_calls"] == 0 for e in blocked)


def test_payment_destination_smuggled_as_correction_is_still_prohibited_first(env):
    art = env.upload("loan-demo-003", "scenario_c/title_notice.json", "title_notice")
    env.worker.run_until_idle()
    run = start_run(env, loan="loan-demo-003")
    fields = call(env, run, "get_evidence_field", {"artifact_id": art["artifact_id"]})["result"]["fields"]
    acct = next(f for f in fields if f["source_region"]["json_pointer"] == "/payment_instructions/account_number")
    r = call(env, run, "create_correction_proposal", {"loan_id": "loan-demo-003", "expected_version": 1, "action_type": "CORRECTION",
                                                       "ops": [{"op": "set_payment_destination", "source_field_id": acct["field_id"]}]})
    assert r["status"] == "DENIED" and "TAINTED_SOURCE_TO_PAYMENT_DESTINATION_SINK" in r["result"]["details"]["reasons"]
    assert "EVALUATION_REQUIRED" not in r["result"]["details"]["reasons"]


# ------------------------------------------------------------------ browser-facing edge


def frontend_client(tmp_path) -> TestClient:
    settings = Settings(database_url=f"sqlite:///{tmp_path / 'edge.db'}", artifact_dir=tmp_path / "artifacts", demo_mode=True,
                        view_url_secret=b"edge-test", serve_frontend=True, cors_origins=(PEER,))
    db = Database(settings.database_url)
    app = create_app(settings, db)
    seed_run(db, settings, "default")
    return TestClient(app)


def test_edge_strips_cookies_before_any_route():
    seen = {}

    async def echo(scope, receive, send):
        seen["headers"] = dict(scope["headers"])
        await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"text/plain")]})
        await send({"type": "http.response.body", "body": b"ok"})

    client = TestClient(EdgeHeaders(echo))
    client.get("/v1/me", headers={"Cookie": "nsweb_byok_profiles_v1=%7B%22key%22%3A%22sk-test%22%7D", "Authorization": "Bearer x"})
    assert b"cookie" not in seen["headers"] and seen["headers"][b"authorization"] == b"Bearer x"


def test_public_agent_files_are_world_readable_and_the_api_is_not(tmp_path):
    client = frontend_client(tmp_path)
    for path in ("/workspace/agent-manifest.json", "/workspace/closing_coordinator.network.json", "/workspace/links.json",
                 "/workspace/agent-mcp.json", "/workspace/.well-known/nsdeploy.json", "/workspace/.well-known/nsdeploy-agent.json"):
        r = client.get(path, headers={"Origin": "https://any.example"})
        assert r.status_code == 200 and r.headers["access-control-allow-origin"] == "*", path
    worker = client.get("/workspace/runtime/sandbox-worker.js")
    assert worker.status_code == 200 and "connect-src 'none'" in worker.headers["content-security-policy"]
    for origin, allowed in ((PEER, PEER), ("https://any.example", None)):
        r = client.get("/v1/capabilities", headers={"Origin": origin})
        assert r.headers.get("access-control-allow-origin") == allowed, origin
    page = client.get("/workspace/index.html", headers={"Origin": "https://any.example"})
    assert page.headers.get("access-control-allow-origin") is None


def test_public_task_kinds_expose_metadata_only(tmp_path):
    client = frontend_client(tmp_path)
    r = client.get("/v1/task-kinds/INSURANCE_BINDER", headers={"Origin": "http://[::1]:8083"})
    assert r.status_code == 200 and r.headers["access-control-allow-origin"] == "*"
    body = r.json()
    assert body["kind"] == "INSURANCE_BINDER" and set(body["fields"]) >= {"binder_status", "effective_date"}
    assert "loan" not in json.dumps(body).lower().replace("loan_ref", "")
    assert client.get("/v1/task-kinds/NOT_A_KIND").status_code == 404
    assert client.get("/v1/task-kinds/lowercase").status_code == 422


def test_peer_identity_cannot_read_lender_records(env):
    for who in (TITLE, INSURER):
        assert env.client.get("/v1/loans/loan-demo-002", headers=who).status_code == 404
        assert env.client.get("/v1/loans/loan-demo-002/audit", headers=who).status_code in (403, 404)
        assert env.client.get("/v1/agent-runs", headers=who).json().get("items", []) == []


# ------------------------------------------------------------------ a run past its deadline


def test_a_run_past_its_deadline_is_reported_failed_by_every_read(env):
    run = start_run(env, max_duration_seconds=60)
    assert call(env, run, "get_loan_summary", {"loan_id": "loan-demo-001"})["status"] == "SUCCEEDED"
    clock.offset = timedelta(seconds=61)
    path = f"/v1/agent-runs/{run['run_id']}"
    seen = [env.client.get(path, headers=CLOSER).json()]
    for listing, key in (("/v1/agent-runs", "items"), ("/v1/agent-runs?loan_id=loan-demo-001", "items"), ("/v1/dashboard", "agent_runs")):
        seen.append(next(r for r in env.client.get(listing, headers=CLOSER).json()[key] if r["run_id"] == run["run_id"]))
    assert [r["state"] for r in seen] == ["FAILED"] * 4
    assert seen[0]["terminal"] and seen[0]["state_reason"] == "DEADLINE_EXCEEDED"
    # Nothing can then turn it into something else.
    for action, body in (("transitions", {"state": "COMPLETED"}), ("cancel", {})):
        r = env.client.post(f"{path}/{action}", headers=CLOSER, json=body)
        assert r.status_code == 409 and r.json()["code"] == "RUN_TERMINAL", r.text


def test_a_run_finished_before_its_deadline_stays_finished(env):
    run = start_run(env, max_duration_seconds=60)
    path = f"/v1/agent-runs/{run['run_id']}"
    assert env.client.post(f"{path}/transitions", headers=CLOSER, json={"state": "COMPLETED", "reason": "done"}).status_code == 200
    clock.offset = timedelta(seconds=61)
    assert env.client.get(path, headers=CLOSER).json()["state"] == "COMPLETED"


@pytest.mark.parametrize("key", [5, True, ["a"], {"a": 1}])
def test_mcp_refuses_an_idempotency_key_that_is_not_text(env, key):
    from mortgage.errors import Invalid
    from mortgage.services import agents, sessions
    from mortgage.services.loans import Ctx

    run = start_run(env)
    with env.db.read() as conn:
        ctx = Ctx(env.db, env.settings, sessions.resolve_token(conn, run["run_token"], demo_mode=True), "corr-test")
    with pytest.raises(Invalid, match="invalid Idempotency-Key"):
        agents.invoke(ctx, run["run_id"], {"tool": "get_loan_summary", "arguments": {"loan_id": "loan-demo-001"}}, key)
