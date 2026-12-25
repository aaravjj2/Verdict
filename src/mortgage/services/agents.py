"""Durable agent runs and tool invocations.

The server records what actually executed; it never infers success from model text.

Lifecycle: CREATED -> AUTHORIZED -> RUNNING <-> WAITING_FOR_EVIDENCE | WAITING_FOR_HUMAN -> COMPLETED
Terminal:  COMPLETED, FAILED, CANCELLED, BLOCKED (policy denied a write), STALE (a write raced a version change).

A run is authorized by a human, who approves an explicit capability list. The agent acts
as a service principal through a run-scoped token (loan scope narrowed to the run's loan),
which can never decide a proposal. Cancelling a run revokes its token; it does not undo
operations that already committed.
"""

from __future__ import annotations

import concurrent.futures
import dataclasses
import re
import time
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import timedelta
from typing import Any

from .. import gateway
from ..canonical import DOMAIN_REQUEST, CanonicalizationError, domain_hash
from ..db import all_rows, clock, dumps, execute, insert, loads, new_id, one
from ..errors import Conflict, DomainError, Forbidden, Invalid, NotFound
from ..policy.firewall import Principal, authorize, authorize_loan, role_allows
from . import artifacts, audit, events, quotas
from .loans import Ctx, get_loan_row, lock_loan, require_closing
from .queries import ENDED_RUN_STATES, as_of_now
from .sessions import RUN_AUTHORIZER_ROLES, issue_token, revoke_run_tokens, verify_delegation, verify_workspace_credential

TERMINAL = ENDED_RUN_STATES
AGENT_KIND_SERVICE_ROLE = {"closing_coordinator": "agent", "external_mcp": "agent", "title_escrow": "title_peer", "hazard_insurance": "insurance_peer"}
MAX_STEPS_LIMIT = 60
MAX_DURATION_LIMIT = 3600
SECRET_KEY_RE = re.compile(r"(key|token|secret|password|authorization|bearer)", re.I)
STALE_CODES = {"STALE_VERSION", "PROPOSAL_STALE", "TASK_STALE", "EVALUATION_STALE"}
_pool = concurrent.futures.ThreadPoolExecutor(max_workers=8, thread_name_prefix="capability")


def _clean_inference(raw: Any) -> dict[str, Any]:
    """Only non-secret labels are recorded. Anything that looks like a credential is refused."""
    if not isinstance(raw, dict):
        return {}
    out = {}
    for k, v in raw.items():
        if SECRET_KEY_RE.search(str(k)) or (isinstance(v, str) and re.search(r"(sk-|otk_|sk-or-|Bearer )", v)):
            raise Invalid("inference metadata must not contain credentials", code="SECRET_REJECTED")
        if k in ("router", "model", "provider", "mode") and isinstance(v, str):
            out[k] = v[:200]
    return out


def _safe_args(raw: str | None) -> Any:
    try:
        value = loads(raw)
    except (ValueError, RecursionError):
        return {}
    return {} if artifacts.exceeds_json_depth(value) else value


def _run_view(conn, tenant_id: str, run_id: str, *, with_invocations: bool = True) -> dict[str, Any]:
    r = one(conn, "SELECT * FROM agent_run WHERE tenant_id = :t AND run_id = :r", t=tenant_id, r=run_id)
    if r is None:
        raise NotFound("agent run not found")
    r = as_of_now(r)
    view = {k: r[k] for k in ("run_id", "loan_id", "agent_kind", "objective", "network_name", "network_digest", "network_origin",
                              "agent_principal_id", "authorized_by", "state", "state_reason", "loan_version_at_start", "max_steps",
                              "steps_used", "deadline_at", "correlation_id", "created_at", "updated_at")}
    view["approved_capabilities"] = loads(r["approved_capabilities_json"])
    view["consent"] = loads(r["consent_json"])
    view["inference"] = loads(r["inference_json"])
    view["outcome"] = loads(r["outcome_json"])
    view["terminal"] = r["state"] in TERMINAL
    if with_invocations:
        view["invocations"] = [
            {**{k: i[k] for k in ("invocation_id", "seq", "agent_name", "classification", "status", "error_code",
                                  "loan_version", "duration_ms", "audit_event_id", "created_at")}, "tool": i["tool_name"],
             "arguments": _safe_args(i["args_json"]), "result": loads(i["result_json"])}
            for i in all_rows(conn, "SELECT * FROM agent_invocation WHERE tenant_id = :t AND run_id = :r ORDER BY seq", t=tenant_id, r=run_id)
        ]
    return view


