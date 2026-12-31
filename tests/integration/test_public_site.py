"""Public read-only synthetic capabilities (/v1/public/*) for the /agent/ closing desk.

Every test uses the real HTTP app and database. The public surface must be anonymous, GET only,
synthetic-demo-tenant only, scoped to one case and free of any tenant data when no demo data is
configured (workspace, showcase, or a manifest naming another tenant).
"""

from __future__ import annotations

import json
import re
from datetime import date, timedelta
from dataclasses import replace
from typing import get_args

import pytest
from fastapi.testclient import TestClient

from mortgage import hosted_agent
from mortgage.api.app import create_app
from mortgage.contracts import LoanReadiness
from mortgage.db import ROOT, clock, one
from mortgage.policy.firewall import Principal
from mortgage.seed import FIXTURES
from mortgage.services.bill_check import REFUND_DAYS
from mortgage.services.loans import DEMO_DRAFT_RUN, Ctx, create_loan
from tests.conftest import CLOSER

CAPABILITIES = [
    "get_case_status",
    "list_evidence_findings",
    "list_outstanding_evidence_requirements",
    "explain_tolerance_findings",
    "get_audit_summary",
    "get_review_authorization_status",
]

SEEDED = ["loan-demo-001", "loan-demo-002", "loan-demo-003", "loan-demo-004"]


def read(client: TestClient, case_ref: str, capability: str) -> dict:
    r = client.get(f"/v1/public/cases/{case_ref}/{capability}")
    assert r.status_code == 200, r.text
    assert r.headers["access-control-allow-origin"] == "*"
    assert "no-store" in r.headers["cache-control"]
    body = r.json()
    assert body["case_ref"] == case_ref and body["capability"] == capability
    assert body["synthetic"] is True and body["read_only"] is True and body["human_authorization_required"] is True
    assert body["source"] == "verdict-fastapi-public"
    return body["data"]


def upload_cd(env) -> dict:
    env.upload("loan-demo-001", "scenario_a/closing_disclosure.json", "closing_disclosure")
    env.worker.run_until_idle()
    loan = env.loan("loan-demo-001")
    assert loan["version"] == 2 and loan["readiness"] == "HELD"
    return env.client.get(f"/v1/evaluations/{loan['latest_evaluation_id']}", headers=CLOSER).json()


def test_public_catalog_is_anonymous_read_only_and_scoped(env):
    r = env.client.get("/v1/public/cases")
    assert r.status_code == 200
    assert r.headers["access-control-allow-origin"] == "*"
    body = r.json()
    assert body["synthetic"] is True and body["read_only"] is True
    items = body["items"]
    refs = [i["case_ref"] for i in items]
    assert refs == ["SYN-A-0001", "SYN-B-0002", "SYN-C-0003", "SYN-R-0004"]
    assert all(i["release_allowed"] is False for i in items)

    r = env.client.get("/v1/public/capabilities")
    assert r.status_code == 200 and r.headers["access-control-allow-origin"] == "*"
    caps = r.json()
    assert [c["name"] for c in caps["items"]] == CAPABILITIES + ["check_closing_bill"]
    assert "_minor" in caps["units"] and "_pct" in caps["units"] and "_pp" in caps["units"]
    assert set(caps["readiness_values"]) == set(get_args(LoanReadiness))
    assert all(isinstance(v, str) and v.strip() for v in caps["readiness_values"].values())
    status_desc = caps["items"][0]["description"]
    assert "recorded so far" in status_desc and "explain_tolerance_findings" in status_desc
    for cap in caps["items"][:-1]:
        assert cap["effect"] == "read" and cap["method"] == "GET"
        schema = cap["input_schema"]
        assert schema["properties"]["case_ref"]["enum"] == refs
        assert schema["required"] == ["case_ref"] and schema["additionalProperties"] is False


