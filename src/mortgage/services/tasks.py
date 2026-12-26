"""Counterparty tasks: scoped, expiring, single-recipient evidence requests.

Peers can only see/submit their own tasks. Submissions become *evidence* in a new
loan version; they never change lender-committed fees directly (that needs a
proposal + human approval).
"""

from __future__ import annotations

import copy
import re
from datetime import date, timedelta
from typing import Any

from ..arbiter.types import MAX_MINOR
from ..canonical import DOMAIN_REQUEST, domain_hash
from ..db import all_rows, clock, dumps, execute, insert, loads, new_id, one
from ..errors import Conflict, Invalid, NotFound
from sqlalchemy.exc import IntegrityError
from ..policy.firewall import TASK_KIND_ROLE, authorize, authorize_loan
from . import audit, events, idempotency, quotas
from .loans import Ctx, get_version, lock_loan, new_version, page_rows, require_closing

PERMITTED_FIELDS: dict[str, dict[str, type | tuple[type, ...]]] = {
    "INSURANCE_BINDER": {
        "binder_status": str, "coverage_amount_minor": int, "annual_premium_minor": int,
        "effective_date": str, "open_exception": (str, type(None)),
    },
    "TITLE_FEE_REVISION": {"fee_key": str, "amount_minor": int, "reason": str},
}
# A counterparty reads a request described by what it may actually submit (`permitted_fields`, the column
# the submission validator enforces), never by the task kind and never by the lender's own note.
FIELD_LABELS: dict[str, str] = {
    "binder_status": "binder status", "coverage_amount_minor": "coverage amount",
    "annual_premium_minor": "annual premium", "effective_date": "effective date",
    "open_exception": "any open exception", "fee_key": "the fee key",
    "amount_minor": "the revised amount", "reason": "the reason for the revision",
}


def peer_instructions(permitted_fields: list[str]) -> str:
    """The only instructions a counterparty ever reads: a description of its own permitted scope.

    Chosen from `permitted_fields` alone. The task's `kind` is not consulted even as a fallback noun: a
    re-labelled or hand-edited row must not make the request describe another kind's fields.
    """
    if not isinstance(permitted_fields, list):
        return "Confirm the details requested for this case."
    labels = [label for field, label in FIELD_LABELS.items() if field in permitted_fields]
    if not labels:
        return "Confirm the details requested for this case."
    return "Confirm " + (", ".join(labels[:-1]) + f" and {labels[-1]}." if len(labels) > 1 else f"{labels[0]}.")

REQUIRED_FIELDS = {"INSURANCE_BINDER": {"binder_status"}, "TITLE_FEE_REVISION": {"fee_key", "amount_minor"}}
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
MAX_TTL = 14 * 24 * 3600


def create_task(ctx: Ctx, loan_id: str, body: dict[str, Any], idem_key: str | None = None) -> dict[str, Any]:
    authorize_loan(ctx.principal, "task.create", loan_id)
    request_hash = domain_hash(DOMAIN_REQUEST, {"route": "tasks.create", "loan_id": loan_id, "body": body}) if idem_key else None
    with ctx.db.tx() as conn:
        if idem_key:
            prior = idempotency.lookup(conn, ctx, idem_key, request_hash)
            if prior:
                return prior[1]
        result = create_request(conn, ctx, loan_id, body)
        if idem_key:
            try:
                idempotency.store(conn, ctx, idem_key, "tasks.create", request_hash, 201, result)
            except IntegrityError:
                # Lost a unique-constraint race: another request with the same key+payload committed first.
                replayed = idempotency.replay(ctx, idem_key, request_hash)
                if replayed:
                    return replayed[1]
                raise Conflict("Idempotency-Key reused with a different payload", code="IDEMPOTENCY_KEY_REUSED")
        return result


