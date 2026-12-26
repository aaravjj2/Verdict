"""Per-session resource quotas for the public sandbox.

Each public session is its own tenant; these caps keep one visitor from filling the shared
database. They apply only to session tenants (the local seeded demo tenant is not public).
"""

from __future__ import annotations

from sqlalchemy import Connection

from ..db import Settings, one
from ..errors import RateLimited, Unauthenticated

LIMITS = {"agent_run": ("max_runs_per_tenant", "agent runs"), "artifact": ("max_artifacts_per_tenant", "documents"),
          "task": ("max_tasks_per_tenant", "tasks"), "mortgage_offer": ("max_records_per_tenant", "offers"),
          "financial_question": ("max_records_per_tenant", "questions"),
          "lender_explanation": ("max_records_per_tenant", "explanations"),
          "document_history": ("max_records_per_tenant", "listed documents"),
          "discrepancy_link": ("max_records_per_tenant", "discrepancies")}


def lock_tenant(conn: Connection, tenant_id: str) -> bool:
    """Acquire the per-session tenant row lock before locking any loan or audit chain.

    Returns True for sandbox session tenants and False for the static local demo tenant.
    Raises Unauthenticated if retention cleanup has already retired the session.
    """
    for_update = "" if conn.dialect.name == "sqlite" else " FOR UPDATE"
    row = one(conn, "SELECT ended_at FROM demo_session WHERE tenant_id = :t" + for_update, t=tenant_id)
    if row is None:
        return False
    if row["ended_at"] is not None:
        raise Unauthenticated("unknown, revoked or expired credential")
    return True


def check(conn: Connection, settings: Settings, tenant_id: str, table: str) -> None:
    field, label = LIMITS[table]
    limit = getattr(settings, field)
    if not lock_tenant(conn, tenant_id):
        return
    n = one(conn, f"SELECT COUNT(*) AS n FROM {table} WHERE tenant_id = :t", t=tenant_id)["n"]
    if n >= limit:
        raise RateLimited(f"this session has reached its limit of {limit} {label}", code="QUOTA_EXCEEDED",
                          details={"resource": table, "limit": limit})