def test_public_status_tolerance_and_findings_come_from_the_engine(env):
    upload_cd(env)

    status = read(env.client, "SYN-A-0001", "get_case_status")
    assert status["readiness"] == "HELD" and status["version"] == 2
    assert status["cure_credit_minor"] == 0
    assert status["release_allowed"] is False and status["human_authorization_required"] is True
    # The workspace's action list and internal ids never leak to the public projection.
    assert "allowed_actions" not in status and "loan_id" not in status
    assert {b["rule_id"] for b in status["blocking_reasons"]} >= {"TRID_ZERO", "TRID_TEN", "TRID_CURE", "FINANCE_CHARGE"}

    tol = read(env.client, "SYN-A-0001", "explain_tolerance_findings")
    assert tol["amounts"]["trid_cure_minor"] == 61500
    assert tol["amounts"]["finance_charge_understatement_minor"] == 49500
    assert tol["apr"]["computed_pct"] == "7.1288" and tol["apr"]["original_pct"] == "7.1163"
    assert tol["computed"]["apr_pct"] == "7.1288"
    assert {f["rule_id"] for f in tol["findings"]} == {"TRID_ZERO", "TRID_TEN", "TRID_CURE", "APR_REGULAR", "FINANCE_CHARGE"}
    assert "separate amounts" in tol["note"] and tol["release_allowed"] is False

    findings = read(env.client, "SYN-A-0001", "list_evidence_findings")
    assert findings["readiness"] == "HELD" and findings["evaluation_id"] == tol["evaluation_id"]
    by_rule = {f["rule_id"]: f for f in findings["findings"]}
    assert by_rule["HAZARD_INSURANCE"]["status"] == "PASS"
    assert by_rule["TRID_ZERO"]["amount_minor"] == 49500
    assert set(by_rule["TRID_ZERO"]) == {"finding_id", "rule_id", "status", "severity", "blocking", "summary",
                                         "amount_minor", "state", "evidence_refs"}
    # No evaluation recorded on the collecting case: grounded empties, not invented results.
    collecting = read(env.client, "SYN-R-0004", "get_case_status")
    assert collecting["readiness"] == "COLLECTING" and collecting["latest_evaluation_id"] is None
    empty_tol = read(env.client, "SYN-R-0004", "explain_tolerance_findings")
    assert empty_tol["evaluation_id"] is None and empty_tol["amounts"] is None and empty_tol["findings"] == []
    # A model reads empty lists as "nothing is missing or owed", so every lookup says the case was not checked.
    for name in ("get_case_status", "list_evidence_findings", "list_outstanding_evidence_requirements", "explain_tolerance_findings"):
        assert "has not been checked yet" in read(env.client, collecting["case_ref"], name)["note"]
        assert "has not been checked yet" not in read(env.client, "SYN-A-0001", name)["note"]
    empty_findings = read(env.client, "SYN-R-0004", "list_evidence_findings")
    assert empty_findings["findings"] == []


def test_public_outstanding_evidence_reflects_open_finding_and_task(env):
    ev = env.evaluate("loan-demo-002")
    hazard = next(f for f in ev["findings"] if f["rule_id"] == "HAZARD_INSURANCE")
    assert hazard["status"] == "FAIL" and hazard["blocking"] is True
    req = read(env.client, "SYN-B-0002", "list_outstanding_evidence_requirements")
    assert req["tasks"] == []
    item = next(o for o in req["outstanding"] if o["source"] == "finding")
    assert item["kind"] == "INSURANCE_BINDER" and item["rule_id"] == "HAZARD_INSURANCE"
    assert item["finding_id"] == hazard["finding_id"] and item["finding_status"] == "FAIL"

    upload_cd(env)
    task = env.client.post("/v1/loans/loan-demo-001/tasks", headers=CLOSER,
                           json={"kind": "INSURANCE_BINDER", "assignee_principal_id": "insurer-ivy"}).json()
    req = read(env.client, "SYN-A-0001", "list_outstanding_evidence_requirements")
    open_task = next(o for o in req["outstanding"] if o["source"] == "task")
    assert open_task["task_id"] == task["task_id"] and open_task["kind"] == "INSURANCE_BINDER"
    assert open_task["state"] in ("CREATED", "INVITED") and "binder_status" in open_task["requested_fields"]
    assert "nothing was requested" in req["note"].lower()