def _can_view(conn, p: Principal, run: dict[str, Any]) -> bool:
    if p.run_id:
        return p.run_id == run["run_id"]
    if run["loan_id"]:
        return p.can_see_loan(run["loan_id"]) and p.role not in ("title_peer", "insurance_peer")
    auth = one(conn, "SELECT organization_id FROM membership WHERE tenant_id = :t AND principal_id = :p", t=p.tenant_id, p=run["authorized_by"])
    return auth is not None and auth["organization_id"] == p.organization_id


def _audit(conn, ctx: Ctx, loan_id: str | None, event_type: str, details: dict[str, Any]) -> str | None:
    if not loan_id:
        return None
    loan = lock_loan(conn, ctx.db, ctx.tenant_id, loan_id)
    env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type=event_type, actor_ref=ctx.principal.ref(),
                       correlation_id=ctx.correlation_id, details=details)
    events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type=event_type, loan_version=loan["current_version"],
                actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, causation_id=env["event_id"], payload=details)
    return env["event_id"]


def create_run(ctx: Ctx, body: dict[str, Any]) -> dict[str, Any]:
    p = ctx.principal
    authorize(p, "agent.run")
    kind = body.get("agent_kind")
    if kind not in RUN_AUTHORIZER_ROLES:
        raise Invalid(f"agent_kind must be one of {sorted(RUN_AUTHORIZER_ROLES)}")
    if p.role != RUN_AUTHORIZER_ROLES[kind]:
        raise Forbidden(f"role '{p.role}' may not authorize a {kind} agent", code="AGENT_KIND_NOT_PERMITTED")
    loan_id = body.get("loan_id")
    if kind in ("closing_coordinator", "external_mcp"):
        if not isinstance(loan_id, str):
            raise Invalid("loan_id is required for this agent")
        authorize_loan(p, "agent.run", loan_id)
    else:
        loan_id = None
    allowed = {c.name for c in gateway.capabilities_for(kind)}
    requested = body.get("capabilities")
    if requested is None:
        requested = sorted(allowed)
    if not isinstance(requested, list) or not requested or not all(isinstance(x, str) for x in requested):
        raise Invalid("capabilities must be a non-empty list of names")
    outside = sorted(set(requested) - allowed)
    if outside:
        raise Forbidden("capabilities outside this agent's permitted set", code="CAPABILITY_NOT_PERMITTED", details={"capabilities": outside})
    consent = body.get("consent") or {}
    if consent.get("granted") is not True:
        raise Invalid("explicit human consent is required to start an agent run", code="CONSENT_REQUIRED")
    max_steps = int(body.get("max_steps") or 24)
    max_duration = int(body.get("max_duration_seconds") or 900)
    if not 1 <= max_steps <= MAX_STEPS_LIMIT or not 30 <= max_duration <= MAX_DURATION_LIMIT:
        raise Invalid(f"max_steps must be 1..{MAX_STEPS_LIMIT} and max_duration_seconds 30..{MAX_DURATION_LIMIT}")
    inference = _clean_inference(body.get("inference"))
    network = str(body.get("network_name") or "")[:120]
    review = network == "verdict-evidence-review" or inference.get("mode") == "evidence_review"
    if review:
        if kind != "external_mcp" or not isinstance(body.get("expected_version"), int):
            raise Invalid("Evidence Review requires a loan and its authorized revision", code="REVIEW_VERSION_REQUIRED")
        if body.get("capabilities") is not None and set(requested) != gateway.REVIEW_READS:
            raise Forbidden("Evidence Review requires exactly its six read capabilities", code="CAPABILITY_NOT_PERMITTED")
        requested = sorted(gateway.REVIEW_READS)
        inference["mode"] = "evidence_review"
    if inference.get("mode") == "external_model":
        required = {"get_loan_summary", "list_open_findings", "get_evidence_field",
                    "preview_financial_correction", "create_correction_proposal"}
        if not loan_id or not required.issubset(requested):
            raise Invalid("external_model mode requires a loan and the closing model capabilities", code="MODEL_CAPABILITIES_REQUIRED")
    if not network:
        raise Invalid("network_name is required")
    now = clock.now()
    deadline = clock.iso(now + timedelta(seconds=max_duration))
    with ctx.db.tx() as conn:
        if loan_id:
            require_closing(get_loan_row(conn, ctx.tenant_id, loan_id))
        if not ctx.settings.demo_mode:
            verify_delegation(conn, ctx.tenant_id, {"authorized_by": p.principal_id, "authority_token_hash": p.credential_digest,
                                                  "loan_id": loan_id, "agent_kind": kind}, lock=True)
        quotas.lock_tenant(conn, ctx.tenant_id)
        version = None
        if loan_id:
            if review:
                version = lock_loan(conn, ctx.db, ctx.tenant_id, loan_id)["current_version"]
                if version != body["expected_version"]:
                    raise Conflict("The authorized case revision is no longer current", code="STALE_VERSION")
            else:
                version = get_loan_row(conn, ctx.tenant_id, loan_id)["current_version"]
        svc = one(conn, """SELECT m.principal_id FROM membership m JOIN principal pr ON pr.principal_id = m.principal_id
                           WHERE m.tenant_id = :t AND m.organization_id = :o AND m.role = :r AND pr.kind = 'service' AND m.active = 1
                           ORDER BY m.principal_id LIMIT 1""", t=ctx.tenant_id, o=p.organization_id, r=AGENT_KIND_SERVICE_ROLE[kind])
        if svc is None:
            raise Conflict("no agent service principal is provisioned for this organization", code="AGENT_PRINCIPAL_MISSING")
        quotas.check(conn, ctx.settings, ctx.tenant_id, "agent_run")
        run_id = new_id("run")
        insert(conn, "agent_run", {
            "tenant_id": ctx.tenant_id, "run_id": run_id, "loan_id": loan_id, "agent_kind": kind,
            "objective": str(body.get("objective") or "")[:1000], "network_name": network,
            "network_digest": (str(body["network_digest"])[:128] if body.get("network_digest") else None),
            "network_origin": (str(body["network_origin"])[:200] if body.get("network_origin") else None),
            "agent_principal_id": svc["principal_id"], "authorized_by": p.principal_id,
            "approved_capabilities_json": dumps(sorted(set(requested))),
            "consent_json": dumps({"granted": True, "statement": str(consent.get("statement", ""))[:500],
                                   "origins": [str(o)[:200] for o in (consent.get("origins") or [])][:10], "granted_by": p.principal_id,
                                   "granted_at": clock.iso(now)}),
            "inference_json": dumps(inference), "state": "CREATED", "state_reason": None, "loan_version_at_start": version,
            "max_steps": max_steps, "steps_used": 0, "deadline_at": deadline, "correlation_id": ctx.correlation_id,
            "outcome_json": None, "created_at": clock.iso(now), "updated_at": clock.iso(now),
            "authority_token_hash": p.credential_digest,
        })
        execute(conn, "UPDATE agent_run SET state = 'AUTHORIZED', updated_at = :n WHERE tenant_id = :t AND run_id = :r", n=clock.iso(), t=ctx.tenant_id, r=run_id)
        _audit(conn, ctx, loan_id, "agent.run.authorized", {"run_id": run_id, "agent_kind": kind, "network": network,
                                                            "capabilities": sorted(set(requested)), "transitions": ["CREATED", "AUTHORIZED"]})
        token = issue_token(conn, prefix="run_", kind="agent_run", tenant_id=ctx.tenant_id, principal_id=svc["principal_id"],
                            expires_at=deadline, run_id=run_id, loan_scope=[loan_id] if loan_id else [])
        view = _run_view(conn, ctx.tenant_id, run_id)
    return {**view, "run_token": token, "token_note": "Run-scoped agent credential. Shown once. It cannot approve or reject proposals."}


