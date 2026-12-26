"""Ordinary cases run through the HTTP contracts without using demo loan records."""

import base64
import json
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from threading import Event

import pytest
from fastapi.testclient import TestClient

from mortgage import gateway, organizations
from mortgage.api.app import create_app
from mortgage.db import ROOT, Database, Settings, execute, one
from mortgage.errors import Conflict
from mortgage.worker.main import Worker
from tools.make_disclosure_pdf import build


def auth(identity, key=None):
    headers = {"Authorization": f"Bearer {identity['token']}"}
    if key is not None:
        headers["Idempotency-Key"] = key
    return headers


def read(response, status=200):
    assert response.status_code == status, response.text
    return response.json()


@pytest.mark.parametrize("mime", ["application/json", "application/pdf"])
def test_workflow_from_empty_database(tmp_path, mime, monkeypatch):
    settings = Settings(f"sqlite:///{tmp_path / 'workspace.db'}", tmp_path / "artifacts", False, b"test-only")
    db = Database(settings.database_url)
    sample = ROOT / "fixtures" / "synthetic" / "scenario_a"
    baseline = json.loads((sample / "loan.json").read_bytes())
    disclosure = json.loads((sample / "closing_disclosure.json").read_bytes())
    disclosure["loan_external_ref"] = "SYN-WORKSPACE-77"
    disclosure["closing_disclosure"]["fees"][2]["amount_minor"] += 200
    if mime == "application/pdf":
        pdf = tmp_path / "disclosure.pdf"
        build(disclosure, pdf)
        data = pdf.read_bytes()
    else:
        data = json.dumps(disclosure).encode()
    artifact = {"kind": "closing_disclosure", "mime": mime, "filename": "synthetic-disclosure",
                "content_base64": base64.b64encode(data).decode()}
    terms = {key: baseline["loan"][key] for key in ("closing_date", "principal_minor", "note_rate_pct", "payment_minor", "term_months")}

    with TestClient(create_app(settings, db)) as client:
        assert client.get("/readyz").status_code == 200
        assert client.post("/v1/demo/sessions").status_code == 404
        assert client.get("/v1/loans").status_code == 401
        tenant = organizations.initialize(db, "Synthetic closing office")["tenant_id"]
        closer, approver, peer = [organizations.enroll(db, tenant, role, role, role, 1)
                                 for role in ("closer", "approver", "insurance_peer")]
        other_peer = organizations.enroll(db, tenant, "other-insurer", "Other insurer", "insurance_peer", 1)
        other_tenant = organizations.initialize(db, "Separate synthetic organization")["tenant_id"]
        outsider = organizations.enroll(db, other_tenant, "outsider", "Other closer", "closer", 1)
        assert read(client.get("/v1/loans", headers=auth(closer)))["items"] == []
        with pytest.raises(Conflict):
            organizations.enroll(db, tenant, "CLOSER", "Same subject", "approver", 1)
        assert client.get("/v1/loans", headers={"Authorization": f"Bearer demo:{closer['principal_id']}"}).status_code == 401
        create = {"external_ref": disclosure["loan_external_ref"], "terms": terms}
        assert client.post("/v1/loans", headers=auth(approver, "deny"), json=create).status_code == 403
        assert client.post("/v1/loans", headers=auth(closer, "float"),
                           json={**create, "terms": {**terms, "note_rate_pct": 7.0}}).status_code == 422
        assert client.post("/v1/loans", headers=auth(closer, "zero"),
                           json={**create, "terms": {**terms, "principal_minor": 0}}).status_code == 422
        loan = read(client.post("/v1/loans", headers=auth(closer, "create"), json=create), 201)
        loan_id = loan["loan_id"]
        path = f"/v1/loans/{loan_id}"
        assert loan["version"] == 1 and not loan["release_allowed"]
        assert read(client.post("/v1/loans", headers=auth(closer, "create"), json=create), 201)["idempotent_replay"]
        assert read(client.post("/v1/loans", headers=auth(closer, "duplicate"), json=create), 409)["code"] == "LOAN_REF_EXISTS"
        assert read(client.get("/v1/loans?q=workspace-77&readiness=COLLECTING", headers=auth(closer)))["items"][0]["loan_id"] == loan_id
        assert read(client.get("/v1/loans?q=%25", headers=auth(closer)))["items"] == []
        assert client.get(path, headers=auth(outsider)).status_code == 404
        assert read(client.post(path + "/artifacts", headers=auth(closer), json=artifact), 409)["code"] == "ESTIMATE_REQUIRED"
        assert read(client.post(path + "/artifacts", headers=auth(closer), json={**artifact, "mime": "text/csv"}), 422)["code"] == "ARTIFACT_MIME"
        patch_body = {"expected_version": 1, "loan_estimate": baseline["disclosures"]["le"]}
        with ThreadPoolExecutor(max_workers=2) as threads:
            edits = list(threads.map(lambda key: client.patch(path, headers=auth(closer, key), json=patch_body),
                                     ("estimate-one", "estimate-two")))
        assert sorted(response.status_code for response in edits) == [200, 409]
        edited = next(response.json() for response in edits if response.status_code == 200)
        assert edited["version"] == 2 and edited["readiness"] == "COLLECTING"
        assert read(client.patch(path, headers=auth(closer, "stale"),
                                 json={"expected_version": 1, "terms": terms}), 409)["code"] == "STALE_VERSION"

        upload = read(client.post(path + "/artifacts", headers=auth(closer), json=artifact), 202)
        assert read(client.get("/v1/loans?readiness=HELD", headers=auth(closer)))["items"][0]["loan_id"] == loan_id
        assert read(client.get("/v1/loans?readiness=COLLECTING", headers=auth(closer)))["items"] == []
        assert Worker(db, replace(settings, demo_mode=True)).claim() is None
        Worker(db, settings).run_until_idle()
        fields = read(client.get(f"/v1/artifacts/{upload['artifact_id']}/evidence", headers=auth(closer)))
        assert fields["processing"]["state"] == "APPLIED"
        assert {field["source_region"]["page"] for field in fields["fields"]} == {1 if mime == "application/pdf" else None}
        assert read(client.patch(path, headers=auth(closer, "locked"),
                                 json={"expected_version": 3, "terms": terms}), 409)["code"] == "DRAFT_LOCKED"
        evaluation = read(client.post(path + "/evaluations", headers=auth(closer), json={"expected_version": 3}))
        assert evaluation["demo_mode"] is False
        assert evaluation["amounts"]["trid_cure_minor"] == 61700
        assert evaluation["amounts"]["finance_charge_understatement_minor"] == 49700

        run = read(client.post("/v1/agent-runs", headers=auth(closer), json={
            "agent_kind": "external_mcp", "loan_id": loan_id, "network_name": "workspace-contract-test",
            "consent": {"granted": True}, "inference": {"mode": "external_model"},
            "capabilities": ["get_loan_summary", "list_open_findings", "get_evidence_field", "preview_financial_correction",
                             "create_counterparty_task", "create_correction_proposal"],
        }), 201)
        agent = {"token": run["run_token"]}

        contract = read(client.get(f"/v1/agent-runs/{run['run_id']}/model-contract", headers=auth(agent)))
        assert contract["loan_id"] == loan_id and contract["release_allowed"] is False
        assert {tool["name"] for tool in contract["tools"]} == set(run["approved_capabilities"])
        denied = client.post(contract["invocation_path"], headers=auth(agent),
                             json={"tool": "create_correction_proposal", "arguments": {"loan_id": loan_id}})
        assert read(denied, 422)["code"] == "IDEMPOTENCY_KEY_REQUIRED"

        def invoke(tool, arguments, key=None):
            receipt = read(client.post(f"/v1/agent-runs/{run['run_id']}/invocations", headers=auth(agent, key),
                                       json={"tool": tool, "arguments": arguments}))
            assert receipt["status"] == "SUCCEEDED", receipt
            return receipt["result"]

        assert invoke("get_loan_summary", {"loan_id": loan_id})["loan_id"] == loan_id
        assert invoke("list_open_findings", {"loan_id": loan_id})["amounts"]["trid_cure_minor"] == 61700
        assert invoke("get_evidence_field", {"artifact_id": upload["artifact_id"]})["fields"]
        assert client.get(path, headers=auth(agent)).status_code == 403
        task_tool = "create_counterparty_task"
        task_args = {"loan_id": loan_id, "kind": "INSURANCE_BINDER", "assignee_principal_id": peer["principal_id"]}
        invocation_path = f"/v1/agent-runs/{run['run_id']}/invocations"
        entered, unblocked = Event(), Event()
        capability = gateway.CAPABILITIES[task_tool]

        def pause_task(ctx, args):
            entered.set()
            assert unblocked.wait(timeout=5)
            return capability.handler(ctx, args)

        with monkeypatch.context() as patch, ThreadPoolExecutor(max_workers=1) as threads:
            patch.setitem(gateway.CAPABILITIES, task_tool, replace(capability, handler=pause_task))
            pending = threads.submit(invoke, task_tool, task_args, "task")
            try:
                assert entered.wait(timeout=3)
                duplicate = client.post(invocation_path, headers=auth(agent, "task"), json={"tool": task_tool, "arguments": task_args})
                assert read(duplicate, 409)["code"] == "INVOCATION_OUTCOME_UNKNOWN"
                mismatch = client.post(invocation_path, headers=auth(agent, "task"),
                                       json={"tool": task_tool, "arguments": {**task_args, "assignee_principal_id": other_peer["principal_id"]}})
                assert read(mismatch, 409)["code"] == "IDEMPOTENCY_MISMATCH"
            finally:
                unblocked.set()
            task = pending.result()
        replay = read(client.post(invocation_path, headers=auth(agent, "task"), json={"tool": task_tool, "arguments": task_args}))
        assert replay["replayed"] and replay["result"]["task_id"] == task["task_id"]
        with db.read() as conn:
            assert one(conn, "SELECT COUNT(*) AS n FROM task")["n"] == 1
            assert one(conn, "SELECT COUNT(*) AS n FROM agent_invocation_claim")["n"] == 0
        task_path = f"/v1/tasks/{task['task_id']}"
        assert client.get(path, headers=auth(peer)).status_code == 403
        assert client.get(task_path, headers=auth(other_peer)).status_code == 404
        assert read(client.get(task_path, headers=auth(peer)))["loan_ref"] == disclosure["loan_external_ref"]
        read(client.post(task_path + "/submissions", headers=auth(peer, "bind"),
                         json={"fields": {"binder_status": "BOUND", "coverage_amount_minor": 42000000,
                                          "annual_premium_minor": 150000, "effective_date": "2026-12-10"}}), 201)
        Worker(db, settings).run_until_idle()

        current = read(client.get(path, headers=auth(closer)))
        preview = read(client.get(path + "/correction-preview", headers=auth(closer)))
        proposal = invoke("create_correction_proposal", {
            "loan_id": loan_id, "action_type": "CORRECTION", "expected_version": current["version"],
            "evaluation_id": preview["evaluation_id"],
            "ops": preview["suggested_ops"], "reason": "Deterministic correction",
        }, "proposal")
        assert proposal["status"] == "PENDING_REVIEW"
        denied = client.post(invocation_path, headers=auth(agent, "second-write"),
                             json={"tool": task_tool, "arguments": task_args})
        assert read(denied, 403)["code"] == "HUMAN_APPROVAL_BOUNDARY"
        decision = {"decision": "APPROVE", "expected_version": current["version"], "intent_hash": proposal["intent_hash"]}
        path_decision = f"/v1/proposals/{proposal['proposal_id']}/decisions"
        for identity in (closer, agent):
            assert client.post(path_decision, headers=auth(identity, "denied"), json=decision).status_code == 403
        outcome = read(client.post(path_decision, headers=auth(approver, "approve"), json=decision))
        assert outcome["proposal_status"] == "APPROVED"
        assert read(client.post(path_decision, headers=auth(approver, "approve"), json=decision))["idempotent_replay"]
        Worker(db, settings).run_until_idle()
        final = read(client.get(path, headers=auth(closer)))
        assert final["snapshot"]["cure_credit_minor"] == 61700
        assert final["readiness"] == "REVIEW_READY" and not final["release_allowed"]
        ready_body = {"action_type": "READY_FOR_EXTERNAL_REVIEW", "expected_version": final["version"], "ops": [],
                      "reason": "Synthetic reconciliation and evidence complete"}
        with ThreadPoolExecutor(max_workers=2) as threads:
            proposals = list(threads.map(lambda _: read(client.post(path + "/proposals", headers=auth(closer, "ready"),
                                                                    json=ready_body), 201), range(2)))
        assert proposals[0]["proposal_id"] == proposals[1]["proposal_id"]
        assert sum(bool(result.get("idempotent_replay")) for result in proposals) == 1
        readiness = proposals[0]
        ready_decision = {"decision": "APPROVE", "expected_version": final["version"], "intent_hash": readiness["intent_hash"]}
        ready_path = f"/v1/proposals/{readiness['proposal_id']}/decisions"
        with ThreadPoolExecutor(max_workers=2) as threads:
            decisions = list(threads.map(lambda _: read(client.post(ready_path, headers=auth(approver, "approve-ready"),
                                                                     json=ready_decision)), range(2)))
        assert decisions[0]["decision_id"] == decisions[1]["decision_id"]
        assert sum(bool(result.get("idempotent_replay")) for result in decisions) == 1
        ready = decisions[0]
        assert ready["proposal_status"] == "APPROVED"
        final = read(client.get(path, headers=auth(closer)))
        assert final["readiness"] == "READY_FOR_EXTERNAL_REVIEW" and not final["release_allowed"]
        assert read(client.get(path + "/audit/verify", headers=auth(approver)))["valid"]
    db.engine.dispose()

    with TestClient(create_app(settings)) as restarted:
        assert read(restarted.get(path, headers=auth(closer)))["snapshot_hash"] == final["snapshot_hash"]
        assert read(restarted.get(path + "/audit/verify", headers=auth(approver)))["valid"]
    with TestClient(create_app(replace(settings, demo_mode=True))) as demo:
        assert demo.get("/v1/loans", headers=auth(closer)).status_code == 401
        assert demo.get("/v1/loans", headers={"Authorization": f"Bearer demo:{closer['principal_id']}"}).status_code == 401
    with db.read() as conn:
        assert one(conn, "SELECT COUNT(*) AS n FROM loan")["n"] == 1
        assert one(conn, "SELECT COUNT(*) AS n FROM credential WHERE token_hash = :token", token=closer["token"])["n"] == 0
    rotated = organizations.rotate(db, tenant, closer["principal_id"], 1)
    with TestClient(create_app(settings)) as client:
        assert client.get(path, headers=auth(closer)).status_code == 401
        assert client.get(path, headers=auth(rotated)).status_code == 200
    db.engine.dispose()