def create_request(conn, ctx: Ctx, loan_id: str, body: dict[str, Any], *, invited_fee_key: str | None = None) -> dict:
    authorize_loan(ctx.principal, "task.create", loan_id)
    kind = body.get("kind")
    assignee = body.get("assignee_principal_id")
    ttl = body.get("expires_in_seconds", 72 * 3600)
    if kind not in PERMITTED_FIELDS or not isinstance(assignee, str):
        raise Invalid(f"kind must be one of {sorted(PERMITTED_FIELDS)} and assignee_principal_id is required")
    if not isinstance(ttl, int) or not 60 <= ttl <= MAX_TTL:
        raise Invalid("expires_in_seconds must be 60..1209600")
    quotas.lock_tenant(conn, ctx.tenant_id)
    loan = lock_loan(conn, ctx.db, ctx.tenant_id, loan_id)
    require_closing(loan)
    member = one(conn, "SELECT role, task_scope_id FROM membership WHERE tenant_id = :t AND principal_id = :p AND active = 1", t=ctx.tenant_id, p=assignee)
    if member is None or member["role"] != TASK_KIND_ROLE[kind] or member["task_scope_id"] is not None:
        raise Invalid(f"assignee must be an active {TASK_KIND_ROLE[kind]} in this tenant", code="INVALID_ASSIGNEE")
    if invited_fee_key is not None:
        snapshot = get_version(conn, ctx.tenant_id, loan_id, loan["current_version"])["snapshot"]
        fees = ((snapshot.get("disclosures") or {}).get("cd") or {}).get("fees", [])
        if invited_fee_key not in {fee["fee_key"] for fee in fees}:
            raise Invalid("the selected fee is unavailable on this disclosure", code="INVALID_TASK_FEE")
    finding_id = body.get("finding_id")
    if finding_id is not None:
        f = one(conn, "SELECT state FROM finding WHERE tenant_id = :t AND finding_id = :f AND loan_id = :l", t=ctx.tenant_id, f=finding_id, l=loan_id)
        if f is None:
            raise NotFound("finding not found")
        if f["state"] == "OPEN":
            execute(conn, "UPDATE finding SET state = 'EVIDENCE_REQUESTED', updated_at = :n WHERE tenant_id = :t AND finding_id = :f",
                    n=clock.iso(), t=ctx.tenant_id, f=finding_id)
    quotas.check(conn, ctx.settings, ctx.tenant_id, "task")
    task_id = new_id("task")
    now = clock.now()
    origin = body.get("origin")
    if origin is not None:
        from . import claim_reviews  # local import keeps the task service free of a module cycle
        origin = claim_reviews.validate_origin(conn, ctx.tenant_id, loan_id, origin)
    else:
        origin = {}
    insert(conn, "task", {
        "tenant_id": ctx.tenant_id, "task_id": task_id, "loan_id": loan_id, "kind": kind, "assignee_principal_id": assignee,
        "permitted_fields_json": dumps(sorted(PERMITTED_FIELDS[kind])), "finding_id": finding_id,
        "expected_version": loan["current_version"],
        "instructions": str(body.get("instructions", ""))[:1000], "state": "CREATED",
        "origin_run_id": origin.get("run_id"), "origin_report_hash": origin.get("report_hash"),
        "origin_claim_group": origin.get("claim_group"), "origin_claim_type": origin.get("claim_type"),
        "origin_claim_index": origin.get("claim_index"),
        "origin_field_ids_json": dumps(origin.get("field_ids") or []),
        "expires_at": clock.iso(now + timedelta(seconds=ttl)), "created_by": ctx.principal.principal_id,
        "invited_fee_key": invited_fee_key,
        "created_at": clock.iso(now), "updated_at": clock.iso(now),
    })
    for ev in ("task.created", "task.invited"):
        env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type=ev, actor_ref=ctx.principal.ref(),
                           correlation_id=ctx.correlation_id, details={"task_id": task_id, "kind": kind, "assignee": assignee,
                                                                       "invitation": "SIMULATED (no message sent)" if ev == "task.invited" else None})
        events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type=ev, loan_version=loan["current_version"],
                    actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, causation_id=env["event_id"], payload={"task_id": task_id})
    execute(conn, "UPDATE task SET state = 'INVITED' WHERE tenant_id = :t AND task_id = :k", t=ctx.tenant_id, k=task_id)
    return _view(conn, ctx.tenant_id, task_id, peer=False)


