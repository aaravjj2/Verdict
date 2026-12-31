"""Loans, immutable versions, readiness and server-derived capabilities."""

from __future__ import annotations

import base64
import re
from dataclasses import dataclass
from typing import Any

from sqlalchemy import Connection, String, bindparam, text

from ..canonical import DOMAIN_SNAPSHOT, domain_hash
from ..db import Database, Settings, all_rows, clock, dumps, execute, insert, loads, one
from ..errors import Conflict, Invalid, NotFound
from ..policy.firewall import TASK_KIND_ROLE, Principal, role_allows
from . import audit, events

SYSTEM = Principal("system-worker", "*", "system", "org-system", ("*",), "system worker")
DISCLOSURE_HOLD = "REQUIRED_DISCLOSURE_UNRESOLVED"
# Intake states that gate the loan: an upload still being processed, or one that could not be applied.
# A REJECTED upload is not a disclosure at all, so it must never substitute for the document of record.
DISCLOSURE_HOLD_STATES = ("QUARANTINED", "EVIDENCE_ONLY")
# The only intake state that may govern the loan, or supersede a younger upload.
DISCLOSURE_REFUSED = "REJECTED"
DISCLOSURE_HOLD_SQL = "(" + ", ".join(f"'{state}'" for state in DISCLOSURE_HOLD_STATES) + ")"


DEMO_DRAFT_RUN = "demo-draft"
# A case opened to compare documents: the purpose recorded at creation, and the readiness every view reports for it.
COMPARISON = "COMPARISON"
COMPARISON_ONLY = "COMPARISON_ONLY"


@dataclass
class Ctx:
    db: Database
    settings: Settings
    principal: Principal
    correlation_id: str
    # An automation lease (automation.lease.Lease). When set, run writes commit only while it is current.
    fence: Any = None
    operation_key: str | None = None

    @property
    def tenant_id(self) -> str:
        return self.principal.tenant_id


def snapshot_hash(snapshot: dict[str, Any]) -> str:
    return domain_hash(DOMAIN_SNAPSHOT, snapshot)


def lock_loan(conn: Connection, db: Database, tenant_id: str, loan_id: str) -> dict[str, Any]:
    row = one(conn, "SELECT * FROM loan WHERE tenant_id = :t AND loan_id = :l" + db.for_update(), t=tenant_id, l=loan_id)
    if row is None:
        raise NotFound("loan not found")
    return row


def require_closing(loan: dict[str, Any]) -> None:
    if loan["purpose"] == COMPARISON:
        raise Conflict("this case only compares documents; closing steps do not apply to it", code=COMPARISON_ONLY)


def get_loan_row(conn: Connection, tenant_id: str, loan_id: str) -> dict[str, Any]:
    row = one(conn, "SELECT * FROM loan WHERE tenant_id = :t AND loan_id = :l", t=tenant_id, l=loan_id)
    if row is None:
        raise NotFound("loan not found")
    return row


DISCLOSURE_ORDER = "ORDER BY a.received_at DESC, a.artifact_id DESC LIMIT 1"


def latest_disclosure(conn: Connection, tenant_id: str, loan_id: str) -> dict[str, Any] | None:
    """The newest closing-disclosure upload, whatever became of it: what the client most recently sent."""
    return one(conn, f"""SELECT a.artifact_id, p.state, p.reason
        FROM artifact a JOIN artifact_processing p ON p.tenant_id = a.tenant_id AND p.artifact_id = a.artifact_id
        WHERE a.tenant_id = :t AND a.loan_id = :l AND a.kind = 'closing_disclosure' {DISCLOSURE_ORDER}""",
               t=tenant_id, l=loan_id)


def document_of_record(conn: Connection, tenant_id: str, loan_id: str) -> dict[str, Any] | None:
    """The newest upload that was not refused: the only artifact that may govern the loan.

    A refused upload is not a disclosure, so it can neither become the document of record nor supersede a
    younger upload that may still be applied. That is what keeps a bad upload from stranding a valid case and
    a late, older ingest from replacing a newer document.
    """
    return one(conn, f"""SELECT a.artifact_id, p.state, p.reason
        FROM artifact a JOIN artifact_processing p ON p.tenant_id = a.tenant_id AND p.artifact_id = a.artifact_id
        WHERE a.tenant_id = :t AND a.loan_id = :l AND a.kind = 'closing_disclosure' AND p.state <> '{DISCLOSURE_REFUSED}'
        {DISCLOSURE_ORDER}""", t=tenant_id, l=loan_id)