def test_demo_drafts_are_private_to_the_active_sandbox(env):
    client = env.client
    fixture = json.loads((ROOT / "fixtures" / "synthetic" / "scenario_a" / "loan.json").read_bytes())
    terms = {k: fixture["loan"][k] for k in ("closing_date", "principal_minor", "note_rate_pct", "payment_minor", "term_months")}
    body = {"external_ref": "SYN-DEMO-DRAFT", "terms": terms}
    sandbox = read(client.post("/v1/demo/sessions"), 201)
    second = read(client.post("/v1/demo/sessions"), 201)
    people = {i["base_id"]: i for i in sandbox["identities"]}
    closer = people["closer-ana"]
    other_closer = next(i for i in second["identities"] if i["base_id"] == "closer-ana")
    assert client.post("/v1/loans", json=body, headers={"Idempotency-Key": "without-session"}).status_code == 401
    assert read(client.post("/v1/loans", json=body, headers=auth({"token": "demo:closer-ana"}, "static")), 403)["code"] == "DEMO_SESSION_REQUIRED"
    assert client.post("/v1/loans", json=body, headers=auth(people["approver-ben"], "approver")).status_code == 403
    assert read(client.post("/v1/loans", json=body, headers=auth(people["closer-limited"], "limited")), 422)["code"] == "CREATE_SCOPE_REQUIRED"

    created = read(client.post("/v1/loans", json=body, headers=auth(closer, "draft")), 201)
    assert created["version"] == 1 and created["snapshot"]["disclosures"] == {"le": None, "cd": None}
    assert created["workflow"]["next_action"] == "ENTER_LOAN_ESTIMATE"
    assert not created["release_allowed"]
    assert read(client.post("/v1/loans", json=body, headers=auth(closer, "draft")), 201)["idempotent_replay"]
    path = f"/v1/loans/{created['loan_id']}"
    patch = {"expected_version": 1, "loan_estimate": fixture["disclosures"]["le"]}
    assert client.get(path, headers=auth(other_closer)).status_code == 404
    assert client.patch(path, json=patch, headers=auth(other_closer, "cross-tenant")).status_code == 404
    assert read(client.get("/v1/loans?q=SYN-DEMO-DRAFT", headers=auth(other_closer)))["items"] == []
    assert read(client.patch("/v1/loans/loan-demo-001", json=patch, headers=auth(closer, "fixed")), 403)["code"] == "DEMO_SAMPLE_FIXED"
    queue = read(client.get("/v1/queue", headers=auth(closer)))["items"]
    assert next(x for x in queue if x["loan_id"] == created["loan_id"])["next_action"] == "ENTER_LOAN_ESTIMATE"
    updated = read(client.patch(path, json=patch, headers=auth(closer, "estimate")))
    assert updated["version"] == 2 and updated["snapshot"]["disclosures"]["le"]
    assert updated["snapshot"]["disclosures"]["cd"] is None
    assert updated["workflow"]["next_action"] == "UPLOAD_CLOSING_DISCLOSURE"
    assert not updated["release_allowed"]
    assert read(client.get(path + "/artifacts", headers=auth(closer)))["items"] == []
    with env.db.tx() as conn:
        execute(conn, "UPDATE demo_session SET ended_at = expires_at WHERE tenant_id = :t", t=sandbox["tenant_id"])
    assert read(client.post("/v1/loans", json=body, headers=auth(closer, "ended")), 403)["code"] == "DEMO_SESSION_REQUIRED"