def format_task(t: dict[str, Any], *, loan_ref: str | None, peer: bool, restricted: bool) -> dict[str, Any]:
    """One projection for a counterparty task, shared by the single-task read and every list read model."""
    state = "EXPIRED" if t["state"] in ("CREATED", "INVITED") and clock.iso() > t["expires_at"] else t["state"]
    # A hand-edited or legacy row can hold JSON that does not decode; degrade that one row rather than 500 the read.
    # A decoded non-list value is dropped too: the peer screen calls list methods on it.
    try:
        permitted_fields = loads(t["permitted_fields_json"])
    except (ValueError, RecursionError):
        permitted_fields = []
    if not isinstance(permitted_fields, list):
        permitted_fields = []
    view = {
        "task_id": t["task_id"], "kind": t["kind"], "state": state, "permitted_fields": permitted_fields,
        # "access_revoked" separates a lender's administrative termination from an ordinary lapse.
        "access_revoked": t.get("access_revoked_at") is not None, "access_revoked_at": t.get("access_revoked_at"),
        "instructions": t["instructions"], "expires_at": t["expires_at"],
        "simulated_counterparty": True,
    }
    # The counterparty's copy of the request describes its own permitted scope. It never echoes the lender's
    # note, whatever provenance the row has, and the sentence follows `permitted_fields` rather than `kind`.
    if peer:
        view["instructions"] = peer_instructions(view["permitted_fields"])
    if loan_ref is not None:
        view["loan_ref"] = loan_ref
    if (restricted or not peer) and t["invited_fee_key"] is not None:
        view["requested_fee_key"] = t["invited_fee_key"]
    if not peer:
        view.update({"loan_id": t["loan_id"], "assignee_principal_id": t["assignee_principal_id"], "finding_id": t["finding_id"]})
        if t.get("origin_run_id"):
            view["origin"] = {"run_id": t["origin_run_id"], "report_hash": t["origin_report_hash"],
                              "claim_group": t["origin_claim_group"], "claim_type": t["origin_claim_type"],
                              "claim_index": t["origin_claim_index"],
                              "field_ids": loads(t.get("origin_field_ids_json") or "[]")}
    return view


def submission_views(conn, tenant_id: str, task_ids: list[str], *, peer: bool) -> dict[str, list[dict[str, Any]]]:
    """One submission projection for every task read, so a counterparty discovers its receipts from the task it
    can already see: a fresh browser holds no submission ids or receipt URLs, and a receipt is useless if it can
    only be reached by one. `peer` withholds the evidence fields the lender recorded."""
    if not task_ids:
        return {}
    views: dict[str, list[dict[str, Any]]] = {}
    rows = page_rows(conn, "SELECT * FROM task_submission WHERE tenant_id = :t AND task_id IN :ids ORDER BY created_at, submission_id",
                     tenant_id, task_ids)
    for s in rows:
        views.setdefault(s["task_id"], []).append({
            "submission_id": s["submission_id"], "state": s["state"], "reasons": loads(s["reasons_json"]),
            "submitted_by": s["submitted_by"], "created_at": s["created_at"],
            "receipt_url": f"/v1/tasks/{s['task_id']}/submissions/{s['submission_id']}",
            # The internal loan revision stays with the lender, as it does on the receipt and the submit response.
            **({} if peer else {"fields": loads(s["fields_json"]), "applied_version": s["applied_version"]}),
        })
    return views


def _view(conn, tenant_id: str, task_id: str, *, peer: bool, restricted: bool = False) -> dict[str, Any]:
    t = one(conn, "SELECT * FROM task WHERE tenant_id = :t AND task_id = :k", t=tenant_id, k=task_id)
    loan_ref = None
    if not restricted:
        loan = one(conn, "SELECT external_ref FROM loan WHERE tenant_id = :t AND loan_id = :l", t=tenant_id, l=t["loan_id"])
        loan_ref = loan["external_ref"] if loan else None
    view = format_task(t, loan_ref=loan_ref, peer=peer, restricted=restricted)
    view["submissions"] = submission_views(conn, tenant_id, [task_id], peer=peer).get(task_id, [])
    if not peer:
        # The lender list carries the assignee's display name, so the detail read must too; a peer never sees it.
        member = one(conn, """SELECT p.display_name AS assignee_name FROM membership m
                LEFT JOIN principal p ON p.principal_id = m.principal_id
                WHERE m.tenant_id = :t AND m.principal_id = :p""",
                     t=tenant_id, p=t["assignee_principal_id"])
        view["assignee_name"] = member["assignee_name"] if member else None
    return view