def get_run(ctx: Ctx, run_id: str) -> dict[str, Any]:
    with ctx.db.read() as conn:
        view = _run_view(conn, ctx.tenant_id, run_id)
        if not ctx.principal.run_id:
            authorize(ctx.principal, "agent.read")
        if not _can_view(conn, ctx.principal, view):
            raise NotFound("agent run not found")
        return view


def model_contract(ctx: Ctx, run_id: str) -> dict[str, Any]:
    run = get_run(ctx, run_id)
    if run["inference"].get("mode") != "external_model" or not run["loan_id"]:
        raise Conflict("a loan-scoped external_model run is required", code="MODEL_MODE_REQUIRED")
    approved = set(run["approved_capabilities"])
    return {
        "run_id": run_id,
        "loan_id": run["loan_id"],
        "deadline_at": run["deadline_at"],
        "steps_remaining": 0 if run["terminal"] else max(0, run["max_steps"] - run["steps_used"]),
        "tools": [cap.describe() for cap in gateway.capabilities_for(run["agent_kind"]) if cap.name in approved],
        "instructions": [
            "Read the authorized loan, findings and supporting evidence before drafting.",
            "Explain financial results using the deterministic receipts, without independently calculating authoritative amounts.",
            "Use preview_financial_correction and its exact expected_version, evaluation_id and suggested_ops.",
            "Use one stable Idempotency-Key for each write and stop if the outcome is uncertain.",
            "Stop after creating a correction proposal. A separate human must approve.",
        ],
        "invocation_path": f"/v1/agent-runs/{run_id}/invocations",
        "release_allowed": False,
    }