def test_public_audit_summary_and_review_status_are_bounded(env):
    ev = upload_cd(env)
    audit = read(env.client, "SYN-A-0001", "get_audit_summary")
    assert audit["valid"] is True and audit["checked"] == audit["event_count"] and audit["event_count"] >= 2
    assert len(audit["head_hash"]) == 64 and audit["event_types"]["loan.created"] == 1
    assert set(audit) == {"case_ref", "valid", "checked", "head_hash", "reason", "event_count", "event_types",
                          "first_event_hash", "last_event_hash", "synthetic", "read_only", "release_allowed",
                          "human_authorization_required", "note"}
    assert "tamper evidence only" in audit["note"]

    review = read(env.client, "SYN-A-0001", "get_review_authorization_status")
    assert review["proposals"] == [] and review["pending_approval_count"] == 0
    assert review["human_authorization_required"] is True and review["release_allowed"] is False

    c = ev["computed"]
    prop = env.propose("loan-demo-001", [
        {"op": "set_cure_credit", "amount_minor": c["required_cure_minor"]},
        {"op": "set_disclosed_terms", "apr_pct": c["apr_pct"], "finance_charge_minor": c["finance_charge_minor"],
         "amount_financed_minor": c["amount_financed_minor"]},
    ])
    review = read(env.client, "SYN-A-0001", "get_review_authorization_status")
    assert review["pending_approval_count"] == 1
    assert review["pending_approval_proposal_ids"] == [prop["proposal_id"]]
    shown = next(p for p in review["proposals"] if p["proposal_id"] == prop["proposal_id"])
    assert shown["action_type"] == "CORRECTION" and shown["status"] == "PENDING_REVIEW"
    assert shown["is_fresh"] is True and shown["required_approver_role"] == "approver" and shown["decision"] is None
    # The proposal is still only pending: the public read never decides it.
    assert env.loan("loan-demo-001")["version"] == 2


def test_public_surface_refuses_writes_and_unknown_targets(env):
    for cap in CAPABILITIES:
        assert env.client.post(f"/v1/public/cases/SYN-A-0001/{cap}", json={"case_ref": "SYN-A-0001"}).status_code == 405
        assert env.client.put(f"/v1/public/cases/SYN-A-0001/{cap}").status_code == 405
        assert env.client.delete(f"/v1/public/cases/SYN-A-0001/{cap}").status_code == 405
    assert env.client.post("/v1/public/cases/SYN-A-0001/approve", json={}).status_code == 405

    for bad in ("/v1/public/cases/SYN-A-0001/approve",
                "/v1/public/cases/SYN-A-0001/create_task",
                "/v1/public/cases/SYN-ZZZZ-9999/get_case_status",
                "/v1/public/cases/loan-demo-001/get_case_status"):
        r = env.client.get(bad)
        assert r.status_code == 404, (bad, r.status_code)
        assert r.headers["access-control-allow-origin"] == "*"
    missing_case = env.client.get("/v1/public/cases/SYN-ZZZZ-9999/get_case_status").json()
    assert missing_case["code"] == "PUBLIC_CASE_NOT_FOUND"
    assert missing_case["case_refs"] == ["SYN-A-0001", "SYN-B-0002", "SYN-C-0003", "SYN-R-0004"]
    # A traversal attempt leaves the public namespace and meets the normal workspace auth gate.
    traversal = env.client.get("/v1/public/cases/../loans/loan-demo-001")
    assert traversal.status_code in (401, 403, 404)
    assert "snapshot" not in traversal.text


def test_public_surface_is_closed_without_demo_data(env, tmp_path):
    seeded_refs = [i["case_ref"] for i in env.client.get("/v1/public/cases").json()["items"]]
    assert "SYN-A-0001" in seeded_refs

    def client_with(**overrides) -> TestClient:
        return TestClient(create_app(replace(env.settings, **overrides), env.db), raise_server_exceptions=True)

    workspace = client_with(demo_mode=False, showcase_mode=False, synthetic_demo_manifest=None)
    assert workspace.get("/v1/public/cases").json()["items"] == []
    caps = workspace.get("/v1/public/capabilities").json()
    assert [c["name"] for c in caps["items"]] == ["check_closing_bill"] and "No synthetic" in caps["reason"]
    assert "_minor" in caps["units"] and set(caps["readiness_values"]) == set(get_args(LoanReadiness))
    missing = workspace.get("/v1/public/cases/SYN-A-0001/get_case_status")
    assert missing.status_code == 404 and missing.json()["case_refs"] == []

    manifest = tmp_path / "demo.json"
    seeded = [{"loan_id": loan_id} for loan_id in SEEDED]
    manifest.write_text(json.dumps({"tenant_id": "tenant-demo", "status": "ready", "cases": seeded}), encoding="utf-8")
    demo = client_with(demo_mode=False, showcase_mode=False, synthetic_demo_manifest=manifest)
    assert [i["case_ref"] for i in demo.get("/v1/public/cases").json()["items"]] == seeded_refs
    assert read(demo, "SYN-A-0001", "get_case_status")["readiness"] == "COLLECTING"
    assert [c["name"] for c in demo.get("/v1/public/capabilities").json()["items"]] == CAPABILITIES + ["check_closing_bill"]

    # A showcase whose shared cases are not ready, and a manifest naming another tenant, never expose tenant-demo's cases.
    showcase = client_with(demo_mode=False, showcase_mode=True, synthetic_demo_manifest=manifest)
    assert showcase.get("/v1/public/cases").json()["items"] == []
    other = tmp_path / "other.json"
    other.write_text(json.dumps({"tenant_id": "tenant-someone-else", "status": "ready", "cases": seeded}), encoding="utf-8")
    foreign = client_with(demo_mode=False, showcase_mode=False, synthetic_demo_manifest=other)
    assert foreign.get("/v1/public/cases").json()["items"] == []
    assert [c["name"] for c in foreign.get("/v1/public/capabilities").json()["items"]] == ["check_closing_bill"]
    assert foreign.get("/v1/public/cases/SYN-A-0001/get_case_status").status_code == 404