PEER_ROLES = ("title_peer", "insurance_peer")


def peer_may_access(conn, principal, assignee_principal_id: str, *, task_id: str | None = None) -> bool:
    """A counterparty task belongs to the assignee's organization: its people and its agents, same peer role only.

    Two independent gates, both here so every peer read and write passes through them. A task whose access a
    lender revoked is closed to the counterparty whatever credential is presented, and every other task the same
    organization holds stays open. A credential bound to one task (`task_scope_id`) additionally has to belong to
    an active task-scoped membership; an organization-level counterparty membership is never deactivated by a
    revocation, because it may hold other requests.
    """
    if principal.role not in PEER_ROLES:
        return False
    if task_id is not None:
        task = one(conn, "SELECT access_revoked_at FROM task WHERE tenant_id = :t AND task_id = :k",
                   t=principal.tenant_id, k=task_id)
        if task is None or task["access_revoked_at"] is not None:
            return False
    if principal.task_scope_id is not None:
        member = one(conn, "SELECT active, task_scope_id FROM membership WHERE tenant_id = :t AND principal_id = :p",
                     t=principal.tenant_id, p=principal.principal_id)
        if member is None or not member["active"] or member["task_scope_id"] != principal.task_scope_id:
            return False
        return task_id == principal.task_scope_id and assignee_principal_id == principal.principal_id
    if assignee_principal_id == principal.principal_id:
        return True
    m = one(conn, "SELECT role, organization_id FROM membership WHERE tenant_id = :t AND principal_id = :p AND active = 1",
            t=principal.tenant_id, p=assignee_principal_id)
    return m is not None and m["role"] == principal.role and m["organization_id"] == principal.organization_id


def submission_receipt(conn, ctx: Ctx, task_id: str, submission_id: str) -> dict[str, Any]:
    """The server's record of one submission: what was accepted, when, and in what state.

    Retrievable by the counterparty that submitted it from any fresh session, and by lender staff who can
    read the loan. A different counterparty, or a submission under another task id, is indistinguishable
    from one that does not exist. An expired task does not make its receipts unreadable.
    """
    t = one(conn, "SELECT loan_id, kind, state, expires_at FROM task WHERE tenant_id = :t AND task_id = :k",
            t=ctx.tenant_id, k=task_id)
    submission = one(conn, "SELECT * FROM task_submission WHERE tenant_id = :t AND task_id = :k AND submission_id = :s",
                     t=ctx.tenant_id, k=task_id, s=submission_id)
    if t is None or submission is None:
        raise NotFound("submission not found")
    peer = ctx.principal.role in PEER_ROLES
    if peer:
        # A task-bound credential is authorized for exactly one request: its scope must name this task. Role
        # membership alone is not task authorization, so both checks are made before anything is returned.
        if ctx.principal.task_scope_id is not None and ctx.principal.task_scope_id != task_id:
            raise NotFound("submission not found")
        if submission["submitted_by"] != ctx.principal.principal_id:
            raise NotFound("submission not found")
        if not peer_may_access(conn, ctx.principal, submission["submitted_by"], task_id=task_id):
            raise NotFound("submission not found")
        authorize(ctx.principal, "task.read_assigned")
    else:
        authorize_loan(ctx.principal, "task.read_any", t["loan_id"])
    receipt = {
        "submission_id": submission["submission_id"], "task_id": task_id, "kind": t["kind"],
        "state": submission["state"], "reasons": loads(submission["reasons_json"]),
        "submitted_by": submission["submitted_by"], "received_at": submission["created_at"],
        "fields": loads(submission["fields_json"]), "applied_to_version": submission["applied_version"],
        "task_state": "EXPIRED" if t["state"] in ("CREATED", "INVITED") and clock.iso() > t["expires_at"] else t["state"],
        "receipt_source": "SERVER_RECORD", "simulated_counterparty": True,
    }
    if peer and ctx.principal.task_scope_id is not None:
        receipt.pop("applied_to_version")
    return receipt