def accepted_disclosure(conn: Connection, tenant_id: str, loan_id: str) -> dict[str, Any] | None:
    """The newest upload that was actually accepted: the only document that may supersede another.

    Supersession follows commitment, not arrival. Comparing against the newest *upload* (including one still
    quarantined) made an older valid document's verdict depend on whether the worker happened to ingest it
    before or after a newer upload was refused: the same bytes could be APPLIED in one run and refused as
    "superseded" in the next. Only an accepted document can end another document's life, so the same inputs
    always produce the same authoritative outcome; which document governs is still the newest accepted one.
    """
    return one(conn, f"""SELECT a.artifact_id, a.received_at, p.state, p.reason
        FROM artifact a JOIN artifact_processing p ON p.tenant_id = a.tenant_id AND p.artifact_id = a.artifact_id
        WHERE a.tenant_id = :t AND a.loan_id = :l AND a.kind = 'closing_disclosure' AND p.state = 'APPLIED'
        {DISCLOSURE_ORDER}""", t=tenant_id, l=loan_id)


def disclosure_gate(conn: Connection, tenant_id: str, loan_id: str) -> dict[str, Any]:
    """The single authority on whether disclosure intake gates a loan.

    Document-authority policy: the document of record is the newest upload that was not refused; a refused
    upload is not a disclosure at all. The loan is held while that document is unresolved (still processing, or
    recorded as evidence only) and held when every upload has been refused, because then the case has no
    disclosure to proceed on. A loan with no closing disclosure at all is not held — it is simply pre-disclosure.

    Consequences, all deliberate: a refusal after an accepted disclosure leaves the loan usable (BE-01); a
    refusal after an unresolved intake does not hide it; a refusal can never supersede a valid upload.
    """
    latest = latest_disclosure(conn, tenant_id, loan_id)
    if latest is None:
        return {"state": None, "artifact_id": None, "hold": False, "reasons": [], "of_record_state": None, "failed": False}
    record = document_of_record(conn, tenant_id, loan_id)
    hold = record is None or record["state"] in DISCLOSURE_HOLD_STATES
    reasons: list[str] = []
    for row in (latest, record):
        if row and row.get("reason") and row["reason"] not in reasons:
            reasons.append(row["reason"])
    return {"state": latest["state"], "artifact_id": latest["artifact_id"], "hold": hold, "reasons": reasons,
            "of_record_state": record["state"] if record else None,
            # Only a dead intake job leaves a reason on a quarantined upload.
            "failed": bool(record and record["state"] == "QUARANTINED" and record["reason"])}


def unresolved_disclosure(conn: Connection, tenant_id: str, loan_id: str) -> bool:
    return disclosure_gate(conn, tenant_id, loan_id)["hold"]


def get_version(conn: Connection, tenant_id: str, loan_id: str, version: int) -> dict[str, Any]:
    row = one(conn, "SELECT * FROM loan_version WHERE tenant_id = :t AND loan_id = :l AND version = :v", t=tenant_id, l=loan_id, v=version)
    if row is None:
        raise NotFound("loan version not found")
    snap = loads(row["snapshot_json"])
    if snapshot_hash(snap) != row["snapshot_hash"]:
        raise Conflict("snapshot integrity check failed", code="SNAPSHOT_INTEGRITY")
    return {**row, "snapshot": snap}


def create_loan(conn: Connection, ctx: Ctx, snapshot: dict[str, Any], run_id: str, *, purpose: str = "CLOSING") -> dict[str, Any]:
    loan = snapshot["loan"]
    now = clock.iso()
    if one(conn, "SELECT 1 AS x FROM loan WHERE tenant_id = :t AND loan_id = :l", t=ctx.tenant_id, l=loan["loan_id"]):
        raise Conflict("loan already exists", code="LOAN_EXISTS")
    insert(conn, "loan", {
        "tenant_id": ctx.tenant_id, "loan_id": loan["loan_id"], "external_ref": loan["external_ref"],
        "product_type": loan["product_type"], "currency": loan["currency"], "closing_date": loan["closing_date"],
        "current_version": 1, "readiness": "COLLECTING", "readiness_reason": "NO_EVALUATION_FOR_CURRENT_VERSION",
        "latest_evaluation_id": None, "last_event_seq": 0, "run_id": run_id, "created_at": now, "updated_at": now,
        "purpose": purpose,
    })
    h = snapshot_hash(snapshot)
    insert(conn, "loan_version", {
        "tenant_id": ctx.tenant_id, "loan_id": loan["loan_id"], "version": 1, "snapshot_json": dumps(snapshot),
        "snapshot_hash": h, "cause": "loan.created", "created_by": ctx.principal.ref(), "created_at": now,
    })
    env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan["loan_id"], event_type="loan.created",
                       actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, input_hashes=[h],
                       details={"version": 1, "run_id": run_id, "synthetic": True})
    events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan["loan_id"], event_type="loan.created", loan_version=1,
                actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, causation_id=env["event_id"],
                payload={"snapshot_hash": h})
    return {"loan_id": loan["loan_id"], "version": 1, "snapshot_hash": h}


