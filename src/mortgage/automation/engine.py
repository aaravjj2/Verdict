"""Offline Automation engine: drives one authorized run through the capability gateway, without a model.

Each advance observes the loan through the run's own capabilities, asks the planner for one step,
executes it through agents.invoke (the same gateway path a model-driven runtime uses, so scope,
approved capabilities, step budget, deadline, cancellation, the policy firewall and the audit
chain all apply), folds the result back into its view and plans again. It pauses when a
consequential write needs the closer's confirmation, when it must wait for a counterparty or an
approver, or when it hands the file to a person.

Memory is durable and server-side: earlier results come from this run's recorded invocations,
never from the browser. Consequential writes carry an idempotency key derived from the confirmed
step, so a retried confirmation after an interruption cannot write twice.
"""

from __future__ import annotations

import dataclasses
from datetime import timedelta
from typing import Any

from ..db import (
    Database,
    Settings,
    all_rows,
    clock,
    execute,
    insert,
    loads,
    new_id,
    one,
)
from ..errors import Conflict, Forbidden, Invalid, Unauthenticated
from ..services import agents, sessions
from ..services.loans import Ctx
from .lease import LeaseLost, acquire, read_state
from .planner import ProposalMemo, Step, World, analyse, intent_of, plan

MODE = "offline automation (deterministic rules, no model)"
AGENT_NAME = "offline-automation"
NETWORK_NAME = "offline_automation"
INFERENCE_LABEL = {"mode": MODE, "provider": "none", "model": "none"}
MAX_STEPS_PER_ADVANCE = 24
STOP_STATES = {"COMPLETED", "FAILED", "CANCELLED", "BLOCKED", "STALE"}
# Where the worker may pick a run up again by itself. NEEDS_CONFIRMATION always waits for the closer.
RESUMABLE = ("WAITING_FOR_EVIDENCE", "WAITING_FOR_HUMAN", "PROGRESS")
# Loan events from someone other than the run itself that can change what the engine decides.
WAKE_EVENTS = ("evidence.received", "evaluation.completed", "commit.applied", "decision.recorded", "proposal.stale",
               "proposal.expired", "task.submitted", "task.validated", "task.rejected", "task.expired", "readiness.changed")
# A run the worker resumed this often stops being resumed automatically; the closer can still continue it.
MAX_WORKER_RESUMES = 25
ERROR_BACKOFF_SECONDS = 30
LAPSED = "This run's time to act has passed, or its authorization ended. What it already sent or proposed still stands."


class AutomationBusy(Exception):
    """Another process holds the run's lease. Transient: the worker retries the job with backoff."""


class _Stop(Exception):
    def __init__(self, status: str, reason: str, run_state: str | None = None) -> None:
        super().__init__(reason)
        self.status, self.reason, self.run_state = status, reason, run_state