def list_runs(ctx: Ctx, loan_id: str | None) -> dict[str, Any]:
    authorize(ctx.principal, "agent.read")
    with ctx.db.read() as conn:
        if loan_id:
            authorize_loan(ctx.principal, "agent.read", loan_id)
            rows = all_rows(conn, "SELECT run_id FROM agent_run WHERE tenant_id = :t AND loan_id = :l ORDER BY created_at DESC LIMIT 100",
                            t=ctx.tenant_id, l=loan_id)
        else:
            rows = all_rows(conn, "SELECT run_id FROM agent_run WHERE tenant_id = :t ORDER BY created_at DESC LIMIT 100", t=ctx.tenant_id)
        out = []
        for r in rows:
            v = _run_view(conn, ctx.tenant_id, r["run_id"], with_invocations=False)
            if _can_view(conn, ctx.principal, v):
                out.append(v)
        return {"items": out}


def _outcome(conn, ctx: Ctx, run_id: str) -> dict[str, Any]:
    summary = all_rows(conn, "SELECT tool_name, status, result_json FROM agent_invocation WHERE tenant_id = :t AND run_id = :r ORDER BY seq",
                       t=ctx.tenant_id, r=run_id)
    return {
        "invocations": len(summary),
        "succeeded": sum(1 for s in summary if s["status"] == "SUCCEEDED"),
        "denied": sum(1 for s in summary if s["status"] == "DENIED"),
        "proposals_created": [loads(s["result_json"]).get("proposal_id") for s in summary
                              if s["tool_name"] == "create_correction_proposal" and s["status"] == "SUCCEEDED"],
        "tasks_created": [loads(s["result_json"]).get("task_id") for s in summary if s["tool_name"] == "create_counterparty_task" and s["status"] == "SUCCEEDED"],
        "submissions": [loads(s["result_json"]).get("submission_id") for s in summary if s["tool_name"] == "submit_counterparty_evidence" and s["status"] == "SUCCEEDED"],
        "committed_writes_not_undone": [s["tool_name"] for s in summary if s["status"] == "SUCCEEDED"
                                        and gateway.CAPABILITIES.get(s["tool_name"]) and gateway.CAPABILITIES[s["tool_name"]].classification == "write"],
        "source": "server-recorded invocations (not model text)",
    }


def _finish(conn, ctx: Ctx, run: dict[str, Any], state: str, reason: str | None, *, report_hash: str | None = None) -> None:
    outcome = _outcome(conn, ctx, run["run_id"])
    execute(conn, "UPDATE agent_run SET state = :s, state_reason = :r, outcome_json = :o, updated_at = :n WHERE tenant_id = :t AND run_id = :id",
            s=state, r=reason, o=dumps(outcome), n=clock.iso(), t=ctx.tenant_id, id=run["run_id"])
    revoke_run_tokens(conn, ctx.tenant_id, run["run_id"])
    details = {"run_id": run["run_id"], "state": state, "reason": reason,
               "invocations": outcome["invocations"], "denied": outcome["denied"]}
    if report_hash is not None:
        details["report_hash"] = report_hash
    _audit(conn, ctx, run["loan_id"], f"agent.run.{state.lower()}", details)