def new_version(
    conn: Connection, ctx: Ctx, loan_id: str, snapshot: dict[str, Any], *, cause: str, causation_id: str | None = None,
    actor_ref: str | None = None,
    queue_evaluation: bool = True,
) -> int:
    """Write version N+1. Invalidates readiness and stales pending proposals."""
    loan = lock_loan(conn, ctx.db, ctx.tenant_id, loan_id)
    v = loan["current_version"] + 1
    now = clock.iso()
    h = snapshot_hash(snapshot)
    insert(conn, "loan_version", {
        "tenant_id": ctx.tenant_id, "loan_id": loan_id, "version": v, "snapshot_json": dumps(snapshot), "snapshot_hash": h,
        "cause": cause, "created_by": actor_ref or ctx.principal.ref(), "created_at": now,
    })
    n = execute(conn, """UPDATE loan SET current_version = :v, readiness = 'COLLECTING', readiness_reason = 'NO_EVALUATION_FOR_CURRENT_VERSION',
                latest_evaluation_id = NULL,
                updated_at = :now WHERE tenant_id = :t AND loan_id = :l AND current_version = :prev""",
                v=v, now=now, t=ctx.tenant_id, l=loan_id, prev=loan["current_version"])
    if n != 1:
        raise Conflict("loan version changed concurrently", code="STALE_VERSION")
    stale_pending_proposals(conn, ctx, loan_id, v, f"loan advanced to version {v} ({cause})")
    _carry_or_close_requests(conn, ctx, loan_id, v, snapshot)
    events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="readiness.changed", loan_version=v,
                actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, causation_id=causation_id,
                payload={"readiness": "COLLECTING", "cause": cause})
    if queue_evaluation:
        events.enqueue_job(conn, tenant_id=ctx.tenant_id, kind="evaluate_loan", payload={"loan_id": loan_id, "version": v},
                           dedupe_key=f"evaluate:{ctx.tenant_id}:{loan_id}:{v}", correlation_id=ctx.correlation_id)
    return v


def _asked_about(task: dict[str, Any], snapshot: dict[str, Any]) -> Any:
    """The part of the case an evidence request is about. While it is unchanged, an answer still fits the case."""
    if task["kind"] == "INSURANCE_BINDER":
        loan = snapshot.get("loan") or {}
        return [loan.get("principal_minor"), loan.get("closing_date"), snapshot.get("insurance_requirement")]
    fees = ((snapshot.get("disclosures") or {}).get("cd") or {}).get("fees", [])
    return [fee for fee in fees if task["invited_fee_key"] in (None, fee["fee_key"])]


def _carry_or_close_requests(conn: Connection, ctx: Ctx, loan_id: str, version: int, snapshot: dict[str, Any]) -> None:
    """Caller holds the loan lock. An open request moves to the new version, or closes now if its question changed,
    so nobody waits for, or fills in, a request whose answer would be refused."""
    now = clock.iso()
    for task in all_rows(conn, "SELECT * FROM task WHERE tenant_id = :t AND loan_id = :l AND state IN ('CREATED', 'INVITED')",
                         t=ctx.tenant_id, l=loan_id):
        asked = get_version(conn, ctx.tenant_id, loan_id, task["expected_version"])["snapshot"]
        if _asked_about(task, asked) == _asked_about(task, snapshot):
            execute(conn, "UPDATE task SET expected_version = :v, updated_at = :n WHERE tenant_id = :t AND task_id = :k",
                    v=version, n=now, t=ctx.tenant_id, k=task["task_id"])
            continue
        execute(conn, "UPDATE task SET state = 'EXPIRED', updated_at = :n WHERE tenant_id = :t AND task_id = :k",
                n=now, t=ctx.tenant_id, k=task["task_id"])
        env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="task.expired", actor_ref=ctx.principal.ref(),
                           correlation_id=ctx.correlation_id,
                           details={"task_id": task["task_id"], "loan_version": version, "reason": "the case changed what this request asked about"})
        events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="task.expired", loan_version=version,
                    actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, causation_id=env["event_id"],
                    payload={"task_id": task["task_id"]})