class _Advance:
    def __init__(self, ctx: Ctx, run: dict[str, Any]) -> None:
        self.ctx, self.run_id, self.loan_id = ctx, run["run_id"], run["loan_id"]
        self.decisions: list[dict[str, Any]] = []
        self.cursor: int | None = None
        self.world = World(loan_id=run["loan_id"], caps=frozenset(run["approved_capabilities"]))
        self.memory(run)
        self.next_decision = self._last_decision_seq() + 1

    # ------------------------------------------------------------------ durable memory

    def memory(self, run: dict[str, Any]) -> None:
        """Rebuild what earlier advances learned from this run's server-recorded invocations."""
        w = self.world
        by_id: dict[str, ProposalMemo] = {}
        suspicious: set[str] = set()
        for inv in run.get("invocations") or []:
            tool, status, args, result = inv["tool"], inv["status"], inv.get("arguments") or {}, inv.get("result") or {}
            if inv.get("error_code") == "TIMEOUT_OUTCOME_UNKNOWN":
                w.unknown_writes.append({"tool": tool, "seq": inv["seq"], "arguments": args})
            if status != "SUCCEEDED":
                continue
            if tool == "get_evidence_field":
                w.fields[result["artifact_id"]] = result
                art = {"artifact_id": result["artifact_id"], "kind": result.get("kind", "")}
                if analyse(art, result).suspicious:
                    suspicious.add(result["artifact_id"])
            elif tool == "verify_audit_receipt":
                w.audit, w.audit_covers = result, frozenset(suspicious)
            elif tool == "prepare_evidence_request":
                w.requests[(result["kind"], int(result["version"]))] = result
            elif tool == "list_open_findings" and result.get("evaluation_id"):
                w.findings = result
            elif tool == "preview_financial_correction":
                w.preview = result
            elif tool == "create_counterparty_task":
                key = args.get("kind", "")
                if key == "TITLE_FEE_REVISION":
                    fee = (args.get("instructions") or "").split("]", 1)[0].lstrip("[")
                    key = f"TITLE_FEE_REVISION:{fee}"
                w.requested[key] = w.requested.get(key, 0) + 1
            elif tool == "create_correction_proposal":
                by_id[result["proposal_id"]] = ProposalMemo(
                    result["proposal_id"], args.get("action_type", ""), intent_of(args.get("action_type", ""), args.get("ops") or []),
                    int(args.get("expected_version") or 0), result.get("status", "PENDING_REVIEW"))
            elif tool == "get_proposal_status" and result.get("proposal_id") in by_id:
                memo = by_id[result["proposal_id"]]
                memo.status, memo.status_reason, memo.decision = result.get("status"), result.get("status_reason"), result.get("decision")
        w.proposals = list(by_id.values())

    def _last_decision_seq(self) -> int:
        with self.ctx.db.read() as conn:
            row = one(conn, "SELECT MAX(seq) AS m FROM automation_decision WHERE tenant_id = :t AND run_id = :r",
                      t=self.ctx.tenant_id, r=self.run_id)
        return int(row["m"] or 0) if row else 0

    # ------------------------------------------------------------------ gateway calls

    def call(self, tool: str, arguments: dict[str, Any], key: str | None = None) -> dict[str, Any]:
        if self.ctx.fence is not None:
            self.ctx.fence.renew()
        try:
            receipt = agents.invoke(self.ctx, self.run_id, {"tool": tool, "agent": AGENT_NAME, "arguments": arguments}, key)
        except Conflict as exc:
            state = (exc.details or {}).get("state")
            if exc.code == "RUN_TERMINAL":
                raise _Stop(state or "CANCELLED", f"The run is {state or 'ended'}; no further tool call can run.", state) from exc
            raise
        if receipt.get("error_code") == "LEASE_LOST":
            raise LeaseLost()
        if receipt.get("status") == "FAILED" and receipt.get("error_code") in ("STEP_BUDGET_EXHAUSTED", "DEADLINE_EXCEEDED"):
            raise _Stop("FAILED", f"{receipt['error_code']}: the run's budget ended before the workflow finished.", "FAILED")
        if receipt.get("error_code") == "RUN_TERMINAL":
            state = receipt.get("run_state") or "CANCELLED"
            raise _Stop(state, f"The run became {state} while {tool} was running; its write did not commit.", state)
        return receipt

    def observe(self, *, fresh: bool = False) -> None:
        """Re-read the loan, its evidence and its tasks. ``fresh`` starts an advance: proposal statuses
        may have been decided by a person since, so each is re-checked once."""
        w = self.world
        if "get_loan_summary" not in w.caps:
            raise _Stop("HANDED_OFF", "This run was not authorized to call get_loan_summary, so the engine cannot observe the loan.")
        # Everything after this cursor may be unseen; the worker resumes the run when such an event arrives.
        with self.ctx.db.read() as conn:
            row = one(conn, "SELECT last_event_seq FROM loan WHERE tenant_id = :t AND loan_id = :l", t=self.ctx.tenant_id, l=self.loan_id)
        self.cursor = int(row["last_event_seq"]) if row else 0
        w.summary = self._read("get_loan_summary", {"loan_id": self.loan_id})
        w.evidence = self._read("list_evidence", {"loan_id": self.loan_id})["artifacts"] if "list_evidence" in w.caps else []
        w.tasks = self._read("list_loan_tasks", {"loan_id": self.loan_id})["items"] if "list_loan_tasks" in w.caps else []
        if fresh:
            for p in w.proposals:
                p.checked = False

    def observe_after(self, tool: str) -> None:
        """Re-read only what this write can change. The next advance re-reads everything, and the
        gateway's version check refuses a write planned on anything older."""
        w = self.world
        if tool == "create_correction_proposal":
            return
        if tool == "create_counterparty_task" and "list_loan_tasks" in w.caps:
            w.tasks = self._read("list_loan_tasks", {"loan_id": self.loan_id})["items"]
            return
        if tool == "calculate_closing_compliance":
            w.summary = self._read("get_loan_summary", {"loan_id": self.loan_id})
            return
        self.observe()

    def _read(self, tool: str, args: dict[str, Any]) -> dict[str, Any]:
        receipt = self.call(tool, args)
        if receipt["status"] != "SUCCEEDED":
            raise _Stop("HANDED_OFF", f"{tool} was refused ({receipt.get('error_code')}): {receipt['result'].get('message', '')}".strip())
        self.note("observe", "OBSERVE", f"Read {tool}.", "read", tool=tool, receipt=receipt, outcome="SUCCEEDED")
        return receipt["result"]

    # ------------------------------------------------------------------ decision log

    def note(self, workflow: str, rule: str, rationale: str, kind: str, *, tool: str | None = None, digest: str | None = None,
             receipt: dict[str, Any] | None = None, outcome: str) -> dict[str, Any]:
        entry = {"seq": self.next_decision, "workflow": workflow, "rule": rule, "kind": kind, "rationale": rationale[:2000], "tool": tool,
                 "digest": digest, "invocation_seq": receipt.get("seq") if receipt else None, "outcome": outcome, "created_at": clock.iso()}
        if rule != "OBSERVE":
            with self.ctx.db.tx() as conn:
                if self.ctx.fence is not None:
                    self.ctx.fence.check(conn)
                insert(conn, "automation_decision", {"tenant_id": self.ctx.tenant_id, "run_id": self.run_id, **entry})
            self.next_decision += 1
        self.decisions.append({**entry, "seq": entry["seq"] if rule != "OBSERVE" else None})
        return entry

    # ------------------------------------------------------------------ the loop

    def run(self, confirm: str | None, decline: str | None) -> dict[str, Any]:
        self.observe(fresh=True)
        for _ in range(MAX_STEPS_PER_ADVANCE):
            step = plan(self.world)
            v = self.world.version
            if step.kind == "read":
                self.execute(step)
                continue
            if step.kind == "refresh":
                self.note(step.workflow, step.rule, step.rationale, "refresh", outcome="REFRESHED")
                self.observe()
                continue
            if step.kind == "write" and not step.confirm:
                self.execute(step)
                self.observe_after(step.tool)
                continue
            if step.kind == "write":
                d = step.digest(v)
                if decline == d:
                    self.note(step.workflow, step.rule, f"The closer declined: {step.rationale}", "handoff", tool=step.tool, digest=d, outcome="DECLINED")
                    return self.finish("HANDED_OFF", f"Closer declined {step.tool} ({step.rule}); the engine stopped instead of choosing another action.")
                if confirm != d:
                    changed = confirm is not None
                    self.note(step.workflow, step.rule, step.rationale, "write", tool=step.tool, digest=d, outcome="NEEDS_CONFIRMATION")
                    return self.result("NEEDS_CONFIRMATION", "The loan changed since that confirmation; review the new action."
                                       if changed else f"{step.tool} needs the closer's confirmation.",
                                       pending={"digest": d, "tool": step.tool, "arguments": step.arguments, "rule": step.rule,
                                                "workflow": step.workflow, "rationale": step.rationale, "loan_version": v,
                                                "warnings": list(step.warnings)})
                confirm = None
                self.execute(step, key=f"auto-{d}")
                self.observe_after(step.tool)
                continue
            if step.kind == "wait":
                self.note(step.workflow, step.rule, step.rationale, "wait", outcome=step.wait_state)
                return self.wait(step)
            self.note(step.workflow, step.rule, step.rationale, step.kind, outcome="COMPLETED" if step.kind == "finish" else "HANDED_OFF")
            return self.finish("COMPLETED" if step.kind == "finish" else "HANDED_OFF", step.rationale, warnings=step.warnings)
        return self.result("PROGRESS", f"Made {MAX_STEPS_PER_ADVANCE} decisions in this advance; advance again to continue.")

    def execute(self, step: Step, key: str | None = None) -> None:
        receipt = self.call(step.tool, step.arguments, key)
        status, w = receipt["status"], self.world
        self.note(step.workflow, step.rule, step.rationale, step.kind, tool=step.tool, digest=key[5:] if key else None,
                  receipt=receipt, outcome=status if not receipt.get("replayed") else f"{status} (replayed)")
        state = receipt.get("run_state")
        if state in STOP_STATES:
            why = {"BLOCKED": "The policy firewall denied the write and ended the run.",
                   "STALE": "The loan changed between the engine's read and its write, so the gateway refused it and ended the run. "
                            "Start a new run from the current state."}.get(state, f"The run is {state}.")
            raise _Stop(state, f"{step.tool}: {receipt.get('error_code') or status}. {why}", state)
        if status == "STALE":
            self.observe()
            w.findings = w.preview = None
            return
        if status == "FAILED" and receipt.get("error_code") == "TIMEOUT_OUTCOME_UNKNOWN":
            w.unknown_writes.append({"tool": step.tool, "seq": receipt["seq"], "arguments": step.arguments})
            return
        if status != "SUCCEEDED":
            raise _Stop("HANDED_OFF", f"{step.tool} was {status} ({receipt.get('error_code')}): {receipt['result'].get('message', '')}".strip())
        result = receipt["result"]
        if step.tool == "get_evidence_field":
            w.fields[result["artifact_id"]] = result
        elif step.tool == "verify_audit_receipt":
            w.audit = result
            w.audit_covers = frozenset(a for a, view in w.fields.items() if analyse({"artifact_id": a, "kind": view.get("kind", "")}, view).suspicious)
        elif step.tool == "prepare_evidence_request":
            w.requests[(result["kind"], int(result["version"]))] = result
        elif step.tool == "list_open_findings":
            w.findings = result if result.get("evaluation_id") else None
        elif step.tool == "preview_financial_correction":
            w.preview = result
        elif step.tool == "calculate_closing_compliance":
            w.findings = w.preview = None
        elif step.tool == "get_proposal_status":
            for p in w.proposals:
                if p.proposal_id == result["proposal_id"]:
                    p.status, p.status_reason, p.decision, p.checked = result["status"], result.get("status_reason"), result.get("decision"), True
        elif step.tool == "create_counterparty_task":
            w.requested[step.need_key] = w.requested.get(step.need_key, 0) + 1
        elif step.tool == "create_correction_proposal":
            args = step.arguments
            w.proposals.append(ProposalMemo(result["proposal_id"], args["action_type"], intent_of(args["action_type"], args["ops"]),
                                            args["expected_version"], result.get("status", "PENDING_REVIEW"), checked=True))

    # ------------------------------------------------------------------ pauses and ends

    def wait(self, step: Step) -> dict[str, Any]:
        view = agents.get_run(self.ctx, self.run_id)
        if view["state"] != step.wait_state or view["state_reason"] != step.rationale[:300]:
            agents.transition(self.ctx, self.run_id, {"state": step.wait_state, "reason": step.rationale})
        return self.result(step.wait_state, step.rationale, waiting={"state": step.wait_state, "rule": step.rule, "workflow": step.workflow,
                                                                     "watch": step.watch or {}})

    def finish(self, status: str, reason: str, warnings: tuple[str, ...] = ()) -> dict[str, Any]:
        text = reason if status == "COMPLETED" else f"Handed off to a person: {reason}"
        agents.transition(self.ctx, self.run_id, {"state": "COMPLETED", "reason": text[:300]})
        return self.result(status, text, warnings=list(warnings))

    def result(self, status: str, message: str, **extra: Any) -> dict[str, Any]:
        view = agents.get_run(self.ctx, self.run_id)
        s = self.world.summary or {}
        return {"run_id": self.run_id, "mode": MODE, "model": None, "status": status, "message": message, "run_state": view["state"],
                "steps_used": view["steps_used"], "max_steps": view["max_steps"], "loan_version": s.get("version"),
                "readiness": s.get("readiness"), "decisions": self.decisions, "pending": None, "waiting": None, "warnings": [], **extra}