@pytest.mark.parametrize("case", ["mode", "revocation", "expiry", "scope", "role"])
def test_workspace_mode_and_delegation(tmp_path, case):
    settings = Settings(f"sqlite:///{tmp_path / 'workspace.db'}", tmp_path / "artifacts", False, b"test-only")
    db = Database(settings.database_url)
    with TestClient(create_app(settings, db)) as client:
        tenant = organizations.initialize(db, "Synthetic closing office")["tenant_id"]
        closer = organizations.enroll(db, tenant, "closer", "Closer", "closer", 1)
        loan = read(client.post("/v1/loans", headers=auth(closer, "loan"), json={
            "external_ref": "SYN-AUTH-001",
            "terms": {"principal_minor": 10000000, "payment_minor": 63207, "term_months": 360,
                      "note_rate_pct": "6.500", "closing_date": "2026-12-15"},
        }), 201)
        if case == "mode":
            assert loan["demo_mode"] is False
            assert read(client.get("/v1/loans", headers=auth(closer)))["items"][0]["demo_mode"] is False
        else:
            run = read(client.post("/v1/agent-runs", headers=auth(closer), json={
                "agent_kind": "external_mcp", "loan_id": loan["loan_id"], "network_name": "auth-test",
                "consent": {"granted": True}, "capabilities": ["get_loan_summary"],
            }), 201)
            agent = {"token": run["run_token"]}
            path = f"/v1/agent-runs/{run['run_id']}/invocations"
            call = {"tool": "get_loan_summary", "arguments": {"loan_id": loan["loan_id"]}}
            assert read(client.post(path, headers=auth(agent), json=call))["status"] == "SUCCEEDED"
            if case == "revocation":
                organizations.revoke(db, tenant, closer["principal_id"])
                organizations.rotate(db, tenant, closer["principal_id"], 1)
            else:
                queries = {
                    "expiry": "UPDATE credential SET expires_at = '2000-01-01' WHERE tenant_id = :t AND principal_id = :p",
                    "scope": "UPDATE membership SET loan_scope_json = '[]' WHERE tenant_id = :t AND principal_id = :p",
                    "role": "UPDATE membership SET role = 'auditor' WHERE tenant_id = :t AND principal_id = :p",
                }
                with db.tx() as conn:
                    execute(conn, queries[case], t=tenant, p=closer["principal_id"])
            assert client.post(path, headers=auth(agent), json=call).status_code == 401
    db.engine.dispose()