def stale_pending_proposals(conn: Connection, ctx: Ctx, loan_id: str, version: int, reason: str, action_type: str | None = None) -> None:
    """Caller holds the loan lock. Keep proposal state and causation in the same transaction."""
    stale = all_rows(conn, """SELECT proposal_id, intent_hash, action_type FROM proposal
        WHERE tenant_id = :t AND loan_id = :l AND status = 'PENDING_REVIEW'""", t=ctx.tenant_id, l=loan_id)
    for proposal in stale:
        if action_type and proposal["action_type"] != action_type:
            continue
        proposal_id = proposal["proposal_id"]
        if execute(conn, """UPDATE proposal SET status = 'STALE', status_reason = :r, updated_at = :n
            WHERE tenant_id = :t AND proposal_id = :p AND status = 'PENDING_REVIEW'""",
                   r=reason, n=clock.iso(), t=ctx.tenant_id, p=proposal_id) != 1:
            continue
        env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="proposal.stale",
                           actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, intent_hash=proposal["intent_hash"],
                           details={"proposal_id": proposal_id, "loan_version": version, "reason": reason})
        events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="proposal.stale", loan_version=version,
                    actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, causation_id=env["event_id"],
                    payload={"proposal_id": proposal_id})


# ----------------------------------------------------------------------------- views


def digest_of(snapshot_hash: str) -> str:
    return f"sha256:{snapshot_hash}"


def state_digest(conn: Connection, tenant_id: str, loan_id: str, version: int) -> str | None:
    """The committed state a client saw: the SHA-256 of the version's canonical snapshot. Approvals may lock to it."""
    row = one(conn, "SELECT snapshot_hash FROM loan_version WHERE tenant_id = :t AND loan_id = :l AND version = :v",
              t=tenant_id, l=loan_id, v=version)
    return digest_of(row["snapshot_hash"]) if row else None


def _latest_eval(conn: Connection, tenant_id: str, loan: dict[str, Any]) -> dict[str, Any] | None:
    if not loan["latest_evaluation_id"]:
        return None
    row = one(conn, "SELECT * FROM evaluation WHERE tenant_id = :t AND evaluation_id = :e", t=tenant_id, e=loan["latest_evaluation_id"])
    if row and row["loan_version"] == loan["current_version"]:
        return {**row, "result": loads(row["result_json"])}
    return None


def capabilities(p: Principal, loan: dict[str, Any], ev: dict[str, Any] | None,
                 *, disclosure_hold: bool, can_decide: bool = False) -> tuple[list[str], list[dict[str, Any]]]:
    """Server-derived allowed actions + blocking reasons. The UI only renders these."""
    blocking: list[dict[str, Any]] = []
    if disclosure_hold:
        blocking.append({"code": DISCLOSURE_HOLD, "message": "The latest closing disclosure has not been accepted"})
    elif ev is None:
        blocking.append({"code": "NO_EVALUATION_FOR_CURRENT_VERSION", "message": "Current loan version has not been evaluated"})
    else:
        if ev["result"].get("held_reason") == "POLICY_PACK_UNAVAILABLE":
            blocking.append({"code": "POLICY_PACK_UNAVAILABLE", "message": "No applicable approved rule pack"})
        for f in ev["result"]["findings"]:
            if f["blocking"]:
                blocking.append({"code": f"{f['rule_id']}_{f['status']}", "message": f["summary"], "rule_id": f["rule_id"]})
    actions: list[str] = []
    if role_allows(p, "artifact.upload"):
        actions.append("UPLOAD_ARTIFACT")
    if not disclosure_hold and role_allows(p, "evaluation.run") and ev is None:
        actions.append("RUN_EVALUATION")
    if not disclosure_hold and ev is not None and role_allows(p, "proposal.create"):
        rec = ev["result"].get("recommended_actions", [])
        if "REQUEST_EVIDENCE" in rec:
            actions.append("REQUEST_EVIDENCE")
        if "PROPOSE_CORRECTION" in rec:
            actions.append("PROPOSE_CORRECTION")
        if "PROPOSE_READY_FOR_EXTERNAL_REVIEW" in rec and loan["readiness"] == "REVIEW_READY":
            actions.append("PROPOSE_READY_FOR_EXTERNAL_REVIEW")
    if role_allows(p, "task.create"):
        actions.append("CREATE_TASK")
    if can_decide:
        actions.append("DECIDE_PROPOSAL")
    return actions, blocking


DECIDE_BLOCKER_MESSAGES = {
    "NOT_APPROVER": "Only an approver can decide this proposal.",
    "SAME_ACTOR": "You created this proposal; a different approver must decide it.",
    "PROPOSAL_EXPIRED": "The approval window has elapsed; the proposal must be created again.",
    "PROPOSAL_STALE": "The loan or its evaluation changed after this proposal; re-evaluate and propose again.",
}