def _check_offline_run(run: dict[str, Any]) -> dict[str, Any]:
    if run["agent_kind"] != "closing_coordinator" or not run["loan_id"]:
        raise Invalid("Offline Automation drives closing-coordinator runs only", code="AUTOMATION_KIND_UNSUPPORTED")
    if (run.get("inference") or {}).get("mode") != MODE:
        raise Conflict("this run was authorized for model-driven orchestration, so the deterministic engine will not drive it",
                       code="AUTOMATION_MODE_MISMATCH", details={"mode": (run.get("inference") or {}).get("mode")})
    return run


def _ended(run: dict[str, Any]) -> dict[str, Any]:
    return {"run_id": run["run_id"], "mode": MODE, "model": None, "status": run["state"], "message": run["state_reason"] or f"The run is {run['state']}.",
            "run_state": run["state"], "steps_used": run["steps_used"], "max_steps": run["max_steps"], "decisions": [], "pending": None,
            "waiting": None, "warnings": []}


def _drive(ctx: Ctx, run: dict[str, Any], body: dict[str, Any], *, owner: str, resumed: bool = False,
           expect_fence: int | None = None) -> dict[str, Any]:
    """Advance under the run's database lease. Whatever happens, the lease is released with where the run stopped."""
    lease = acquire(ctx.db, ctx.tenant_id, run["run_id"], run["loan_id"], owner, expect_fence=expect_fence)
    if lease is None:
        raise Conflict("this run is already advancing", code="AUTOMATION_BUSY")
    ctx = dataclasses.replace(ctx, fence=lease)
    engine: _Advance | None = None
    out: dict[str, Any] | None = None
    error: str | None = None
    try:
        engine = _Advance(ctx, run)
        try:
            out = engine.run(body.get("confirm"), body.get("decline"))
        except _Stop as stop:
            if stop.status == "HANDED_OFF":
                engine.note("handoff", "ENGINE.STOP", stop.reason, "handoff", outcome="HANDED_OFF")
                current = agents.get_run(ctx, run["run_id"])
                if current["state"] not in STOP_STATES:
                    out = engine.finish("HANDED_OFF", stop.reason)
            if out is None:
                out = engine.result(stop.run_state or stop.status, stop.reason)
        return out
    except LeaseLost:
        # Another process took over after this lease expired. It owns the run's state now.
        lease = None
        raise
    except Exception as exc:
        error = type(exc).__name__
        raise
    finally:
        if lease is not None:
            lease.release(out, event_cursor=engine.cursor if engine is not None and out is not None else None, resumed=resumed, error=error)


