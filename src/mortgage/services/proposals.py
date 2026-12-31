"""Human Hold & Commit: immutable version-bound proposals and decisions.

Approval protocol (RFC-001 §10):
 1. Proposal = canonical intent (action, exact ops, policy version, snapshot hash,
    expected version, required role, expiry, destination, risk) → intent_hash.
 2. Decision POST carries proposal id, expected version, intent hash, Idempotency-Key.
    Server recomputes the canonical hash, checks role, segregation of duties,
    freshness and expiry; rejects stale/altered/expired/unauthorized requests.
 3. Decision + audit event + local state change + outbox commit in ONE transaction.
    If the audit write fails nothing is committed.
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from sqlalchemy import Connection, String, bindparam, text
from sqlalchemy.exc import IntegrityError

from ..canonical import DOMAIN_INTENT, DOMAIN_REQUEST, domain_hash
from ..db import all_rows, clock, dumps, execute, insert, loads, new_id, one
from ..errors import Conflict, DomainError, Forbidden, Invalid, NotFound, PolicyDenied, Unavailable
from ..metrics import metrics
from ..policy import rule_pack as packs
from ..policy.firewall import authorize, authorize_loan, check_proposal, prohibited_reasons
from . import audit, events, idempotency
from .evaluations import get_evaluation
from .loans import (Ctx, DISCLOSURE_HOLD, digest_of, get_version, lock_loan, new_version, page_rows, require_closing, snapshot_hash, state_digest,
                    stale_pending_proposals, unresolved_disclosure)

DECISION_REASON_CODES = {"VERIFIED_CORRECTION", "EVIDENCE_INSUFFICIENT", "POLICY_CONCERN", "READY_CONFIRMED", "OTHER"}


def _field_lookup(conn: Connection, tenant_id: str, loan_id: str, ops: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """Resolve every referenced field for this loan in one query.

    One statement per proposal, not one per reference: `ops` is schema-bounded (20 through the API, 10 through the
    agent gateway), so a single `IN` list is safe. The loan join is what keeps a field reference scoped to an
    artifact of *this* loan; duplicate references resolve once, and an id that is not this loan's stays missing so
    the firewall still reports SOURCE_FIELD_NOT_FOUND.
    """
    ids = sorted({fid for op in ops if isinstance(fid := op.get("source_field_id"), str)})
    if not ids:
        return {}
    rows = conn.execute(
        text("""SELECT fe.field_id, fe.integrity, fe.sensitivity FROM field_evidence fe
                JOIN artifact a ON a.tenant_id = fe.tenant_id AND a.artifact_id = fe.artifact_id
                WHERE fe.tenant_id = :t AND fe.field_id IN :ids AND a.loan_id = :l""")
        .bindparams(bindparam("ids", expanding=True, type_=String)),
        {"t": tenant_id, "ids": ids, "l": loan_id},
    ).mappings()
    return {row["field_id"]: dict(row) for row in rows}


def record_block(ctx: Ctx, loan_id: str, action_type: str, reasons: list[str], intent_digest: str, version: int) -> dict[str, Any]:
    """Persist a BLOCKED receipt in its own transaction (the request itself fails)."""
    with ctx.db.tx() as conn:
        lock_loan(conn, ctx.db, ctx.tenant_id, loan_id)  # before the audit chain, as everywhere
        env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="policy.blocked",
                           actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, intent_hash=intent_digest,
                           details={"action_type": action_type, "reasons": reasons, "outcome": "BLOCKED",
                                    "adapter_calls": 0, "loan_version": version})
        events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="policy.blocked", loan_version=version,
                    actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, causation_id=env["event_id"],
                    payload={"action_type": action_type, "reasons": reasons})
    metrics.inc("policy_denials")
    return env


def create_proposal(ctx: Ctx, loan_id: str, body: dict[str, Any], idem_key: str | None) -> tuple[int, dict[str, Any]]:
    authorize_loan(ctx.principal, "proposal.create", loan_id)
    action_type = body.get("action_type")
    ops = body.get("ops") or []
    expected_version = body.get("expected_version")
    if not isinstance(action_type, str) or not isinstance(ops, list) or not isinstance(expected_version, int):
        raise Invalid("action_type, ops[] and expected_version are required")
    req_hash = domain_hash(DOMAIN_REQUEST, {"route": "proposals.create", "loan_id": loan_id, "body": body})

    blocked: tuple[list[str], str, int] | None = None
    with ctx.db.tx() as conn:
        if idem_key:
            prior = idempotency.lookup(conn, ctx, idem_key, req_hash)
            if prior:
                return prior
        loan = lock_loan(conn, ctx.db, ctx.tenant_id, loan_id)
        require_closing(loan)
        lookup = _field_lookup(conn, ctx.tenant_id, loan_id, ops)
        inherent = prohibited_reasons(action_type, ops, lookup)
        if inherent:
            attempted = domain_hash(DOMAIN_INTENT, {"attempted": True, "loan_id": loan_id, "action_type": action_type, "ops": ops,
                                                    "expected_version": expected_version})
            blocked = (inherent, attempted, loan["current_version"])
    if blocked:
        reasons, attempted, version = blocked
        env = record_block(ctx, loan_id, action_type, reasons, attempted, version)
        raise PolicyDenied("proposal denied by policy firewall", details={"reasons": reasons, "outcome": "BLOCKED", "receipt": audit.receipt(env)})

    with ctx.db.tx() as conn:
        if idem_key:
            prior = idempotency.lookup(conn, ctx, idem_key, req_hash)
            if prior:
                return prior
        loan = lock_loan(conn, ctx.db, ctx.tenant_id, loan_id)
        if unresolved_disclosure(conn, ctx.tenant_id, loan_id):
            raise Conflict("the latest closing disclosure has not been accepted", code=DISCLOSURE_HOLD)
        if loan["current_version"] != expected_version:
            raise Conflict("expected_version is stale", code="STALE_VERSION",
                           details={"expected_version": expected_version, "current_version": loan["current_version"]})
        if action_type == loan["readiness"] == "READY_FOR_EXTERNAL_REVIEW":
            raise Conflict("This case is already ready for external review.", code="ALREADY_READY")
        ver = get_version(conn, ctx.tenant_id, loan_id, expected_version)
        eval_id = body.get("evaluation_id") or loan["latest_evaluation_id"]
        if not eval_id:
            raise Conflict("no evaluation for current version", code="EVALUATION_REQUIRED")
        evaluation = get_evaluation(conn, ctx.tenant_id, eval_id)
        if evaluation["loan_version"] != expected_version or eval_id != loan["latest_evaluation_id"]:
            raise Conflict("evaluation is not the latest for the expected version", code="EVALUATION_STALE")
        pack = packs.get_pack(conn, evaluation["rule_pack_id"]) if evaluation["rule_pack_id"] else None
        result = check_proposal(
            action_type=action_type, ops=ops, snapshot=ver["snapshot"],
            evaluation={"result": {"status": evaluation["status"], "computed": evaluation["computed"]}},
            rule_pack=pack, field_lookup=lookup,
        )
        attempted = domain_hash(DOMAIN_INTENT, {"attempted": True, "loan_id": loan_id, "action_type": action_type, "ops": ops,
                                                "expected_version": expected_version})
        if not result.allowed:
            blocked = (result.reasons, attempted, expected_version)
        else:
            now = clock.now()
            # Two tabs with the same form open send two requests, each with its own idempotency key.
            waiting = all_rows(conn, "SELECT intent_json FROM proposal WHERE tenant_id = :t AND loan_id = :l AND evaluation_id = :e "
                                     "AND action_type = :a AND created_by = :c AND status = 'PENDING_REVIEW' AND expires_at >= :n",
                               t=ctx.tenant_id, l=loan_id, e=eval_id, a=action_type, c=ctx.principal.principal_id, n=clock.iso(now))
            if any(loads(row["intent_json"])["ops"] == ops for row in waiting):
                raise Conflict("You have already sent this for approval. It is waiting for a decision.", code="PROPOSAL_ALREADY_WAITING")
            proposal_id = new_id("prop")
            ttl = int(pack.get("proposal_ttl_seconds", 3600))
            intent = {
                "schema": "intent/v1",
                "proposal_id": proposal_id,
                "tenant_id": ctx.tenant_id,
                "loan_id": loan_id,
                "action_type": action_type,
                "ops": ops,
                "expected_version": expected_version,
                "snapshot_hash": ver["snapshot_hash"],
                "resulting_snapshot_hash": snapshot_hash(result.new_snapshot) if result.new_snapshot else None,
                "evaluation_id": eval_id,
                "evaluation_result_hash": evaluation["result_hash"],
                "rule_pack_id": pack["rule_pack_id"],
                "rule_pack_digest": pack["body_hash"],
                "required_role": "approver",
                "destination": "local_loan_state",
                "risk": result.risk,
                "expires_at": clock.iso(now + timedelta(seconds=ttl)),
                "proposed_by": ctx.principal.ref(),
                "reason": str(body.get("reason", ""))[:500],
            }
            intent_hash = domain_hash(DOMAIN_INTENT, intent)
            insert(conn, "proposal", {
                "tenant_id": ctx.tenant_id, "proposal_id": proposal_id, "loan_id": loan_id, "action_type": action_type,
                "expected_version": expected_version, "evaluation_id": eval_id, "rule_pack_id": pack["rule_pack_id"],
                "intent_json": dumps(intent), "intent_hash": intent_hash, "preview_json": dumps(result.preview),
                "status": "PENDING_REVIEW", "status_reason": None, "expires_at": intent["expires_at"],
                "created_by": ctx.principal.principal_id, "created_at": clock.iso(now), "updated_at": clock.iso(now),
            })
            env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="proposal.created",
                               actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, policy_pack_id=pack["rule_pack_id"],
                               input_hashes=[ver["snapshot_hash"], evaluation["result_hash"]], intent_hash=intent_hash,
                               details={"proposal_id": proposal_id, "action_type": action_type, "transitions": ["DRAFT", "PENDING_REVIEW"]})
            events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="proposal.created", loan_version=expected_version,
                        actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, causation_id=env["event_id"],
                        payload={"proposal_id": proposal_id})
            response = proposal_view(conn, ctx.tenant_id, proposal_id)
            if idem_key:
                idempotency.store(conn, ctx, idem_key, "proposals.create", req_hash, 201, response)
            return 201, response

    reasons, attempted, version = blocked
    env = record_block(ctx, loan_id, action_type, reasons, attempted, version)
    raise PolicyDenied("proposal denied by policy firewall", details={"reasons": reasons, "outcome": "BLOCKED", "receipt": audit.receipt(env)})


DECISION_COLUMNS = "decision_id, disposition, actor_principal_id, resulting_version, audit_event_id, created_at"


def format_proposal(row: dict[str, Any], decision: dict[str, Any] | None) -> dict[str, Any]:
    """One projection for a proposal, shared by the single-proposal read and every list read model."""
    intent = loads(row["intent_json"])
    status = row["status"]
    effective = "EXPIRED" if status == "PENDING_REVIEW" and clock.iso() > row["expires_at"] else status
    dec = decision
    return {
        "proposal_id": row["proposal_id"],
        "loan_id": row["loan_id"],
        "action_type": row["action_type"],
        "status": effective,
        "status_reason": row["status_reason"],
        "expected_version": row["expected_version"],
        "expected_state_digest": digest_of(intent["snapshot_hash"]),
        "evaluation_id": row["evaluation_id"],
        "rule_pack_id": row["rule_pack_id"],
        "intent": intent,
        "intent_hash": row["intent_hash"],
        "expires_at": row["expires_at"],
        "preview": loads(row["preview_json"]),
        "created_by": row["created_by"],
        "decision": dec,
        "release_allowed": False,
    }


def proposal_view(conn: Connection, tenant_id: str, proposal_id: str) -> dict[str, Any]:
    row = one(conn, "SELECT * FROM proposal WHERE tenant_id = :t AND proposal_id = :p", t=tenant_id, p=proposal_id)
    if row is None:
        raise NotFound("proposal not found")
    decision = one(conn, f"SELECT {DECISION_COLUMNS} FROM decision WHERE tenant_id = :t AND proposal_id = :p",
                   t=tenant_id, p=proposal_id)
    return format_proposal(row, decision)


def proposal_views(conn: Connection, tenant_id: str, proposal_ids: list[str]) -> dict[str, dict[str, Any]]:
    """Batched form of proposal_view: two statements for a whole page instead of two per row."""
    if not proposal_ids:
        return {}
    decisions = {row["proposal_id"]: row for row in page_rows(
        conn, f"SELECT proposal_id, {DECISION_COLUMNS} FROM decision WHERE tenant_id = :t AND proposal_id IN :ids",
        tenant_id, proposal_ids)}
    for row in decisions.values():
        row.pop("proposal_id", None)
    return {row["proposal_id"]: format_proposal(row, decisions.get(row["proposal_id"]))
            for row in page_rows(conn, "SELECT * FROM proposal WHERE tenant_id = :t AND proposal_id IN :ids", tenant_id, proposal_ids)}


def get_proposal(ctx: Ctx, proposal_id: str) -> dict[str, Any]:
    with ctx.db.read() as conn:
        row = one(conn, "SELECT loan_id FROM proposal WHERE tenant_id = :t AND proposal_id = :p", t=ctx.tenant_id, p=proposal_id)
        if row is None:
            raise NotFound("proposal not found")
        authorize_loan(ctx.principal, "proposal.read", row["loan_id"])
        return proposal_view(conn, ctx.tenant_id, proposal_id)


def _transition(conn: Connection, ctx: Ctx, prop: dict[str, Any], status: str, reason: str, event_type: str) -> None:
    changed = execute(conn, "UPDATE proposal SET status = :s, status_reason = :r, updated_at = :n WHERE tenant_id = :t AND proposal_id = :p AND status = 'PENDING_REVIEW'",
                      s=status, r=reason, n=clock.iso(), t=ctx.tenant_id, p=prop["proposal_id"])
    if changed != 1:
        # Already decided or swept by another path: skip the duplicate transition event.
        return
    env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=prop["loan_id"], event_type=event_type, actor_ref=ctx.principal.ref(),
                       correlation_id=ctx.correlation_id, intent_hash=prop["intent_hash"],
                       details={"proposal_id": prop["proposal_id"], "status": status, "reason": reason})
    loan = one(conn, "SELECT current_version FROM loan WHERE tenant_id = :t AND loan_id = :l", t=ctx.tenant_id, l=prop["loan_id"])
    events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=prop["loan_id"], event_type=event_type, loan_version=loan["current_version"],
                actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, causation_id=env["event_id"],
                payload={"proposal_id": prop["proposal_id"], "status": status})


def decide(ctx: Ctx, proposal_id: str, body: dict[str, Any], idem_key: str | None) -> tuple[int, dict[str, Any]]:
    if not idem_key:
        raise Invalid("Idempotency-Key header is required", code="IDEMPOTENCY_KEY_REQUIRED")
    disposition = body.get("decision")
    expected_version = body.get("expected_version")
    intent_hash = body.get("intent_hash")
    reason_code = body.get("reason_code", "OTHER")
    if disposition not in ("APPROVE", "REJECT") or not isinstance(expected_version, int) or not isinstance(intent_hash, str):
        raise Invalid("decision (APPROVE|REJECT), expected_version and intent_hash are required")
    if reason_code not in DECISION_REASON_CODES:
        raise Invalid(f"reason_code must be one of {sorted(DECISION_REASON_CODES)}")
    req_hash = domain_hash(DOMAIN_REQUEST, {"route": "proposals.decide", "proposal_id": proposal_id, "body": body})
    deferred: DomainError | None = None
    started = clock.now()

    try:
        with ctx.db.tx() as conn:
            head = one(conn, "SELECT loan_id FROM proposal WHERE tenant_id = :t AND proposal_id = :p", t=ctx.tenant_id, p=proposal_id)
            if head is None or not ctx.principal.can_see_loan(head["loan_id"]):
                raise NotFound("proposal not found")
            authorize(ctx.principal, "proposal.decide")
            prior = idempotency.lookup(conn, ctx, idem_key, req_hash)
            if prior:
                return prior
            # Lock order: loan, then proposal (same order everywhere → no deadlock).
            loan = lock_loan(conn, ctx.db, ctx.tenant_id, head["loan_id"])
            prop = one(conn, "SELECT * FROM proposal WHERE tenant_id = :t AND proposal_id = :p" + ctx.db.for_update(), t=ctx.tenant_id, p=proposal_id)

            if prop["status"] != "PENDING_REVIEW":
                raise Conflict(f"This proposal is no longer waiting for a decision. It is {prop['status'].lower()}.", code="PROPOSAL_NOT_PENDING", details={"status": prop["status"]})
            if prop["created_by"] == ctx.principal.principal_id:
                raise Forbidden("proposer cannot decide their own proposal", code="SEGREGATION_OF_DUTIES")
            intent = loads(prop["intent_json"])
            if domain_hash(DOMAIN_INTENT, intent) != prop["intent_hash"]:
                raise Conflict("stored intent failed integrity check", code="INTENT_INTEGRITY_FAILURE")
            if intent_hash != prop["intent_hash"]:
                raise Conflict("intent_hash does not match the server-issued intent", code="INTENT_MISMATCH")
            if expected_version != prop["expected_version"]:
                raise Conflict("expected_version does not match the proposal", code="INTENT_MISMATCH")

            if clock.iso() > prop["expires_at"]:
                _transition(conn, ctx, prop, "EXPIRED", "approval window elapsed", "proposal.expired")
                deferred = Conflict("proposal expired", code="PROPOSAL_EXPIRED")
            elif loan["current_version"] != prop["expected_version"]:
                _transition(conn, ctx, prop, "STALE", f"loan is at version {loan['current_version']}", "proposal.stale")
                deferred = Conflict("proposal is stale; re-evaluate", code="PROPOSAL_STALE",
                                    details={"expected_version": prop["expected_version"], "current_version": loan["current_version"]})
            elif unresolved_disclosure(conn, ctx.tenant_id, head["loan_id"]) or loan["latest_evaluation_id"] != prop["evaluation_id"]:
                _transition(conn, ctx, prop, "STALE", "evidence or evaluation changed", "proposal.stale")
                deferred = Conflict("proposal is stale; re-evaluate", code="PROPOSAL_STALE")
            else:
                # Optional state lock: the reviewer's view of committed state must be exactly what the proposal
                # is bound to and what is committed now. A mismatch means they reviewed something else.
                expected_digest = body.get("expected_state_digest")
                if expected_digest is not None:
                    bound = digest_of(intent["snapshot_hash"])
                    current = state_digest(conn, ctx.tenant_id, head["loan_id"], loan["current_version"])
                    if expected_digest != bound or expected_digest != current:
                        raise Conflict("loan state differs from the state you reviewed; reload and review again", code="STALE_STATE",
                                       details={"expected_state_digest": expected_digest, "proposal_state_digest": bound,
                                                "current_state_digest": current})
                pack = packs.get_pack(conn, prop["rule_pack_id"])
                if pack is None or pack["body_hash"] != intent["rule_pack_digest"]:
                    raise Unavailable("policy pack unavailable; consequential actions fail closed", code="POLICY_PACK_UNAVAILABLE")
                response = _apply_decision(conn, ctx, loan, prop, intent, pack, disposition, reason_code)
                idempotency.store(conn, ctx, idem_key, "proposals.decide", req_hash, 200, response)
                metrics.observe("commit_latency_ms", (clock.now() - started).total_seconds() * 1000)
                return 200, response
    except IntegrityError as exc:
        # UNIQUE(proposal_id) on decision: a concurrent decision won.
        raise Conflict("proposal already decided", code="PROPOSAL_NOT_PENDING") from exc
    assert deferred is not None
    raise deferred


def _set_status(conn: Connection, ctx: Ctx, prop: dict[str, Any], status: str, reason: str) -> None:
    n = execute(conn, "UPDATE proposal SET status = :s, status_reason = :r, updated_at = :n WHERE tenant_id = :t AND proposal_id = :p AND status = 'PENDING_REVIEW'",
                s=status, r=reason, n=clock.iso(), t=ctx.tenant_id, p=prop["proposal_id"])
    if n != 1:
        raise Conflict("proposal already decided", code="PROPOSAL_NOT_PENDING")


def _apply_decision(conn: Connection, ctx: Ctx, loan: dict[str, Any], prop: dict[str, Any], intent: dict[str, Any],
                    pack: dict[str, Any], disposition: str, reason_code: str) -> dict[str, Any]:
    loan_id = prop["loan_id"]
    now = clock.iso()
    decision_id = new_id("dec")
    auth_context = {"principal_id": ctx.principal.principal_id, "role": ctx.principal.role, "tenant_id": ctx.tenant_id,
                    "auth_method": "demo-local-identity", "mfa": "not-applicable-demo", "correlation_id": ctx.correlation_id}
    auth_ref = domain_hash(DOMAIN_REQUEST, auth_context)
    resulting_version = loan["current_version"]
    commit = None

    if disposition == "APPROVE":
        ver = get_version(conn, ctx.tenant_id, loan_id, prop["expected_version"])
        evaluation = get_evaluation(conn, ctx.tenant_id, prop["evaluation_id"])
        # Re-check policy at decision time against the pinned snapshot.
        check = check_proposal(action_type=prop["action_type"], ops=intent["ops"], snapshot=ver["snapshot"],
                               evaluation={"result": {"status": evaluation["status"], "computed": evaluation["computed"]}},
                               rule_pack=pack, field_lookup=_field_lookup(conn, ctx.tenant_id, loan_id, intent["ops"]))
        if not check.allowed:
            raise PolicyDenied("policy no longer permits this intent", details={"reasons": check.reasons})
        # Mark APPROVED before writing the new version so the version bump does not stale this proposal.
        _set_status(conn, ctx, prop, "APPROVED", reason_code)
        commit_id = new_id("cmt")
        insert(conn, "commit_record", {"tenant_id": ctx.tenant_id, "commit_id": commit_id, "proposal_id": prop["proposal_id"], "loan_id": loan_id,
                                       "from_version": loan["current_version"], "to_version": None, "state": "INTENT_RECORDED",
                                       "created_at": now, "updated_at": now})
        if prop["action_type"] == "CORRECTION":
            if snapshot_hash(check.new_snapshot) != intent["resulting_snapshot_hash"]:
                raise Conflict("resulting state differs from the approved intent", code="INTENT_MISMATCH")
            # We already hold the loan lock.
            resulting_version = new_version(conn, ctx, loan_id, check.new_snapshot, cause=f"commit:{prop['proposal_id']}")
        elif prop["action_type"] == "READY_FOR_EXTERNAL_REVIEW":
            execute(conn, "UPDATE loan SET readiness = 'READY_FOR_EXTERNAL_REVIEW', readiness_reason = NULL, updated_at = :n WHERE tenant_id = :t AND loan_id = :l",
                    n=now, t=ctx.tenant_id, l=loan_id)
            stale_pending_proposals(conn, ctx, loan_id, resulting_version, "the case was approved for external review",
                                    action_type="READY_FOR_EXTERNAL_REVIEW")  # a waiting correction is still worth deciding
        execute(conn, "UPDATE commit_record SET state = 'APPLIED', to_version = :v, updated_at = :n WHERE tenant_id = :t AND commit_id = :c",
                v=resulting_version, n=now, t=ctx.tenant_id, c=commit_id)
        commit = {"commit_id": commit_id, "state": "APPLIED", "from_version": loan["current_version"], "to_version": resulting_version,
                  "destination": "local_loan_state", "external_delivery": None}
        new_status = "APPROVED"
    else:
        new_status = "REJECTED"
        _set_status(conn, ctx, prop, "REJECTED", reason_code)

    env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="decision.recorded",
                       actor_ref=ctx.principal.ref(), auth_context_ref=auth_ref, correlation_id=ctx.correlation_id,
                       policy_pack_id=pack["rule_pack_id"], input_hashes=[intent["snapshot_hash"], intent["evaluation_result_hash"]],
                       intent_hash=prop["intent_hash"], result_hash=intent["resulting_snapshot_hash"] if disposition == "APPROVE" else None,
                       details={"proposal_id": prop["proposal_id"], "decision_id": decision_id, "disposition": disposition,
                                "reason_code": reason_code, "resulting_version": resulting_version, "commit": commit})
    insert(conn, "decision", {"tenant_id": ctx.tenant_id, "decision_id": decision_id, "proposal_id": prop["proposal_id"],
                              "actor_principal_id": ctx.principal.principal_id, "disposition": disposition, "reason_code": reason_code,
                              "auth_context_json": dumps(auth_context), "intent_hash": prop["intent_hash"],
                              "resulting_version": resulting_version, "audit_event_id": env["event_id"], "created_at": now})
    events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="decision.recorded", loan_version=resulting_version,
                actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, causation_id=env["event_id"],
                payload={"proposal_id": prop["proposal_id"], "disposition": disposition})
    if commit:
        events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="commit.applied", loan_version=resulting_version,
                    actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, causation_id=env["event_id"],
                    payload={"commit_id": commit["commit_id"], "proposal_id": prop["proposal_id"]})
    return {
        "decision_id": decision_id,
        "proposal_id": prop["proposal_id"],
        "disposition": disposition,
        "proposal_status": new_status,
        "loan_id": loan_id,
        "loan_version": resulting_version,
        "commit": commit,
        "audit_receipt": audit.receipt(env),
        "release_allowed": False,
        "note": "Local synthetic state only. No lender release, disclosure delivery or payment occurred.",
    }