def _end_access(conn, ctx: Ctx, loan: dict[str, Any], t: dict[str, Any], reason: str | None) -> dict[str, Any]:
    """Close one request to its counterparty. Caller holds the loan and task locks and has authorized the act."""
    task_id, peer = t["task_id"], t["assignee_principal_id"]
    member = one(conn, "SELECT active, task_scope_id FROM membership WHERE tenant_id = :t AND principal_id = :p"
                 + ctx.db.for_update(), t=ctx.tenant_id, p=peer)
    submissions = one(conn, "SELECT COUNT(*) AS n FROM task_submission WHERE tenant_id = :t AND task_id = :k",
                      t=ctx.tenant_id, k=task_id)["n"]
    now = clock.iso()
    already = t["access_revoked_at"] is not None
    dedicated = member is not None and member["task_scope_id"] == task_id
    sessions_revoked = invitations_revoked = 0
    envelope = None
    if not already:
        execute(conn, "UPDATE task SET state = 'EXPIRED', access_revoked_at = :n, updated_at = :n "
                      "WHERE tenant_id = :t AND task_id = :k", n=now, t=ctx.tenant_id, k=task_id)
        if dedicated:
            execute(conn, "UPDATE membership SET active = 0 WHERE tenant_id = :t AND principal_id = :p",
                    t=ctx.tenant_id, p=peer)
            sessions_revoked = execute(conn, """UPDATE credential SET revoked = 1 WHERE tenant_id = :t AND principal_id = :p
                                                AND kind = 'session' AND revoked = 0""", t=ctx.tenant_id, p=peer)
            invitations_revoked = execute(conn, """UPDATE workspace_invitation SET revoked_at = :n WHERE tenant_id = :t
                                                    AND principal_id = :p AND accepted_at IS NULL AND revoked_at IS NULL""",
                                           n=now, t=ctx.tenant_id, p=peer)
        envelope = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=t["loan_id"],
                                event_type="task.access_revoked", actor_ref=ctx.principal.ref(),
                                correlation_id=ctx.correlation_id,
                                details={"task_id": task_id, "principal_id": peer, "prior_state": t["state"],
                                         "reason": reason, "membership_deactivated": dedicated,
                                         "sessions_revoked": sessions_revoked,
                                         "invitations_revoked": invitations_revoked, "submissions_preserved": submissions})
        events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=t["loan_id"], event_type="task.access_revoked",
                    loan_version=loan["current_version"], actor_ref=ctx.principal.ref(),
                    correlation_id=ctx.correlation_id, causation_id=envelope["event_id"],
                    payload={"task_id": task_id, "principal_id": peer})
    return {
        "task_id": task_id, "principal_id": peer, "state": "EXPIRED",
        "access_revoked_at": t["access_revoked_at"] or (None if already else now),
        "revoked": True, "already_revoked": already, "membership_deactivated": dedicated,
        "sessions_revoked": sessions_revoked, "invitations_revoked": invitations_revoked,
        "submissions_preserved": submissions, "reason": reason,
        "audit_receipt": audit.receipt(envelope) if envelope else None,
    }


def _open_requests(conn, ctx: Ctx, principal_id: str) -> list[dict[str, Any]]:
    return all_rows(conn, """SELECT task_id, loan_id FROM task WHERE tenant_id = :t AND assignee_principal_id = :p
                             AND state IN ('CREATED', 'INVITED') ORDER BY loan_id, task_id""", t=ctx.tenant_id, p=principal_id)