def test_a_case_made_by_a_signed_in_person_is_never_public(env, tmp_path):
    seeded_refs = [i["case_ref"] for i in env.client.get("/v1/public/cases").json()["items"]]
    # What the workspace stores when a person in an isolated demo session creates a case.
    snapshot = json.loads((FIXTURES / "regression_loan.json").read_text(encoding="utf-8"))
    snapshot["loan"].update(loan_id="loan-mine", external_ref="SYN-MINE-0001")
    closer = Principal("closer-ana", "tenant-demo", "closer", "org-lender", ("*",), "test")
    with env.db.tx() as conn:
        create_loan(conn, Ctx(env.db, env.settings, closer, "corr-test"), snapshot, DEMO_DRAFT_RUN)
    manifest = tmp_path / "demo.json"
    manifest.write_text(json.dumps({"tenant_id": "tenant-demo", "status": "ready",
                                    "cases": [{"loan_id": loan_id} for loan_id in SEEDED]}), encoding="utf-8")
    published = TestClient(create_app(replace(env.settings, demo_mode=False, synthetic_demo_manifest=manifest), env.db))
    for client in (env.client, published):
        assert [i["case_ref"] for i in client.get("/v1/public/cases").json()["items"]] == seeded_refs
        schema = client.get("/v1/public/capabilities").json()["items"][0]["input_schema"]
        assert schema["properties"]["case_ref"]["enum"] == seeded_refs
        for name in CAPABILITIES:
            assert client.get(f"/v1/public/cases/SYN-MINE-0001/{name}").status_code == 404


def test_robots_allows_public_api_and_hosted_manifest_keeps_capabilities(env):
    lines = [line.strip() for line in (ROOT / "frontend" / "robots.txt").read_text(encoding="utf-8").splitlines()]
    assert lines.index("Allow: /v1/public/") < lines.index("Disallow: /v1/")

    for partners in (
        {"insurance_origin": "http://localhost:8082", "title_origin": "http://[::1]:8083"},
        {"insurance_origin": None, "title_origin": None},
    ):
        holder, out = hosted_agent.write_hosted_files(replace(env.settings, **partners))
        try:
            manifest = json.loads((out / "agent" / "agent-manifest.json").read_text(encoding="utf-8"))
            assert manifest["actions"]["capabilities"] == "/v1/public/capabilities"
        finally:
            holder.cleanup()