def advance(ctx: Ctx, run_id: str, body: dict[str, Any]) -> dict[str, Any]:
    """Run the engine under the run's own credential until it needs a confirmation, must wait, or the workflow ends."""
    if ctx.principal.run_id != run_id:
        raise Forbidden("Offline Automation runs only under this run's own credential", code="RUN_CREDENTIAL_MISMATCH")
    run = _check_offline_run(agents.get_run(ctx, run_id))
    if run["terminal"]:
        return _ended(run)
    return _drive(ctx, run, body, owner=f"api:{new_id('adv')}")


def _as_run(db: Database, settings: Settings, tenant_id: str, run_id: str, correlation_id: str) -> Ctx:
    with db.read() as conn:
        return Ctx(db, settings, sessions.run_principal(conn, tenant_id, run_id), correlation_id)


def resume_as_authorizer(ctx: Ctx, run_id: str, body: dict[str, Any]) -> dict[str, Any]:
    """The person who authorized the run continues it from any tab, with their own session. The engine
    still acts as the run's agent principal, inside the run's capabilities, scope, budget and deadline."""
    p = ctx.principal
    if p.run_id or p.kind != "human":
        raise Forbidden("only the person who authorized this run may continue it", code="NOT_RUN_AUTHORIZER")
    run = _check_offline_run(agents.get_run(ctx, run_id))
    if run["authorized_by"] != p.principal_id:
        raise Forbidden("only the person who authorized this run may continue it", code="NOT_RUN_AUTHORIZER")
    if run["terminal"]:
        return _ended(run)
    try:
        run_ctx = _as_run(ctx.db, ctx.settings, ctx.tenant_id, run_id, ctx.correlation_id)
    except Unauthenticated as exc:
        raise Conflict("the run's authorization has ended; authorize a new run", code="RUN_AUTHORIZATION_ENDED") from exc
    return _drive(run_ctx, run, body, owner=f"human:{new_id('adv')}")