def decide_blocker(p: Principal, prop: dict[str, Any], loan: dict[str, Any], *, disclosure_hold: bool, now: str) -> str | None:
    """Why `p` cannot decide a PENDING_REVIEW proposal right now, or None if the decision would be accepted.

    Mirrors the checks in proposals.decide (role, segregation of duties, expiry, freshness) so the UI never
    offers a decision the server will refuse. The decision endpoint stays the authority."""
    if not role_allows(p, "proposal.decide"):
        return "NOT_APPROVER"
    if prop["created_by"] == p.principal_id:
        return "SAME_ACTOR"
    if now > prop["expires_at"]:
        return "PROPOSAL_EXPIRED"
    if disclosure_hold or loan["current_version"] != prop["expected_version"] or loan["latest_evaluation_id"] != prop["evaluation_id"]:
        return "PROPOSAL_STALE"
    return None


def pending_proposals(conn: Connection, tenant_id: str, loan_id: str) -> list[dict[str, Any]]:
    return all_rows(conn, """SELECT proposal_id, loan_id, action_type, created_by, created_at, expires_at, expected_version, evaluation_id
                             FROM proposal WHERE tenant_id = :t AND loan_id = :l AND status = 'PENDING_REVIEW' ORDER BY created_at""",
                    t=tenant_id, l=loan_id)


def decidable_proposals(conn: Connection, p: Principal, loan: dict[str, Any], *,
                        disclosure_hold: bool) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Split this loan's pending proposals into (decidable by p, not decidable with a reason)."""
    if not role_allows(p, "proposal.read"):
        return [], []
    return split_proposals(p, loan, pending_proposals(conn, p.tenant_id, loan["loan_id"]),
                           disclosure_hold=disclosure_hold, now=clock.iso())


def split_proposals(p: Principal, loan: dict, proposals: list[dict], *, disclosure_hold: bool, now: str):
    ok, blocked = [], []
    for prop in proposals:
        code = decide_blocker(p, prop, loan, disclosure_hold=disclosure_hold, now=now)
        if code is None:
            ok.append(prop)
        else:
            blocked.append({"action": "DECIDE_PROPOSAL", "proposal_id": prop["proposal_id"], "reason": code,
                            "message": DECIDE_BLOCKER_MESSAGES[code]})
    return ok, blocked


def page_rows(conn: Connection, sql: str, tenant_id: str, ids: list[str]):
    if not ids:
        return []
    query = text(sql).bindparams(bindparam("ids", expanding=True, type_=String))
    return [dict(row) for row in conn.execute(query, {"t": tenant_id, "ids": ids}).mappings()]


LATEST_DISCLOSURE_STATE = """(SELECT pr.state FROM artifact a
    JOIN artifact_processing pr ON pr.tenant_id = a.tenant_id AND pr.artifact_id = a.artifact_id
    WHERE a.tenant_id = l.tenant_id AND a.loan_id = l.loan_id AND a.kind = 'closing_disclosure'
    ORDER BY a.received_at DESC, a.artifact_id DESC LIMIT 1)"""
DISCLOSURE_OF_RECORD_STATE = f"""(SELECT pr.state FROM artifact a
    JOIN artifact_processing pr ON pr.tenant_id = a.tenant_id AND pr.artifact_id = a.artifact_id
    WHERE a.tenant_id = l.tenant_id AND a.loan_id = l.loan_id AND a.kind = 'closing_disclosure'
      AND pr.state <> '{DISCLOSURE_REFUSED}'
    ORDER BY a.received_at DESC, a.artifact_id DESC LIMIT 1)"""
DISCLOSURE_OF_RECORD_REASON = DISCLOSURE_OF_RECORD_STATE.replace("SELECT pr.state", "SELECT pr.reason")
# SQL twin of disclosure_gate, so a list filter, a dashboard total, an approval row and the case view can never
# disagree about the hold. No disclosure at all is not a hold; a refusal with no document of record is.
DISCLOSURE_HELD = (f"CASE WHEN l.purpose = '{COMPARISON}' OR {LATEST_DISCLOSURE_STATE} IS NULL THEN 0 "
                   f"WHEN {DISCLOSURE_OF_RECORD_STATE} IS NULL THEN 1 "
                   f"WHEN {DISCLOSURE_OF_RECORD_STATE} IN {DISCLOSURE_HOLD_SQL} THEN 1 ELSE 0 END")


def decode_loan_cursor(cursor: str | None) -> str:
    if cursor is None:
        return ""
    try:
        after = base64.b64decode(cursor, altchars=b"-_", validate=True).decode("utf-8")
    except ValueError as exc:
        raise Invalid("invalid loan cursor", code="INVALID_CURSOR") from exc
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,255}", after):
        raise Invalid("invalid loan cursor", code="INVALID_CURSOR")
    return after


def next_loan_cursor(rows: list[dict], limit: int) -> str | None:
    if len(rows) <= limit:
        return None
    return base64.urlsafe_b64encode(rows[limit - 1]["loan_id"].encode()).decode()