def lock_open_request_loans(conn, ctx: Ctx, principal_id: str) -> None:
    """Holds off a new request on these loans until the deactivation commits. Call after locking the membership."""
    for loan_id in dict.fromkeys(row["loan_id"] for row in _open_requests(conn, ctx, principal_id)):
        lock_loan(conn, ctx.db, ctx.tenant_id, loan_id)


def close_open_requests(conn, ctx: Ctx, principal_id: str) -> None:
    """An administrator deactivated this counterparty: nobody can answer their open requests any more, so close
    them now instead of letting the closing team wait until they lapse. Caller has authorized the administrator
    and called `lock_open_request_loans` after it locked the membership."""
    for row in _open_requests(conn, ctx, principal_id):
        loan = lock_loan(conn, ctx.db, ctx.tenant_id, row["loan_id"])
        t = one(conn, "SELECT * FROM task WHERE tenant_id = :t AND task_id = :k" + ctx.db.for_update(), t=ctx.tenant_id, k=row["task_id"])
        if t["state"] in ("CREATED", "INVITED"):
            _end_access(conn, ctx, loan, t, "an administrator deactivated this counterparty")


def revoke_access(ctx: Ctx, task_id: str, reason: str | None = None) -> dict[str, Any]:
    """Administratively end a counterparty's access to one evidence request, keeping every record.

    The permission is `task.revoke_access`, held by the closing role that issues these requests and by no
    service principal. Only access to *this* task ends: the task becomes terminal (EXPIRED, plus
    `access_revoked_at` so "revoked" is distinct from "lapsed") and `peer_may_access` refuses it from then on.
    A membership that exists for other work, an organization-level counterparty assigned several requests,
    stays active with its sessions intact, so unrelated authorized work continues; only a membership created for
    this request alone (`task_scope_id` = this task) is deactivated, with its sessions and unaccepted invitation,
    because it exists for nothing else. Submissions, the loan and the audit trail are untouched and stay
    readable to lender staff. The counterparty's membership is locked before the loan, the order `submit`
    takes them, so a submission and a revocation cannot interleave into a half state: whichever runs second
    sees the other's committed result. Repeating the call is safe and reports `already_revoked` instead of
    writing a second audit entry.
    """
    with ctx.db.tx() as conn:
        head = one(conn, "SELECT loan_id, assignee_principal_id FROM task WHERE tenant_id = :t AND task_id = :k",
                   t=ctx.tenant_id, k=task_id)
        if head is None:
            raise NotFound("task not found")
        one(conn, "SELECT 1 AS x FROM membership WHERE tenant_id = :t AND principal_id = :p" + ctx.db.for_update(),
            t=ctx.tenant_id, p=head["assignee_principal_id"])
        loan = lock_loan(conn, ctx.db, ctx.tenant_id, head["loan_id"])
        authorize_loan(ctx.principal, "task.revoke_access", head["loan_id"])
        t = one(conn, "SELECT * FROM task WHERE tenant_id = :t AND task_id = :k" + ctx.db.for_update(),
                t=ctx.tenant_id, k=task_id)
        return _end_access(conn, ctx, loan, t, reason)


def get_task(ctx: Ctx, task_id: str) -> dict[str, Any]:
    with ctx.db.read() as conn:
        t = one(conn, "SELECT loan_id, assignee_principal_id FROM task WHERE tenant_id = :t AND task_id = :k", t=ctx.tenant_id, k=task_id)
        if t is None:
            raise NotFound("task not found")
        if ctx.principal.role in PEER_ROLES:
            if not peer_may_access(conn, ctx.principal, t["assignee_principal_id"], task_id=task_id):
                raise NotFound("task not found")
            authorize(ctx.principal, "task.read_assigned")
            return _view(conn, ctx.tenant_id, task_id, peer=True, restricted=ctx.principal.task_scope_id is not None)
        authorize_loan(ctx.principal, "task.read_any", t["loan_id"])
        return _view(conn, ctx.tenant_id, task_id, peer=False)