class _RunGuardedDatabase:
    """The database a capability handler sees. Each of its write transactions first locks the
    run and refuses once the run has ended, so a cancel either precedes a write entirely or
    follows its commit; a write can never commit after the run was cancelled."""

    def __init__(self, db, tenant_id: str, run_id: str, fence: Any = None, *, demo_mode: bool,
                 write: bool, closing_operation: str | None, review: bool = False) -> None:
        self._db, self._tenant_id, self._run_id, self._fence = db, tenant_id, run_id, fence
        self._demo_mode = demo_mode
        self._write = write
        self._closing_operation = closing_operation
        self._review = review

    def __getattr__(self, name: str) -> Any:
        return getattr(self._db, name)

    @contextmanager
    def read(self) -> Iterator[Any]:
        if not self._review:
            with self._db.read() as conn:
                yield conn
            return
        with self.tx() as conn:
            yield conn

    @contextmanager
    def tx(self) -> Iterator[Any]:
        with self._db.tx() as conn:
            row = one(conn, "SELECT * FROM agent_run WHERE tenant_id = :t AND run_id = :r" + self._db.for_update(),
                      t=self._tenant_id, r=self._run_id)
            if self._fence is not None:
                self._fence.check(conn)
            if row is None or row["state"] in TERMINAL:
                raise Conflict("the run ended before this capability could execute", code="RUN_TERMINAL",
                               details={"state": row["state"] if row else None})
            if clock.iso() >= row["deadline_at"]:
                raise Conflict("the run deadline elapsed before the write", code="DEADLINE_EXCEEDED")
            if self._write and row["model_proposal_receipt"]:
                raise Forbidden("a model proposal is already awaiting independent review", code="HUMAN_APPROVAL_BOUNDARY")
            if not self._demo_mode:
                verify_delegation(conn, self._tenant_id, row, lock=True)
            if self._review:
                require_review_revision(conn, self._db, self._tenant_id, row)
            yield conn
            if self._closing_operation and one(conn, """SELECT 1 FROM idempotency_record
                    WHERE tenant_id = :t AND principal_id = :p AND idem_key = :k
                    AND route = 'proposals.create' AND status_code = 201""",
                    t=self._tenant_id, p=row["agent_principal_id"], k=self._closing_operation):
                execute(conn, """UPDATE agent_run SET model_proposal_receipt = :k, state = 'WAITING_FOR_HUMAN', updated_at = :n
                                WHERE tenant_id = :t AND run_id = :r""",
                        k=self._closing_operation, n=clock.iso(), t=self._tenant_id, r=self._run_id)


def _lock_run(conn, ctx: Ctx, run_id: str) -> dict[str, Any]:
    run = one(conn, "SELECT * FROM agent_run WHERE tenant_id = :t AND run_id = :r" + ctx.db.for_update(), t=ctx.tenant_id, r=run_id)
    if run is None:
        raise NotFound("agent run not found")
    return run


def require_review_revision(conn, db, tenant_id: str, run: dict[str, Any]) -> dict[str, Any]:
    loan = lock_loan(conn, db, tenant_id, run["loan_id"])
    if loan["current_version"] != run["loan_version_at_start"]:
        raise Conflict("The authorized case revision is no longer current", code="STALE_VERSION")
    return loan


def transition(ctx: Ctx, run_id: str, body: dict[str, Any]) -> dict[str, Any]:
    """The runtime reports where its loop stopped. Only non-forging transitions are accepted."""
    target = body.get("state")
    if target not in ("WAITING_FOR_EVIDENCE", "WAITING_FOR_HUMAN", "COMPLETED", "FAILED"):
        raise Invalid("state must be WAITING_FOR_EVIDENCE, WAITING_FOR_HUMAN, COMPLETED or FAILED")
    reason = str(body.get("reason") or "")[:300] or None
    with ctx.db.tx() as conn:
        run = _lock_run(conn, ctx, run_id)
        if ctx.principal.run_id != run_id and ctx.principal.principal_id != run["authorized_by"]:
            raise NotFound("agent run not found")
        if not ctx.settings.demo_mode:
            if ctx.principal.run_id:
                verify_delegation(conn, ctx.tenant_id, run, lock=True)
            else:
                verify_workspace_credential(conn, ctx.principal, lock=True)
        if ctx.fence is not None:
            ctx.fence.check(conn)
        state = as_of_now(run)["state"]
        if state in TERMINAL:
            raise Conflict(f"run is {state}", code="RUN_TERMINAL", details={"state": state})
        if gateway.is_evidence_review(run):
            if target != "FAILED":
                raise Conflict("Complete Evidence Review by saving its validated report", code="REPORT_REQUIRED")
            reason = "Evidence review failed"
        if target in TERMINAL:
            _finish(conn, ctx, run, target, reason)
        else:
            execute(conn, "UPDATE agent_run SET state = :s, state_reason = :r, updated_at = :n WHERE tenant_id = :t AND run_id = :id",
                    s=target, r=reason, n=clock.iso(), t=ctx.tenant_id, id=run_id)
        return _run_view(conn, ctx.tenant_id, run_id)