def loan_filters(p: Principal, *, readiness=None, search=None):
    where = "l.tenant_id = :t"
    params = {"t": p.tenant_id}
    if "*" not in p.loan_scope:
        where += " AND l.loan_id IN :scope"
        params["scope"] = p.loan_scope
    if readiness == COMPARISON_ONLY:
        where += f" AND l.purpose = '{COMPARISON}'"
    elif readiness:
        if readiness == "HELD":
            where += f" AND (l.readiness = :readiness OR {DISCLOSURE_HELD} = 1)"
        else:
            where += f" AND l.readiness = :readiness AND {DISCLOSURE_HELD} = 0 AND l.purpose <> '{COMPARISON}'"
        params["readiness"] = readiness
    if search and search.strip():
        where += " AND (LOWER(l.external_ref) LIKE :q ESCAPE '!' OR LOWER(l.loan_id) LIKE :q ESCAPE '!')"
        escaped = search.strip().lower().replace("!", "!!").replace("%", "!%").replace("_", "!_")
        params["q"] = f"%{escaped}%"
    return where, params


def run_loan_query(conn, sql, params):
    statement = text(sql)
    if "scope" in params:
        statement = statement.bindparams(bindparam("scope", expanding=True, type_=String))
    return conn.execute(statement, params).mappings()


def query_loan_page(conn, where, params, *, after, limit):
    return [dict(row) for row in run_loan_query(
        conn, f"SELECT l.* FROM loan l WHERE {where} AND l.loan_id > :after ORDER BY l.loan_id LIMIT :limit",
        {**params, "after": after, "limit": limit},
    )]


def loan_page_data(conn: Connection, p: Principal, loans: list[dict], *, snapshots: bool = False):
    ids = [loan["loan_id"] for loan in loans]
    snapshot_column = ", v.snapshot_json" if snapshots else ""
    states = {row["loan_id"]: row for row in page_rows(conn, f"""SELECT l.loan_id,
        {LATEST_DISCLOSURE_STATE} AS disclosure_state, {DISCLOSURE_OF_RECORD_STATE} AS disclosure_of_record_state,
        {DISCLOSURE_OF_RECORD_REASON} AS disclosure_of_record_reason,
        {DISCLOSURE_HELD} AS disclosure_held, v.snapshot_hash,
        e.evaluation_id, e.result_json {snapshot_column}
        FROM loan l LEFT JOIN loan_version v ON v.tenant_id = l.tenant_id AND v.loan_id = l.loan_id
             AND v.version = l.current_version
        LEFT JOIN evaluation e ON e.tenant_id = l.tenant_id AND e.loan_id = l.loan_id
             AND e.evaluation_id = l.latest_evaluation_id AND e.loan_version = l.current_version
        WHERE l.tenant_id = :t AND l.loan_id IN :ids""", p.tenant_id, ids)}
    proposals: dict[str, list[dict]] = {}
    if snapshots or role_allows(p, "proposal.read"):
        for proposal in page_rows(conn, """SELECT proposal_id, loan_id, action_type, created_by, created_at,
                expires_at, expected_version, evaluation_id FROM proposal
                WHERE tenant_id = :t AND loan_id IN :ids AND status = 'PENDING_REVIEW'
                ORDER BY created_at""", p.tenant_id, ids):
            proposals.setdefault(proposal["loan_id"], []).append(proposal)

    now = clock.iso()
    for loan in loans:
        state = states[loan["loan_id"]]
        pending = proposals.get(loan["loan_id"], [])
        hold = bool(state["disclosure_held"])
        ev = {"evaluation_id": state["evaluation_id"], "result": loads(state["result_json"])} if state["evaluation_id"] and not hold else None
        visible = pending if role_allows(p, "proposal.read") else []
        decidable, blocked = split_proposals(p, loan, visible, disclosure_hold=hold, now=now)
        view = format_loan(p, loan, ev, hold, decidable, blocked)
        view["state_digest"] = digest_of(state["snapshot_hash"]) if state["snapshot_hash"] else None
        gate = {"hold": hold, "state": state["disclosure_state"], "of_record_state": state["disclosure_of_record_state"],
                "failed": state["disclosure_of_record_state"] == "QUARANTINED" and bool(state["disclosure_of_record_reason"])}
        yield view, ev["result"] if ev else {}, loads(state.get("snapshot_json")) or {}, pending, gate