def due_for_resume(db: Database, limit: int = 50) -> list[dict[str, Any]]:
    """Waiting runs with a relevant loan event they have not seen, or that paused mid-way (PROGRESS)."""
    now_dt = clock.now()
    now = clock.iso(now_dt)
    retry_cutoff = clock.iso(now_dt - timedelta(seconds=ERROR_BACKOFF_SECONDS))
    states = ", ".join(f"'{s}'" for s in RESUMABLE)
    ended = ", ".join(f"'{s}'" for s in sorted(STOP_STATES))
    kinds = ", ".join(f"'{e}'" for e in WAKE_EVENTS)
    with db.read() as conn:
        rows = all_rows(conn, f"""SELECT s.tenant_id, s.run_id, s.loan_id, s.status, s.event_cursor, s.fence, s.resumes, r.agent_principal_id
            FROM automation_state s JOIN agent_run r ON r.tenant_id = s.tenant_id AND r.run_id = s.run_id
            WHERE s.status IN ({states}) AND r.state NOT IN ({ended})
              AND (s.lease_owner IS NULL OR s.lease_expires_at < :now)
              AND (s.last_error IS NULL OR s.updated_at <= :retry_cutoff)
            ORDER BY s.updated_at LIMIT :n""", now=now, retry_cutoff=retry_cutoff, n=limit)
        due = []
        for s in rows:
            if s["status"] != "PROGRESS":
                ev = one(conn, f"""SELECT MAX(seq) AS m FROM domain_event WHERE tenant_id = :t AND loan_id = :l AND seq > :c
                    AND event_type IN ({kinds}) AND actor_ref <> :me""",
                         t=s["tenant_id"], l=s["loan_id"], c=s["event_cursor"], me=f"agent:{s['agent_principal_id']}:{s['run_id']}")
                if not ev or ev["m"] is None:
                    continue
                s["wake_seq"] = ev["m"]
            due.append(s)
    return due