def test_agent_reconciles_a_committed_task_after_receipt_failure(tmp_path, monkeypatch):
    from mortgage.services import agents

    settings = Settings(f"sqlite:///{tmp_path / 'workspace.db'}", tmp_path / "artifacts", False, b"test-only")
    db = Database(settings.database_url)
    with TestClient(create_app(settings, db), raise_server_exceptions=False) as client:
        tenant = organizations.initialize(db, "Synthetic closing office")["tenant_id"]
        closer = organizations.enroll(db, tenant, "closer", "Closer", "closer", 1)
        peer = organizations.enroll(db, tenant, "peer", "Insurer", "insurance_peer", 1)
        loan = read(client.post("/v1/loans", headers=auth(closer, "loan"), json={
            "external_ref": "SYN-RECEIPT-001",
            "terms": {"principal_minor": 10000000, "payment_minor": 63207, "term_months": 360,
                      "note_rate_pct": "6.500", "closing_date": "2026-12-15"},
        }), 201)
        run = read(client.post("/v1/agent-runs", headers=auth(closer), json={
            "agent_kind": "external_mcp", "loan_id": loan["loan_id"], "network_name": "receipt-test",
            "consent": {"granted": True}, "capabilities": ["create_counterparty_task"],
        }), 201)
        path = f"/v1/agent-runs/{run['run_id']}/invocations"
        request = {"tool": "create_counterparty_task", "arguments": {
            "loan_id": loan["loan_id"], "kind": "INSURANCE_BINDER", "assignee_principal_id": peer["principal_id"],
        }}
        headers = auth({"token": run["run_token"]}, "recover-task")
        insert = agents.insert

        def fail_receipt(conn, table, values):
            if table == "agent_invocation":
                raise RuntimeError("simulated receipt persistence failure")
            return insert(conn, table, values)

        with monkeypatch.context() as patch:
            patch.setattr(agents, "insert", fail_receipt)
            assert client.post(path, headers=headers, json=request).status_code == 500
        with db.read() as conn:
            committed = one(conn, "SELECT task_id FROM task")["task_id"]
    with TestClient(create_app(settings, db)) as restarted:
        recovered = read(restarted.post(path, headers=headers, json=request))
        assert recovered["status"] == "SUCCEEDED" and recovered["receipt_source"] == "DOMAIN_COMMIT"
        assert recovered["result"]["task_id"] == committed
        assert read(restarted.post(path, headers=headers, json=request)) == recovered
    with db.read() as conn:
        assert one(conn, "SELECT COUNT(*) AS n FROM task")["n"] == 1
        assert one(conn, "SELECT steps_used FROM agent_run")["steps_used"] == 1
    db.engine.dispose()