def loan_view(conn: Connection, p: Principal, loan: dict[str, Any], *, detail: bool = False) -> dict[str, Any]:
    gate = disclosure_gate(conn, p.tenant_id, loan["loan_id"])
    disclosure_hold = gate["hold"] and loan["purpose"] != COMPARISON
    ev = None if disclosure_hold else _latest_eval(conn, p.tenant_id, loan)
    decidable, undecidable = decidable_proposals(conn, p, loan, disclosure_hold=disclosure_hold)
    view = format_loan(p, loan, ev, disclosure_hold, decidable, undecidable)
    view["state_digest"] = state_digest(conn, p.tenant_id, loan["loan_id"], loan["current_version"])
    if detail:
        ver = get_version(conn, p.tenant_id, loan["loan_id"], loan["current_version"])
        view["snapshot_hash"] = ver["snapshot_hash"]
        view["snapshot"] = ver["snapshot"]
        if not p.demo_mode or loan["run_id"] == DEMO_DRAFT_RUN:
            pending = (role_allows(p, "proposal.read") and view["latest_evaluation_id"] is not None and one(
                conn, """SELECT 1 FROM proposal WHERE tenant_id = :t AND loan_id = :l AND status = 'PENDING_REVIEW'
                       AND expected_version = :v AND evaluation_id = :e AND expires_at >= :n LIMIT 1""",
                t=p.tenant_id, l=loan["loan_id"], v=loan["current_version"], e=view["latest_evaluation_id"], n=clock.iso()
            ) is not None)
            awaiting = all_rows(conn, """SELECT task_id, kind, assignee_principal_id, expires_at FROM task
                                         WHERE tenant_id = :t AND loan_id = :l AND state IN ('CREATED', 'INVITED')
                                         AND expires_at > :n ORDER BY created_at""",
                                t=p.tenant_id, l=loan["loan_id"], n=clock.iso())
            view["workflow"] = closing_workflow(view, p, ver["snapshot"], pending=pending, disclosure_state=gate["state"],
                                                disclosure_reasons=gate["reasons"],
                                                disclosure_of_record_state=gate["of_record_state"], awaiting=awaiting,
                                                disclosure_failed=gate["failed"],
                                                recommended=ev["result"].get("recommended_actions", []) if ev else [])
        view["versions"] = [
            {"version": r["version"], "cause": r["cause"], "snapshot_hash": r["snapshot_hash"], "created_by": r["created_by"], "created_at": r["created_at"]}
            for r in all_rows(conn, "SELECT version, cause, snapshot_hash, created_by, created_at FROM loan_version WHERE tenant_id = :t AND loan_id = :l ORDER BY version",
                              t=p.tenant_id, l=loan["loan_id"])
        ]
    return view