def cancel(ctx: Ctx, run_id: str, reason: str) -> dict[str, Any]:
    with ctx.db.tx() as conn:
        run = _lock_run(conn, ctx, run_id)
        authorizer = one(conn, "SELECT organization_id FROM membership WHERE tenant_id = :t AND principal_id = :p", t=ctx.tenant_id, p=run["authorized_by"])
        human_same_org = (ctx.principal.kind == "human" and not ctx.principal.run_id and authorizer is not None
                          and authorizer["organization_id"] == ctx.principal.organization_id)
        if not ctx.settings.demo_mode and human_same_org:
            human_same_org = role_allows(ctx.principal, "agent.run") and (
                run["loan_id"] is None or ctx.principal.can_see_loan(run["loan_id"]))
        if not (human_same_org or ctx.principal.run_id == run_id):
            raise NotFound("agent run not found")
        if not ctx.settings.demo_mode:
            if human_same_org:
                verify_workspace_credential(conn, ctx.principal, lock=True)
            else:
                verify_delegation(conn, ctx.tenant_id, run, lock=True)
        state = as_of_now(run)["state"]
        if state in TERMINAL:
            raise Conflict(f"run is {state}", code="RUN_TERMINAL", details={"state": state})
        safe_reason = "Evidence review cancelled" if gateway.is_evidence_review(run) else (reason or "cancelled")[:300]
        _finish(conn, ctx, run, "CANCELLED", safe_reason)
        return _run_view(conn, ctx.tenant_id, run_id)


def _status_for(exc: DomainError) -> str:
    # A lost automation lease must abort before any invocation, audit, or run-state write in this transaction.
    if exc.code == "LEASE_LOST":
        raise exc
    if exc.code == "POLICY_DENIED":
        return "DENIED"
    if exc.code in STALE_CODES:
        return "STALE"
    return "REFUSED"


DOMAIN_COMMITS = {
    "create_counterparty_task": ("tasks.create", gateway.task_commit_result),
    "create_correction_proposal": ("proposals.create", gateway.proposal_commit_result),
}


def _domain_commit(conn, ctx: Ctx, tool: str, operation_key: str | None) -> dict | None:
    if operation_key is None:
        return None
    route, serialize = DOMAIN_COMMITS[tool]
    record = one(conn, """SELECT response_json FROM idempotency_record WHERE tenant_id = :t
                          AND principal_id = :p AND idem_key = :key AND route = :route AND status_code = 201""",
                 t=ctx.tenant_id, p=ctx.principal.principal_id, key=operation_key, route=route)
    if record is None:
        return None
    return serialize(loads(record["response_json"]))