def test_public_cors_headers_on_every_response_without_duplicates(env):
    for cors_origins in ((), ("https://partner.example",)):
        app = create_app(replace(env.settings, cors_origins=cors_origins), env.db)

        @app.get("/v1/public/boom")
        def boom():
            raise RuntimeError("boom")

        client = TestClient(app, raise_server_exceptions=False)
        origin = {"Origin": "https://stranger.example"}
        for path in ("/v1/public/cases", "/v1/public/does-not-exist"):
            pre = client.options(path, headers={**origin, "Access-Control-Request-Method": "GET",
                                                "Access-Control-Request-Headers": "Content-Type"})
            assert pre.status_code == 204, (cors_origins, path, pre.status_code)
            assert pre.headers.get_list("access-control-allow-origin") == ["*"]
            assert pre.headers["access-control-allow-methods"] == "GET, POST"
            assert pre.headers["access-control-allow-headers"] == "Content-Type"

        for r in (
            client.get("/v1/public/cases", headers=origin),
            client.get("/v1/public/does-not-exist", headers=origin),
            client.post("/v1/public/cases", headers=origin),
            client.get("/v1/public/boom", headers=origin),
        ):
            assert r.headers.get_list("access-control-allow-origin") == ["*"], (cors_origins, r.url.path, r.status_code)

        # Untrusted Host still returns 421 before public OPTIONS handling.
        assert client.options("/v1/public/cases", headers={"Host": "evil.example"}).status_code == 421

        # /v1/publicfoo is not part of /v1/public.
        non_public = client.options("/v1/publicfoo", headers={**origin, "Access-Control-Request-Method": "GET"})
        assert non_public.status_code != 204 or non_public.headers.get("access-control-allow-origin") != "*"

        # Private API routes keep their exact configured origins.
        priv = client.get("/v1/loans", headers=origin)
        assert priv.headers.get("access-control-allow-origin") != "*"
        if cors_origins:
            allowed = client.options("/v1/loans", headers={"Origin": cors_origins[0], "Access-Control-Request-Method": "GET"})
            assert allowed.headers.get("access-control-allow-origin") == cors_origins[0]


def test_anyone_can_have_their_own_fees_checked_and_nothing_is_kept(env, capfd):
    def rows():
        with env.db.read() as conn:
            return [one(conn, f"SELECT COUNT(*) AS n FROM {table}")["n"] for table in ("loan", "audit_event", "artifact")]

    before = rows()
    body = {"lines": [{"name": "Zebra appraisal", "kind": "no_shop", "estimate": "500", "final": "650"}],
            "closing_date": "2026-12-18"}
    capfd.readouterr()
    r = env.client.post("/v1/public/bill-check", json=body, headers={"Origin": "https://stranger.example"})
    logged = "".join(capfd.readouterr())
    assert r.status_code == 200 and r.headers["access-control-allow-origin"] == "*"
    assert r.headers["cache-control"] == "no-store"
    assert r.json()["owed_minor"] == 15000 and r.json()["stored"] is False
    assert rows() == before and "Zebra" not in logged

    bad = env.client.post("/v1/public/bill-check", json={"lines": [{"kind": "lender", "final": "lots"}]})
    assert bad.status_code == 422 and "dollar amount" in bad.json()["message"]
    assert env.client.post("/v1/public/bill-check", json={"lines": [], "extra": 1}).status_code == 422


def test_a_bill_check_request_without_lines_can_check_the_lender_credit(env):
    r = env.client.post("/v1/public/bill-check", json={
        "lender_credit_estimate": "2000", "lender_credit_final": "1500"})
    assert r.status_code == 200 and r.json()["owed_minor"] == 50000
    assert r.json()["answer"] == "Possible refund of $500.00."
    refused = env.client.post("/v1/public/bill-check", json={})
    assert refused.status_code == 422
    assert refused.json()["message"] == "Enter a fee or the lender credit on the Loan Estimate."


@pytest.mark.parametrize(("method", "route", "kwargs", "limit"), [
    ("POST", "/bill-check", {"json": {"lines": [{"kind": "lender", "final": "10"}]}}, 30),
    ("POST", "/bill-prefill", {"content": b"ab", "headers": {
        "Content-Type": "application/octet-stream", "X-Estimate-Bytes": "1",
    }}, 10),
    ("GET", "/cases/SYN-A-0001/get_audit_summary", {}, 120),
])
def test_public_work_has_separate_client_rate_windows(env, monkeypatch, method, route, kwargs, limit):
    now = clock.now()
    monkeypatch.setattr(clock, "now", lambda: now)
    monkeypatch.setattr("mortgage.services.bill_prefill.prefill", lambda *_: ([], True))
    path = "/v1/public" + route
    for _ in range(limit):
        assert env.client.request(method, path, **kwargs).status_code == 200
    blocked = env.client.request(method, path, **kwargs)
    assert blocked.status_code == 429 and blocked.json()["code"] == "RATE_LIMITED"
    assert blocked.headers["access-control-allow-origin"] == "*"
    with TestClient(env.client.app, client=("192.0.2.2", 50000)) as other:
        assert other.request(method, path, **kwargs).status_code == 200
    now += timedelta(minutes=1)
    assert env.client.request(method, path, **kwargs).status_code == 200