def closing_workflow(view: dict, p: Principal, snapshot: dict, *, pending: bool, disclosure_state: str | None = None,
                    disclosure_reasons: list[str] | None = None,
                    disclosure_of_record_state: str | None = None, awaiting: list[dict] | None = None,
                    recommended: list[str] | None = None, disclosure_failed: bool = False) -> dict:
    """The authoritative next step, derived from the same state and policy the write routes enforce.

    Every advertised operation is one the API actually offers; there is no frontend-only state machine.
    The responsible role, the missing inputs and the identifiers the next write needs are reported so a
    client never has to re-derive them.

    `awaiting` lists the loan's open, unexpired counterparty requests (the same ones the work queue reports as
    waiting on a counterparty). While one is outstanding during exception review the recommended step is that
    counterparty's submission, not another request; the closer keeps every available operation.
    """
    open_requests = [{"task_id": t["task_id"], "kind": t["kind"], "role": TASK_KIND_ROLE.get(t["kind"], "counterparty"),
                      "assignee_principal_id": t["assignee_principal_id"], "expires_at": t["expires_at"]}
                     for t in (awaiting or [])]
    disclosures = snapshot.get("disclosures") or {}
    actions = set(view["allowed_actions"])
    if view["readiness"] == COMPARISON_ONLY:
        # Nothing is missing and nobody is asked: the documents are the whole case.
        return {"stage": COMPARISON_ONLY, "next_action": None, "next_action_for_role": None, "actionable_by_me": False,
                "responsible_role": "none", "missing_information": [], "blockers": [], "awaiting": [],
                "available_operations": sorted(actions), "required_version": view["version"], "required_evaluation_id": None,
                "disclosure_state": disclosure_state, "disclosure_of_record_state": disclosure_of_record_state,
                "disclosure_reasons": list(disclosure_reasons or [])}
    missing = [name for name, present in (("disclosures.le", disclosures.get("le")),
                                          ("disclosures.cd", disclosures.get("cd")),
                                          ("evaluation", view["latest_evaluation_id"])) if not present]
    blockers = [entry["code"] for entry in view.get("blocking_reasons", []) if entry.get("code")]

    if view["readiness_reason"] == DISCLOSURE_HOLD:
        # The published stage name is retained for compatibility; the finer intake state and the
        # truly recoverable operation are reported separately.
        stage = "DISCLOSURE_PROCESSING_OR_REVIEW"
        # Who must act depends on the upload that governs the loan, not on the newest one: a refusal on top of an
        # intake still being processed leaves the case waiting for the worker.
        processing = (not disclosure_failed
                      and (disclosure_of_record_state or disclosure_state or "QUARANTINED") == "QUARANTINED")
        role = "system" if processing else "closer"
        suggested = None if processing else "UPLOAD_ARTIFACT"
        allowed = suggested is not None and suggested in actions
    elif disclosures.get("le") is None:
        stage, suggested, role, allowed = "LOAN_ESTIMATE_REQUIRED", "ENTER_LOAN_ESTIMATE", "closer", role_allows(p, "loan.edit_draft")
    elif disclosures.get("cd") is None:
        stage, suggested, role = "CLOSING_DISCLOSURE_REQUIRED", "UPLOAD_CLOSING_DISCLOSURE", "closer"
        allowed = "UPLOAD_ARTIFACT" in actions
    elif view["readiness"] == "READY_FOR_EXTERNAL_REVIEW":
        stage, suggested, role, allowed = "EXTERNAL_REVIEW_READY", None, "none", False
    elif pending:
        stage, suggested, role = "INDEPENDENT_APPROVAL", "DECIDE_PROPOSAL", "approver"
        allowed = suggested in actions
    elif not view["latest_evaluation_id"]:
        stage, suggested, role = "RECONCILIATION_REQUIRED", "RUN_EVALUATION", "closer"
        allowed = suggested in actions
    elif view["readiness"] == "REVIEW_READY":
        stage, suggested, role = "REVIEW_READY", "PROPOSE_READY_FOR_EXTERNAL_REVIEW", "closer"
        allowed = suggested in actions
    elif open_requests:
        # Same rule as the work queue: an outstanding request is waiting on its counterparty. Their submission
        # becomes a new version, so a correction prepared now would go stale. The published stage name is kept.
        stage, suggested, role, allowed = "EXCEPTION_REVIEW", "SUBMIT_EVIDENCE", open_requests[0]["role"], False
    else:
        stage, role = "EXCEPTION_REVIEW", "closer"
        # The closer's next step comes from the evaluation's recommendation, so every viewer (approver, admin)
        # sees the same responsible step; whether this viewer may take it is reported separately.
        source = actions if recommended is None else set(recommended)
        suggested = next((action for action in ("REQUEST_EVIDENCE", "PROPOSE_CORRECTION") if action in source), None)
        allowed = suggested is not None and suggested in actions
    return {
        "stage": stage,
        "next_action": suggested if allowed else None,
        "next_action_for_role": suggested,
        "actionable_by_me": allowed,
        "responsible_role": role,
        "missing_information": missing,
        "blockers": blockers,
        "awaiting": open_requests,
        "available_operations": sorted(actions | ({suggested} if allowed else set())),
        "required_version": view["version"],
        "required_evaluation_id": view["latest_evaluation_id"],
        "disclosure_state": disclosure_state,
        # The state of the upload that actually governs the loan (newest one that was not refused), or null when
        # every upload was refused. The newest upload's own state stays in `disclosure_state`.
        "disclosure_of_record_state": disclosure_of_record_state,
        # Why the accepted document of record is still unresolved, or why the newest upload was refused.
        "disclosure_reasons": list(disclosure_reasons or []),
    }


def format_loan(p: Principal, loan: dict, ev: dict | None, disclosure_hold: bool,
                decidable: list[dict], undecidable: list[dict]) -> dict:
    actions, blocking = capabilities(p, loan, ev, disclosure_hold=disclosure_hold, can_decide=bool(decidable))
    view = {
        "loan_id": loan["loan_id"],
        "external_ref": loan["external_ref"],
        "product_type": loan["product_type"],
        "currency": loan["currency"],
        "closing_date": loan["closing_date"],
        "version": loan["current_version"],
        "readiness": "HELD" if disclosure_hold else loan["readiness"],
        "readiness_reason": DISCLOSURE_HOLD if disclosure_hold else loan["readiness_reason"],
        "latest_evaluation_id": ev["evaluation_id"] if ev else None,
        "event_cursor": loan.get("last_event_seq"),
        "allowed_actions": actions,
        "unavailable_actions": undecidable,
        "blocking_reasons": blocking,
        "release_allowed": False,
        "demo_mode": p.demo_mode,
        "run_id": loan["run_id"],
    }
    if loan["purpose"] == COMPARISON:
        view.update(readiness=COMPARISON_ONLY, readiness_reason=None, blocking_reasons=[],
                    allowed_actions=[a for a in actions if a == "UPLOAD_ARTIFACT"])
    return view