def invoke(ctx: Ctx, run_id: str, body: dict[str, Any], idem_key: str | None) -> dict[str, Any]:
    """Execute one capability for a run. Returns a structured receipt; never raises for tool-level outcomes."""
    p = ctx.principal
    if p.run_id != run_id:
        raise Forbidden("this credential is not bound to the run", code="RUN_CREDENTIAL_MISMATCH")
    tool = body.get("tool")
    agent_name = str(body.get("agent") or "unknown")[:80]
    raw_args = body.get("arguments") if body.get("arguments") is not None else {}
    if idem_key is not None and not (isinstance(idem_key, str) and re.fullmatch(r"[A-Za-z0-9._:-]{1,120}", idem_key)):
        raise Invalid("invalid Idempotency-Key")
    too_deep = artifacts.exceeds_json_depth(raw_args)
    if too_deep:
        # Avoid recursing in domain_hash and avoid colliding with valid empty arguments.
        args_hash = domain_hash(DOMAIN_REQUEST, {"tool": tool, "arguments_depth_exceeded": True})
    else:
        try:
            args_hash = domain_hash(DOMAIN_REQUEST, {"tool": tool, "arguments": raw_args})
        except CanonicalizationError as exc:
            raise Invalid("capability arguments must use exact values, without floating-point numbers") from exc

    operation_key = None
    if isinstance(tool, str) and tool in DOMAIN_COMMITS and idem_key:
        operation_key = "agent:" + domain_hash(DOMAIN_REQUEST, {"run": run_id, "key": idem_key})
    with ctx.db.tx() as conn:
        run = _lock_run(conn, ctx, run_id)
        review = gateway.is_evidence_review(run)
        if not ctx.settings.demo_mode:
            verify_delegation(conn, ctx.tenant_id, run, lock=True)
        if ctx.fence is not None:
            ctx.fence.check(conn)
        cap = gateway.CAPABILITIES.get(tool) if isinstance(tool, str) else None
        external_model = loads(run["inference_json"]).get("mode") == "external_model"
        is_write = cap is not None and cap.classification == "write"
        if external_model and is_write and not idem_key:
            raise Invalid("model writes require an Idempotency-Key", code="IDEMPOTENCY_KEY_REQUIRED")
        if review:
            require_review_revision(conn, ctx.db, ctx.tenant_id, run)
        if idem_key:
            prior = one(conn, "SELECT * FROM agent_invocation WHERE tenant_id = :t AND run_id = :r AND idempotency_key = :k",
                        t=ctx.tenant_id, r=run_id, k=idem_key)
            if prior:
                if prior["args_hash"] != args_hash:
                    raise Conflict("Idempotency-Key reused with different arguments", code="IDEMPOTENCY_MISMATCH")
                replay = {**_receipt(prior), "replayed": True}
                if prior["error_code"] in {"TIMEOUT_OUTCOME_UNKNOWN", "INTERNAL"}:
                    confirmed = _domain_commit(conn, ctx, tool, operation_key)
                    if confirmed is not None:
                        replay["reconciliation"] = {"receipt_source": "DOMAIN_COMMIT", "result": confirmed}
                return replay
            claim = one(conn, """SELECT args_hash FROM agent_invocation_claim
                                WHERE tenant_id = :t AND run_id = :r AND idempotency_key = :k""",
                        t=ctx.tenant_id, r=run_id, k=idem_key)
            if claim:
                if claim["args_hash"] != args_hash:
                    raise Conflict("Idempotency-Key reused with different arguments", code="IDEMPOTENCY_MISMATCH")
                confirmed = _domain_commit(conn, ctx, tool, operation_key)
                if confirmed is not None:
                    return {"status": "SUCCEEDED", "tool": tool, "classification": "write",
                            "replayed": True, "receipt_source": "DOMAIN_COMMIT", "result": confirmed}
                raise Conflict("Invocation has no final receipt yet. Check the run and domain records before retrying.",
                               code="INVOCATION_OUTCOME_UNKNOWN")
        if run["state"] in TERMINAL:
            raise Conflict(f"run is {run['state']}", code="RUN_TERMINAL", details={"state": run["state"], "reason": run["state_reason"]})
        if is_write and run["model_proposal_receipt"]:
            raise Forbidden("a model proposal is already awaiting independent review", code="HUMAN_APPROVAL_BOUNDARY")
        if clock.iso() >= run["deadline_at"]:
            _finish(conn, ctx, run, "FAILED", "DEADLINE_EXCEEDED")
            return {"status": "FAILED", "error_code": "DEADLINE_EXCEEDED", "run_state": "FAILED"}
        if run["steps_used"] >= run["max_steps"]:
            _finish(conn, ctx, run, "FAILED", "STEP_BUDGET_EXHAUSTED")
            return {"status": "FAILED", "error_code": "STEP_BUDGET_EXHAUSTED", "run_state": "FAILED"}
        if idem_key:
            insert(conn, "agent_invocation_claim", {
                "tenant_id": ctx.tenant_id, "run_id": run_id, "idempotency_key": idem_key, "args_hash": args_hash,
            })
        seq = run["steps_used"] + 1
        state = "WAITING_FOR_HUMAN" if run["model_proposal_receipt"] else "RUNNING"
        execute(conn, "UPDATE agent_run SET steps_used = :s, state = :state, updated_at = :n WHERE tenant_id = :t AND run_id = :r",
                s=seq, state=state, n=clock.iso(), t=ctx.tenant_id, r=run_id)
        approved = set(loads(run["approved_capabilities_json"]))
        loan_scope = run["loan_id"]

    started = time.perf_counter()
    status, error_code, result, classification, loan_id = "SUCCEEDED", None, {}, "read", loan_scope
    try:
        if too_deep:
            classification = cap.classification if cap is not None else "read"
            raise Invalid("arguments nested too deeply", code="INVALID_ARGUMENTS")
        if cap is None:
            raise DomainError(f"unknown capability {tool!r}", code="UNKNOWN_CAPABILITY", status=404)
        classification = cap.classification
        if (tool not in approved or run["agent_kind"] not in cap.agents
                or (review and tool not in gateway.REVIEW_READS)):
            raise Forbidden(f"capability {tool} was not approved for this run", code="CAPABILITY_NOT_APPROVED")
        args = gateway.parse_args(cap, raw_args)
        loan_id = gateway.loan_id_of(args) or loan_scope
        stop_key = operation_key if external_model and tool == "create_correction_proposal" else None
        guarded = dataclasses.replace(ctx, operation_key=operation_key, db=_RunGuardedDatabase(
            ctx.db, ctx.tenant_id, run_id, ctx.fence, demo_mode=ctx.settings.demo_mode,
            write=is_write, closing_operation=stop_key, review=review,
        ))
        future = _pool.submit(cap.handler, guarded, args)
        try:
            result = future.result(timeout=cap.timeout_seconds)
        except concurrent.futures.TimeoutError:
            status, error_code = "FAILED", "TIMEOUT_OUTCOME_UNKNOWN" if cap.classification == "write" else "TIMEOUT"
            result = {"outcome": "unknown" if cap.classification == "write" else "not_read",
                      "note": "Timed out. A write may or may not have happened; do not retry it blindly."}
    except DomainError as exc:
        status, error_code = _status_for(exc), exc.code
        result = {"ok": False, "code": exc.code, "message": exc.message, "details": exc.details}
    except Exception as exc:  # pragma: no cover - defensive
        status, error_code = "FAILED", "INTERNAL"
        result = {"ok": False, "code": "INTERNAL", "message": type(exc).__name__}
    duration = int((time.perf_counter() - started) * 1000)

    with ctx.db.tx() as conn:
        run = _lock_run(conn, ctx, run_id)
        # Fence every write in this transaction, not only writes made by capability handlers.
        if ctx.fence is not None:
            ctx.fence.check(conn)
        version = None
        if loan_id:
            row = one(conn, "SELECT current_version FROM loan WHERE tenant_id = :t AND loan_id = :l", t=ctx.tenant_id, l=loan_id)
            version = row["current_version"] if row else None
        audit_id = None
        if classification == "write" or status == "DENIED":
            audit_id = _audit(conn, ctx, loan_id if loan_id == loan_scope else None, "agent.tool.invoked",
                              {"run_id": run_id, "tool": tool, "status": status, "error_code": error_code, "seq": seq})
        inv_id = new_id("inv")
        insert(conn, "agent_invocation", {
            "tenant_id": ctx.tenant_id, "invocation_id": inv_id, "run_id": run_id, "seq": seq, "agent_name": agent_name,
            "tool_name": str(tool)[:80], "classification": classification, "args_json": dumps({} if too_deep or not isinstance(raw_args, dict) else raw_args),
            "args_hash": args_hash, "status": status, "result_json": dumps(result), "error_code": error_code, "loan_version": version,
            "idempotency_key": idem_key, "duration_ms": duration, "audit_event_id": audit_id, "created_at": clock.iso(),
        })
        if idem_key:
            execute(conn, """DELETE FROM agent_invocation_claim
                             WHERE tenant_id = :t AND run_id = :r AND idempotency_key = :k""",
                    t=ctx.tenant_id, r=run_id, k=idem_key)
        if run["state"] in TERMINAL and status == "SUCCEEDED" and classification == "write":
            # The write committed before the run ended; the ended run's summary must list it.
            execute(conn, "UPDATE agent_run SET outcome_json = :o WHERE tenant_id = :t AND run_id = :r",
                    o=dumps(_outcome(conn, ctx, run_id)), t=ctx.tenant_id, r=run_id)
        elif run["state"] not in TERMINAL:
            if status == "DENIED" and classification == "write":
                _finish(conn, ctx, run, "BLOCKED", f"policy denied {tool}")
            elif status == "STALE" and classification == "write":
                _finish(conn, ctx, run, "STALE", f"{error_code} on {tool}; start a new run from current state")
            elif status == "SUCCEEDED" and tool == "create_counterparty_task" and not run["model_proposal_receipt"]:
                execute(conn, "UPDATE agent_run SET state = 'WAITING_FOR_EVIDENCE', updated_at = :n WHERE tenant_id = :t AND run_id = :r",
                        n=clock.iso(), t=ctx.tenant_id, r=run_id)
            elif status == "SUCCEEDED" and tool == "create_correction_proposal":
                execute(conn, "UPDATE agent_run SET state = 'WAITING_FOR_HUMAN', updated_at = :n WHERE tenant_id = :t AND run_id = :r",
                        n=clock.iso(), t=ctx.tenant_id, r=run_id)
        row = one(conn, "SELECT * FROM agent_invocation WHERE tenant_id = :t AND invocation_id = :i", t=ctx.tenant_id, i=inv_id)
        state = one(conn, "SELECT state FROM agent_run WHERE tenant_id = :t AND run_id = :r", t=ctx.tenant_id, r=run_id)["state"]
    return {**_receipt(row), "run_state": state}


def _receipt(row: dict[str, Any]) -> dict[str, Any]:
    return {"invocation_id": row["invocation_id"], "seq": row["seq"], "tool": row["tool_name"], "classification": row["classification"],
            "status": row["status"], "error_code": row["error_code"], "loan_version": row["loan_version"], "result": loads(row["result_json"]),
            "duration_ms": row["duration_ms"], "audit_event_id": row["audit_event_id"]}