def _schema_check(kind: str, fields: Any) -> dict[str, Any]:
    if not isinstance(fields, dict):
        raise Invalid("fields must be an object")
    allowed = PERMITTED_FIELDS[kind]
    extra = sorted(set(fields) - set(allowed))
    if extra:
        raise Invalid("fields outside task scope", code="SCOPE_VIOLATION", details={"fields": extra})
    missing = sorted(REQUIRED_FIELDS[kind] - set(fields))
    if missing:
        raise Invalid("required fields missing", details={"fields": missing})
    for k, v in fields.items():
        typ = allowed[k]
        if isinstance(v, bool) or not isinstance(v, typ):
            raise Invalid(f"field {k} has wrong type", details={"field": k})
    return fields


def _semantic_check(kind: str, fields: dict[str, Any], snapshot: dict[str, Any]) -> list[str]:
    reasons = []
    for k, v in fields.items():
        if k.endswith("_minor") and v < 0:
            reasons.append(f"{k} must not be negative")
        if k.endswith("_minor") and v > MAX_MINOR:
            reasons.append(f"{k} is above the largest supported amount")
    if kind == "INSURANCE_BINDER":
        if fields["binder_status"] not in {"BOUND", "EXCEPTION", "PENDING", "CANCELLED"}:
            reasons.append("binder_status not recognized")
        if "effective_date" in fields:
            try:
                if not DATE_RE.fullmatch(fields["effective_date"]):
                    raise ValueError
                date.fromisoformat(fields["effective_date"])
            except ValueError:
                reasons.append("effective_date must be YYYY-MM-DD")
        if fields["binder_status"] == "BOUND" and not fields.get("coverage_amount_minor"):
            reasons.append("bound binder requires coverage_amount_minor")
        if fields["binder_status"] == "BOUND" and "effective_date" not in fields:
            reasons.append("bound binder requires effective_date")
    if kind == "TITLE_FEE_REVISION":
        cd = (snapshot.get("disclosures") or {}).get("cd") or {}
        if fields["fee_key"] not in {f["fee_key"] for f in cd.get("fees", [])}:
            reasons.append("fee_key is not a fee on the current closing disclosure")
    return reasons


