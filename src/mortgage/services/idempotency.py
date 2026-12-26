"""Idempotency keys: same key + same payload → same stored response; different payload → 409."""

from __future__ import annotations

from typing import Any, TYPE_CHECKING

from sqlalchemy import Connection

from ..db import clock, dumps, insert, loads, one
from ..errors import Conflict

if TYPE_CHECKING:
    from .loans import Ctx


def lock_caller(conn: Connection, ctx: "Ctx") -> None:
    """A membership comes before the demo session and the loan, so a writer that needs either calls this first."""
    if not ctx.db.is_sqlite:
        one(conn, "SELECT principal_id FROM membership WHERE tenant_id = :t AND principal_id = :p FOR UPDATE",
            t=ctx.tenant_id, p=ctx.principal.principal_id)


def lookup(conn: Connection, ctx: "Ctx", key: str, request_hash: str) -> tuple[int, dict[str, Any]] | None:
    if not key or len(key) > 200:
        raise Conflict("invalid Idempotency-Key", code="IDEMPOTENCY_KEY_INVALID")
    # Serialize a member's key lookup and resulting write, including the first
    # request, when no idempotency row exists to lock. SQLite serializes writers.
    lock_caller(conn, ctx)
    row = one(conn, "SELECT * FROM idempotency_record WHERE tenant_id = :t AND principal_id = :p AND idem_key = :k",
              t=ctx.tenant_id, p=ctx.principal.principal_id, k=key)
    if row is None:
        return None
    if row["request_hash"] != request_hash:
        raise Conflict("Idempotency-Key reused with a different payload", code="IDEMPOTENCY_KEY_REUSED")
    body = loads(row["response_json"])
    return row["status_code"], {**body, "idempotent_replay": True}


def replay(ctx: "Ctx", key: str, request_hash: str) -> tuple[int, dict[str, Any]] | None:
    """Read back what a competing request with this key committed, after losing a unique-constraint race.

    Returns None when the key was never stored or was stored for different content, so the caller can
    raise its own conflict instead of surfacing an unmapped integrity error.
    """
    if not key or len(key) > 200:
        return None
    with ctx.db.read() as conn:
        row = one(conn, "SELECT * FROM idempotency_record WHERE tenant_id = :t AND principal_id = :p AND idem_key = :k",
                  t=ctx.tenant_id, p=ctx.principal.principal_id, k=key)
    if row is None or row["request_hash"] != request_hash:
        return None
    return row["status_code"], {**loads(row["response_json"]), "idempotent_replay": True}


def store(conn: Connection, ctx: "Ctx", key: str, route: str, request_hash: str, status: int, response: dict[str, Any]) -> None:
    insert(conn, "idempotency_record", {
        "tenant_id": ctx.tenant_id, "principal_id": ctx.principal.principal_id, "idem_key": key, "route": route,
        "request_hash": request_hash, "status_code": status, "response_json": dumps(response), "created_at": clock.iso(),
    })
