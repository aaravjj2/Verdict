"""Domain events (per-loan monotonic cursor), transactional outbox and durable job enqueue."""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from sqlalchemy import Connection

from ..db import Database, clock, dumps, execute, insert, new_id, one

EVENT_TYPES = {
    "loan.created", "finding.created",     "evidence.received",
    "evidence.requeued", "evaluation.completed", "proposal.created",
    "proposal.stale", "proposal.expired", "decision.recorded", "commit.applied", "delivery.uncertain",
    "task.created", "task.invited", "task.submitted", "task.validated", "task.rejected", "task.expired",
    "task.access_revoked",
    "policy.blocked", "readiness.changed",
    "agent.run.authorized", "agent.tool.invoked", "agent.run.completed", "agent.run.failed", "agent.run.cancelled",
    "agent.run.blocked", "agent.run.stale",
    "boarding.closing_confirmed", "servicing.relationship_activated",
    "artifact.field_confirmed",
    "offer.received", "offer.selected", "document.received",
    "question.created", "question.status_changed",
    "explanation.received", "explanation.assessed", "discrepancy.linked",
    "evidence.claim_reviewed",
}
SCHEMA_VERSION = 1


def emit(
    conn: Connection,
    db: Database,
    *,
    tenant_id: str,
    loan_id: str,
    event_type: str,
    loan_version: int,
    actor_ref: str,
    correlation_id: str,
    causation_id: str | None = None,
    payload: dict[str, Any] | None = None,
    outbox_destination: str | None = "local_event_log",
) -> dict[str, Any]:
    assert event_type in EVENT_TYPES, event_type
    row = one(conn, "SELECT last_event_seq FROM loan WHERE tenant_id = :t AND loan_id = :l" + db.for_update(), t=tenant_id, l=loan_id)
    seq = row["last_event_seq"] + 1
    n = execute(conn, "UPDATE loan SET last_event_seq = :s WHERE tenant_id = :t AND loan_id = :l AND last_event_seq = :p",
                s=seq, t=tenant_id, l=loan_id, p=row["last_event_seq"])
    assert n == 1
    event = {
        "tenant_id": tenant_id, "event_id": new_id("evt"), "loan_id": loan_id, "seq": seq, "event_type": event_type,
        "loan_version": loan_version, "occurred_at": clock.iso(), "actor_ref": actor_ref, "correlation_id": correlation_id,
        "causation_id": causation_id, "schema_version": SCHEMA_VERSION, "payload_json": dumps(payload or {}),
    }
    insert(conn, "domain_event", event)
    if outbox_destination:
        now = clock.iso()
        insert(conn, "outbox", {
            "tenant_id": tenant_id, "outbox_id": new_id("obx"), "event_id": event["event_id"], "destination": outbox_destination,
            "idempotency_key": f"{outbox_destination}:{event['event_id']}", "payload_json": dumps({
                "event_id": event["event_id"], "event_type": event_type, "loan_id": loan_id, "loan_version": loan_version, "seq": seq,
            }), "state": "PENDING", "attempts": 0, "provider_request_id": None, "last_error": None, "created_at": now, "updated_at": now,
        })
    return event


def enqueue_job(
    conn: Connection,
    *,
    tenant_id: str,
    kind: str,
    payload: dict[str, Any],
    dedupe_key: str,
    correlation_id: str,
    max_attempts: int = 5,
    delay_seconds: int = 0,
) -> str:
    existing = one(conn, "SELECT job_id FROM job WHERE dedupe_key = :k", k=dedupe_key)
    if existing:
        return existing["job_id"]
    job_id = new_id("job")
    now = clock.iso()
    insert(conn, "job", {
        "job_id": job_id, "tenant_id": tenant_id, "kind": kind, "payload_json": dumps(payload), "dedupe_key": dedupe_key,
        "state": "QUEUED", "attempt": 0, "max_attempts": max_attempts, "lease_owner": None, "lease_expires_at": None,
        "run_after": clock.iso(clock.now() + timedelta(seconds=delay_seconds)), "checkpoint_json": None, "last_error": None,
        "correlation_id": correlation_id, "created_at": now, "updated_at": now,
    })
    return job_id