def _mark(db: Database, tenant_id: str, run_id: str, fence: int, status: str, message: str) -> None:
    with db.tx() as conn:
        execute(conn, """UPDATE automation_state SET status = :s, message = :m, updated_at = :n
            WHERE tenant_id = :t AND run_id = :r AND fence = :f AND (lease_owner IS NULL OR lease_expires_at < :n)""",
                s=status, m=message, n=clock.iso(), t=tenant_id, r=run_id, f=fence)


def resume_waiting(db: Database, settings: Settings, tenant_id: str, run_id: str, fence: int, owner: str) -> dict[str, Any]:
    """Worker entry point. Advances a waiting run once for the state it was woken in (``fence``).
    Duplicate wake-ups for the same state, cancelled or ended runs, and runs another process is
    advancing are skipped without consuming a step. Never confirms a consequential write."""
    with db.read() as conn:
        state = read_state(conn, tenant_id, run_id)
        run_row = one(conn, "SELECT state, loan_id FROM agent_run WHERE tenant_id = :t AND run_id = :r", t=tenant_id, r=run_id)
    if state is None or run_row is None or state["fence"] != fence:
        return {"skipped": "already advanced"}
    if state["status"] not in RESUMABLE:
        return {"skipped": f"not waiting ({state['status']})"}
    if run_row["state"] in STOP_STATES:
        _mark(db, tenant_id, run_id, fence, run_row["state"], f"The run is {run_row['state']}; it is not resumed.")
        return {"skipped": f"run {run_row['state']}"}
    if state["resumes"] >= MAX_WORKER_RESUMES:
        _mark(db, tenant_id, run_id, fence, "RESUME_LIMIT", f"Resumed automatically {state['resumes']} times; continue it from the workspace.")
        return {"skipped": "resume limit"}
    try:
        ctx = _as_run(db, settings, tenant_id, run_id, new_id("corr"))
    except Unauthenticated:
        _mark(db, tenant_id, run_id, fence, "AUTHORIZATION_ENDED", LAPSED)
        return {"skipped": "authorization ended"}
    run = _check_offline_run(agents.get_run(ctx, run_id))
    try:
        out = _drive(ctx, run, {}, owner=owner, resumed=True, expect_fence=fence)
    except Conflict as exc:
        if exc.code == "AUTOMATION_BUSY":
            with db.read() as conn:
                now = read_state(conn, tenant_id, run_id)
            if now is None or now["fence"] != fence:
                return {"skipped": "already advanced"}
            raise AutomationBusy(run_id) from exc
        if exc.code == "LEASE_LOST":
            return {"skipped": "superseded by another process"}
        raise
    return {"status": out["status"], "run_state": out["run_state"], "steps_used": out["steps_used"]}