def submit(ctx: Ctx, task_id: str, body: dict[str, Any], idem_key: str | None) -> tuple[int, dict[str, Any]]:
    authorize(ctx.principal, "task.submit")
    req_hash = domain_hash(DOMAIN_REQUEST, {"route": "tasks.submit", "task_id": task_id, "body": body})
    expired = False
    with ctx.db.tx() as conn:
        # Access checks run before the idempotency lookup so that a revocation committed between the
        # original submission and a replay closes the path instead of returning the cached 201.
        head = one(conn, "SELECT loan_id, assignee_principal_id FROM task WHERE tenant_id = :t AND task_id = :k",
                   t=ctx.tenant_id, k=task_id)
        if head is None or not peer_may_access(conn, ctx.principal, head["assignee_principal_id"], task_id=task_id):
            raise NotFound("task not found")
        idempotency.lock_caller(conn, ctx)  # before the loan, as everywhere
        loan = lock_loan(conn, ctx.db, ctx.tenant_id, head["loan_id"])
        t = one(conn, "SELECT * FROM task WHERE tenant_id = :t AND task_id = :k" + ctx.db.for_update(), t=ctx.tenant_id, k=task_id)
        # Re-read under the row lock: a revocation committed between the access check above and this lock must
        # not let one more submission through.
        if t["access_revoked_at"] is not None:
            raise NotFound("task not found")
        if idem_key:
            prior = idempotency.lookup(conn, ctx, idem_key, req_hash)
            if prior:
                return prior
        if t["state"] == "EXPIRED" and clock.iso() <= t["expires_at"]:
            # Closed early by a new loan version that changed what this request asked about.
            raise Conflict("task must be reissued for the current loan version", code="TASK_STALE")
        if t["state"] != "INVITED":
            raise Conflict(f"task is {t['state']}; duplicate or late submission ignored", code="TASK_NOT_OPEN", details={"state": t["state"]})
        fields = _schema_check(t["kind"], body.get("fields"))
        if t["invited_fee_key"] is not None and fields.get("fee_key") != t["invited_fee_key"]:
            raise Invalid("submit evidence for the fee named on this request", code="EVIDENCE_SCOPE")
        now = clock.iso()
        if now > t["expires_at"]:
            execute(conn, "UPDATE task SET state = 'EXPIRED', updated_at = :n WHERE tenant_id = :t AND task_id = :k", n=now, t=ctx.tenant_id, k=task_id)
            audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=t["loan_id"], event_type="task.expired", actor_ref=ctx.principal.ref(),
                         correlation_id=ctx.correlation_id, details={"task_id": task_id})
            events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=t["loan_id"], event_type="task.expired", loan_version=loan["current_version"],
                        actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, payload={"task_id": task_id})
            expired = True
        else:
            if t["expected_version"] != loan["current_version"]:
                raise Conflict("task must be reissued for the current loan version", code="TASK_STALE")
            ver = get_version(conn, ctx.tenant_id, t["loan_id"], loan["current_version"])
            reasons = _semantic_check(t["kind"], fields, ver["snapshot"])
            sub_id = new_id("sub")
            state = "REJECTED" if reasons else "VALIDATED"
            env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=t["loan_id"], event_type=f"task.{state.lower()}",
                               actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                               input_hashes=[domain_hash(DOMAIN_REQUEST, fields)],
                               details={"task_id": task_id, "submission_id": sub_id, "transitions": ["SUBMITTED", state], "reasons": reasons})
            applied_version = None
            # Answered before the new version is written, so that version does not move this request along.
            execute(conn, "UPDATE task SET state = :s, updated_at = :n WHERE tenant_id = :t AND task_id = :k", s=state, n=now, t=ctx.tenant_id, k=task_id)
            if state == "VALIDATED":
                snap = copy.deepcopy(ver["snapshot"])
                evidence = snap.setdefault("evidence", {})
                record = {"source_ref": f"submission:{sub_id}", "submission_id": sub_id, "task_id": task_id,
                          "source_identity": f"{ctx.principal.principal_id} (SIMULATED {ctx.principal.role})",
                          "integrity": "untrusted", "sensitivity": "internal", "fields": fields, "received_at": now}
                if t["kind"] == "INSURANCE_BINDER":
                    evidence["insurance"] = record
                else:
                    evidence.setdefault("fee_revisions", {})[fields["fee_key"]] = record
                applied_version = new_version(conn, ctx, t["loan_id"], snap, cause=f"evidence.received:{sub_id}", causation_id=env["event_id"])
            insert(conn, "task_submission", {"tenant_id": ctx.tenant_id, "submission_id": sub_id, "task_id": task_id,
                                             "submitted_by": ctx.principal.principal_id, "fields_json": dumps(fields), "state": state,
                                             "reasons_json": dumps(reasons), "applied_version": applied_version, "created_at": now})
            v = applied_version or loan["current_version"]
            for ev in ("task.submitted", f"task.{state.lower()}") + (("evidence.received",) if applied_version else ()):
                events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=t["loan_id"], event_type=ev, loan_version=v,
                            actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, causation_id=env["event_id"],
                            payload={"task_id": task_id, "submission_id": sub_id})
            response = {"submission_id": sub_id, "task_id": task_id, "state": state, "reasons": reasons,
                        "evidence_applied_to_version": applied_version, "committed_state_changed": False,
                        "receipt_url": f"/v1/tasks/{task_id}/submissions/{sub_id}"}
            if ctx.principal.task_scope_id is not None:
                response.pop("evidence_applied_to_version")
            if idem_key:
                try:
                    idempotency.store(conn, ctx, idem_key, "tasks.submit", req_hash, 201, response)
                except IntegrityError:
                    # Lost a unique-constraint race: another request with the same key+payload committed first.
                    replayed = idempotency.replay(ctx, idem_key, req_hash)
                    if replayed:
                        return replayed
                    raise Conflict("Idempotency-Key reused with a different payload", code="IDEMPOTENCY_KEY_REUSED")
            return 201, response
    assert expired
    raise Conflict("task expired", code="TASK_EXPIRED")