def test_a_forged_forwarded_address_does_not_reset_the_limit(env, monkeypatch):
    now = clock.now()
    monkeypatch.setattr(clock, "now", lambda: now)
    path = "/v1/public/cases/SYN-A-0001/get_case_status"

    def ask(forged, seen_by_proxy="198.51.100.9"):
        return env.client.get(path, headers={"X-Forwarded-For": f"{forged}, {seen_by_proxy}"}).status_code

    assert [ask(f"203.0.113.{n}") for n in range(120)] == [200] * 120
    assert ask("203.0.113.200") == 429
    assert ask("203.0.113.200", "198.51.100.10") == 200


def test_bill_check_requires_a_calendar_date_with_a_representable_deadline(env):
    client = TestClient(env.client.app, raise_server_exceptions=False)
    body = {"lines": [{"kind": "lender", "estimate": "10", "final": "12"}]}
    last = date.max - timedelta(days=REFUND_DAYS)
    valid = client.post("/v1/public/bill-check", json={**body, "closing_date": last.isoformat()})
    assert valid.json()["refund_deadline"] == date.max.isoformat()
    invalid = ["9999-12-31", "20260229", "20260228", "2026-W02-1", "2026-02-29"]
    responses = [client.post("/v1/public/bill-check", json={**body, "closing_date": value}) for value in invalid]
    assert [r.status_code for r in responses] == [422] * len(invalid)
    assert all(r.json()["code"] == "INVALID" and r.headers["cache-control"] == "no-store" for r in responses)


def test_bill_check_separates_lender_payments_and_refunds_and_rejects_excluded_transactions(env):
    body = {"transaction_type": "closed_end", "lender_credit_estimate": "-500", "lender_credit_final": "($300)",
            "cure_in_credit": "50", "already_refunded": "10",
            "lines": [{"kind": "listed", "estimate": "100", "final": "0"},
                      {"kind": "listed", "estimate": "1000", "final": "1210"},
                      {"kind": "no_shop", "lender_paid": "200"},
                      {"kind": "lender", "estimate": "100", "final": "200"}]}
    path = "/v1/public/bill-check"
    result = env.client.post(path, json=body).json()
    assert result["owed_minor"] == 9000 and result["ten_percent_group"]["over_minor"] == 0
    for change in ({"transaction_type": "heloc"}, {"transaction_type": "unknown"}, {"cure_in_credit": "301"},
                   {"lines": [{"kind": "listed", "lender_paid": "-50"}]}):
        response = env.client.post(path, json={**body, **change})
        assert response.status_code == 422 and response.json()["code"] == "INVALID"
        assert "owed_minor" not in response.json() and response.headers["cache-control"] == "no-store"


def test_the_bill_check_tool_uses_only_what_the_page_runtime_accepts(env):
    runtime = (ROOT / "frontend" / "agent" / "runtime" / "actions.js").read_text(encoding="utf-8")
    accepted = set(json.loads("[" + re.search(r"const keywords = new Set\(\[(.*?)\]\)", runtime).group(1) + "]"))

    def walk(schema):
        assert [k for k in schema if k not in accepted and not k.startswith("x-")] == [], schema
        assert schema["type"] in ("object", "array", "string", "integer", "number", "boolean")
        for part in [*schema.get("properties", {}).values(), *([schema["items"]] if "items" in schema else [])]:
            walk(part)

    catalog = env.client.get("/v1/public/capabilities").json()["items"]
    schema = next(c for c in catalog if c["name"] == "check_closing_bill")["input_schema"]
    walk(schema)
    fields = schema["properties"]
    assert "lines" not in schema.get("required", [])
    assert fields["lines"].get("minItems") in (None, 0) and fields["lines"]["maxItems"] == 60
    assert "lender credits" in fields["lines"]["description"]
    assert "lender credit alone" in next(c for c in catalog if c["name"] == "check_closing_bill")["description"]
    assert fields["cure_in_credit"]["maxLength"] == fields["lines"]["items"]["properties"]["lender_paid"]["maxLength"] == 24
    transactions = fields["transaction_type"]
    assert transactions["default"] == "closed_end" and "reverse" in transactions["enum"]
    assert len(transactions["x-labels"]) == len(transactions["enum"])
    kind = fields["lines"]["items"]["properties"]["kind"]["description"]
    assert "listed" in kind and "then it is affiliate" in kind and "do not guess" in kind
    assert "never guess" in fields["closing_date"]["description"] and "leave blank" in fields["closing_date"]["description"]