def decisions(ctx: Ctx, run_id: str) -> dict[str, Any]:
    """The engine's decision log for a run, and where the run stands, visible to whoever may view the run."""
    run = agents.get_run(ctx, run_id)
    with ctx.db.read() as conn:
        rows = all_rows(conn, "SELECT * FROM automation_decision WHERE tenant_id = :t AND run_id = :r ORDER BY seq",
                        t=ctx.tenant_id, r=run_id)
        state = read_state(conn, ctx.tenant_id, run_id)
        # A paused run keeps its last state after its time is up. Nothing can continue it, so it is not reported as waiting.
        lapsed = False
        stored = one(conn, "SELECT state FROM agent_run WHERE tenant_id = :t AND run_id = :r", t=ctx.tenant_id, r=run_id)
        if state is not None and stored["state"] not in STOP_STATES:
            try:
                sessions.run_principal(conn, ctx.tenant_id, run_id)
            except Unauthenticated:
                lapsed = True
    durable = None
    if state is not None:
        status = "AUTHORIZATION_ENDED" if lapsed else run["state"] if run["terminal"] else state["status"]
        message = LAPSED if lapsed else run["state_reason"] if run["terminal"] and run["state_reason"] else state["message"]
        over = run["terminal"] or lapsed
        durable = {"status": status, "message": message,
                   "pending": None if over else loads(state["pending_json"]),
                   "waiting": None if over else loads(state["waiting_json"]),
                   "advancing": state["lease_owner"] is not None and (state["lease_expires_at"] or "") >= clock.iso(),
                   "worker_resumes": state["resumes"], "updated_at": state["updated_at"],
                   "run_state": run["state"], "steps_used": run["steps_used"], "max_steps": run["max_steps"]}
    return {"run_id": run_id, "mode": (run.get("inference") or {}).get("mode"), "offline": (run.get("inference") or {}).get("mode") == MODE,
            "state": durable,
            "items": [{k: r[k] for k in ("seq", "workflow", "rule", "kind", "rationale", "tool", "digest", "invocation_seq", "outcome", "created_at")}
                      for r in rows]}


__all__ = ["AGENT_NAME", "INFERENCE_LABEL", "MODE", "NETWORK_NAME", "advance", "decisions", "due_for_resume", "resume_as_authorizer",
           "resume_waiting"]
