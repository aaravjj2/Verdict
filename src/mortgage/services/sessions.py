"""Isolated synthetic sessions and hashed bearer credentials.

A session is its own tenant: a private copy of the synthetic identities and the four
fixture loans. Its human identities get random bearer tokens (stored only as SHA-256
digests). Service principals (agents) get no session token; they act only through
run-scoped credentials issued when a human authorizes an agent run.

This is synthetic role switching for a demo sandbox, not identity verification.
"""

from __future__ import annotations

import json
import math
import secrets
from contextlib import contextmanager
from datetime import datetime, timedelta
from hashlib import sha256
from typing import Any

from sqlalchemy import Connection

from ..db import Database, Settings, clock, dumps, execute, insert, loads, new_id, one
from ..errors import RateLimited, Unauthenticated
from ..policy.firewall import Principal
from ..seed import FIXTURES, seed_run_conn

SESSION_TTL = timedelta(hours=24)
TOKEN_PREFIXES = ("sess_", "run_", "op_")
SESSION_LOCK_BUCKET = "session:lock"
SESSION_LOCK_WINDOW = "9999-12-31T23:59:59.999999Z"


def token_digest(token: str) -> str:
    return sha256(token.encode("utf-8")).hexdigest()


def issue_token(conn: Connection, *, prefix: str, kind: str, tenant_id: str, principal_id: str, expires_at: str,
                session_id: str | None = None, run_id: str | None = None, loan_scope: list[str] | None = None) -> str:
    token = prefix + secrets.token_urlsafe(32)
    insert(conn, "credential", {
        "token_hash": token_digest(token), "kind": kind, "tenant_id": tenant_id, "principal_id": principal_id,
        "session_id": session_id, "run_id": run_id, "loan_scope_json": dumps(loan_scope) if loan_scope is not None else None,
        "expires_at": expires_at, "revoked": 0, "created_at": clock.iso(),
    })
    return token


RUN_AUTHORIZER_ROLES = {
    "closing_coordinator": "closer", "external_mcp": "closer",
    "title_escrow": "title_peer", "hazard_insurance": "insurance_peer",
}


def verify_delegation(conn: Connection, tenant_id: str, run: dict, *, lock: bool = False) -> None:
    """Workspace delegation follows the actual authorizing credential and current membership."""
    suffix = " FOR UPDATE" if lock and conn.dialect.name != "sqlite" else ""
    authorizer = one(conn, """SELECT role, loan_scope_json FROM membership
                              WHERE tenant_id = :t AND principal_id = :p AND active = 1""" + suffix,
                     t=tenant_id, p=run["authorized_by"])
    authority = one(conn, """SELECT expires_at FROM credential WHERE tenant_id = :t AND principal_id = :p
                             AND token_hash = :h AND kind = 'session' AND revoked = 0""" + suffix,
                    t=tenant_id, p=run["authorized_by"], h=run["authority_token_hash"])
    scope = loads(authorizer["loan_scope_json"]) if authorizer else []
    if (authority is None or clock.iso() >= authority["expires_at"] or authorizer is None
            or authorizer["role"] != RUN_AUTHORIZER_ROLES[run["agent_kind"]]
            or (run["loan_id"] is not None and "*" not in scope and run["loan_id"] not in scope)):
        raise Unauthenticated("agent run authorization expired, was revoked or changed")


def verify_workspace_credential(conn: Connection, principal: Principal, *, lock: bool = False) -> None:
    """Recheck human authority inside sensitive writes, using the same lock order as revocation."""
    if principal.demo_mode or principal.run_id is not None:
        return
    suffix = " FOR UPDATE" if lock and conn.dialect.name != "sqlite" else ""
    member = one(conn, """SELECT role, active FROM membership WHERE tenant_id = :t AND principal_id = :p""" + suffix,
                 t=principal.tenant_id, p=principal.principal_id)
    authority = one(conn, """SELECT expires_at FROM credential WHERE tenant_id = :t AND principal_id = :p
                             AND token_hash = :h AND kind = 'session' AND revoked = 0""" + suffix,
                    t=principal.tenant_id, p=principal.principal_id, h=principal.credential_digest)
    if (authority is None or clock.iso() >= authority["expires_at"] or member is None
            or not member["active"] or member["role"] != principal.role):
        raise Unauthenticated("workspace credential expired, was revoked or changed")


class WorkspaceWriteDatabase:
    """Fence authenticated human writes against credential revocation and role changes."""

    def __init__(self, db, principal):
        self._db = db
        self._principal = principal

    def __getattr__(self, name):
        return getattr(self._db, name)

    @contextmanager
    def tx(self):
        with self._db.tx() as conn:
            verify_workspace_credential(conn, self._principal, lock=True)
            yield conn


def _withdrawn(conn: Connection, cred: dict) -> bool:
    """Did this session end because the closing team withdrew the one request it was for?"""
    return one(conn, """SELECT 1 AS x FROM membership m JOIN task k ON k.tenant_id = m.tenant_id AND k.task_id = m.task_scope_id
                        WHERE m.tenant_id = :t AND m.principal_id = :p AND k.access_revoked_at IS NOT NULL""",
               t=cred["tenant_id"], p=cred["principal_id"]) is not None


def may_still_read(conn: Connection, p: Principal, token: str, loan_id: str) -> bool:
    """One read for a long-lived response: is the credential it began with still good for this case?"""
    row = one(conn, """SELECT m.role, m.loan_scope_json, c.expires_at, c.loan_scope_json AS credential_scope
                       FROM membership m LEFT JOIN credential c ON c.tenant_id = m.tenant_id
                            AND c.principal_id = m.principal_id AND c.token_hash = :h AND c.revoked = 0
                       WHERE m.tenant_id = :t AND m.principal_id = :p AND m.active = 1""",
              h=token_digest(token), t=p.tenant_id, p=p.principal_id)
    if row is None or row["role"] != p.role:
        return False
    if row["expires_at"] is None:
        return p.demo_mode and token.startswith("demo:")  # the static demo identities have no credential row
    scopes = [loads(s) for s in (row["loan_scope_json"], row["credential_scope"]) if s is not None]
    return clock.iso() < row["expires_at"] and all("*" in s or loan_id in s for s in scopes)


def _resolve_principal(conn: Connection, cred: dict | None, demo_mode: bool | None = None) -> Principal:
    if cred is not None and cred["revoked"] and cred["kind"] == "session" and _withdrawn(conn, cred):
        raise Unauthenticated("the closing team withdrew this request", code="REQUEST_WITHDRAWN")
    if cred is None or cred["revoked"] or clock.iso() >= cred["expires_at"]:
        raise Unauthenticated("unknown, revoked or expired credential")
    is_demo = cred["operation_mode"] == "demo"
    if demo_mode is not None and is_demo != demo_mode:
        raise Unauthenticated("credential is unavailable in this application mode")
    m = one(conn, """SELECT m.*, p.display_name, p.kind FROM membership m JOIN principal p ON p.principal_id = m.principal_id
                     WHERE m.tenant_id = :t AND m.principal_id = :p AND m.active = 1""", t=cred["tenant_id"], p=cred["principal_id"])
    if m is None:
        raise Unauthenticated("unknown or inactive identity")
    membership_scope = loads(m["loan_scope_json"])
    scope = loads(cred["loan_scope_json"]) if cred["loan_scope_json"] is not None else membership_scope
    if "*" not in membership_scope:
        scope = membership_scope if "*" in scope else [loan for loan in scope if loan in membership_scope]
    run_id = cred["run_id"] if cred["kind"] == "agent_run" else None
    if run_id:
        run = one(conn, "SELECT * FROM agent_run WHERE tenant_id = :t AND run_id = :r", t=cred["tenant_id"], r=run_id)
        if run is None:
            raise Unauthenticated("agent run not found")
        if not is_demo:
            verify_delegation(conn, cred["tenant_id"], run)
    digest = cred["token_hash"] if not is_demo and cred["kind"] == "session" else None
    return Principal(m["principal_id"], m["tenant_id"], m["role"], m["organization_id"], tuple(scope), m["display_name"],
                     kind=m["kind"], run_id=run_id, demo_mode=is_demo, task_scope_id=m["task_scope_id"], credential_digest=digest)


def resolve_token(conn: Connection, token: str, *, demo_mode: bool | None = None) -> Principal:
    cred = one(conn, """SELECT c.*, t.operation_mode FROM credential c
                        JOIN tenant t ON t.tenant_id = c.tenant_id WHERE c.token_hash = :h""", h=token_digest(token))
    return _resolve_principal(conn, cred, demo_mode)


def run_principal(conn: Connection, tenant_id: str, run_id: str) -> Principal:
    """Resolve the same run identity for durable resumption without exposing its bearer."""
    cred = one(conn, """SELECT c.*, t.operation_mode FROM credential c JOIN tenant t ON t.tenant_id = c.tenant_id
                        WHERE c.tenant_id = :t AND c.run_id = :r AND c.kind = 'agent_run'
                        ORDER BY c.created_at DESC LIMIT 1""", t=tenant_id, r=run_id)
    return _resolve_principal(conn, cred)


def revoke_run_tokens(conn: Connection, tenant_id: str, run_id: str) -> None:
    execute(conn, "UPDATE credential SET revoked = 1 WHERE tenant_id = :t AND run_id = :r", t=tenant_id, r=run_id)


def admit_client(db: Database, client: str, *, scope: str, limit: int, message: str) -> None:
    window = clock.iso(clock.now().replace(second=0, microsecond=0))
    bucket = f"{scope}:{token_digest(client)[:24]}"
    with db.tx() as conn:
        hits = one(conn, """INSERT INTO rate_window (bucket, window_start, hits) VALUES (:b, :w, 1)
                          ON CONFLICT (bucket, window_start) DO UPDATE SET hits = rate_window.hits + 1
                          RETURNING hits""", b=bucket, w=window)["hits"]
        if hits > limit:
            raise RateLimited(message, details={"retry_after_seconds": 60})


def _lock_admission(conn: Connection) -> None:
    """Serialize session admission and active-session counting across processes and hour boundaries."""
    execute(conn, """INSERT INTO rate_window (bucket, window_start, hits) VALUES (:b, :w, 0)
                     ON CONFLICT (bucket, window_start) DO UPDATE SET hits = rate_window.hits""",
            b=SESSION_LOCK_BUCKET, w=SESSION_LOCK_WINDOW)


def _admit_session_conn(conn: Connection, settings: Settings, client: str) -> datetime:
    _lock_admission(conn)
    now = clock.now()
    minute_start = now.replace(second=0, microsecond=0)
    hour_start = now.replace(minute=0, second=0, microsecond=0)
    minute = clock.iso(minute_start)
    hour = clock.iso(hour_start)
    who = token_digest(client)[:16]
    # Places are held for hours, so one client that never stops asking gets an eighth of the hour's admissions.
    share = max(settings.sessions_per_hour // 8, settings.session_creation_per_minute)
    next_minute, next_hour = minute_start + timedelta(minutes=1), hour_start + timedelta(hours=1)
    windows = ((f"session:client:{who}", minute, next_minute, settings.session_creation_per_minute, "client", "per minute from this client"),
               (f"session:client-hour:{who}", hour, next_hour, share, "client", "per hour from this client"),
               ("session:all", hour, next_hour, settings.sessions_per_hour, "all", "per hour"))
    for bucket, start, end, limit, scope, label in windows:
        retry_after = max(1, math.ceil((end - now).total_seconds()))
        details = {"limit": limit, "scope": scope, "retry_after_seconds": retry_after}
        if limit <= 0:
            raise RateLimited(f"too many new sessions {label}; try again shortly", details=details)
        execute(conn, """INSERT INTO rate_window (bucket, window_start, hits) VALUES (:b, :w, 1)
                         ON CONFLICT (bucket, window_start) DO UPDATE SET hits = rate_window.hits + 1""", b=bucket, w=start)
        if one(conn, "SELECT hits FROM rate_window WHERE bucket = :b AND window_start = :w", b=bucket, w=start)["hits"] > limit:
            raise RateLimited(f"too many new sessions {label}; try again shortly", details=details)
    active = one(conn, "SELECT COUNT(*) AS n FROM demo_session WHERE expires_at > :n AND ended_at IS NULL", n=clock.iso(now))["n"]
    if active >= settings.max_active_sessions:
        raise RateLimited("the sandbox is at its session capacity; try again later", code="SESSION_CAPACITY",
                          details={"limit": settings.max_active_sessions, "scope": "all"})
    return now


def admit_session(db: Database, settings: Settings, client: str, conn: Connection | None = None) -> datetime:
    """Public session creation limits, counted in the database so every API process shares them:
    per client per minute and per hour, for everyone per hour, and the number of unexpired sessions. The client
    address is stored only as a truncated digest. A refused attempt is not counted."""
    if conn is not None:
        return _admit_session_conn(conn, settings, client)
    with db.tx() as tx_conn:
        return _admit_session_conn(tx_conn, settings, client)


def create_session(db: Database, settings: Settings, *, client: str | None = None) -> dict[str, Any]:
    ident = json.loads((FIXTURES / "identities.json").read_text(encoding="utf-8"))
    manifest = json.loads((FIXTURES / "manifest.json").read_text(encoding="utf-8"))
    session_id = new_id("ses")
    tenant_id = f"tenant-{session_id}"
    identities = []
    with db.tx() as conn:
        now = _admit_session_conn(conn, settings, client) if client is not None else clock.now()
        expires = clock.iso(now + SESSION_TTL)
        insert(conn, "tenant", {"tenant_id": tenant_id, "name": f"Synthetic Lender (session {session_id})", "created_at": clock.iso(now)})
        insert(conn, "demo_session", {"session_id": session_id, "tenant_id": tenant_id, "created_at": clock.iso(now), "expires_at": expires})
        for p in ident["principals"]:
            # Servicing staff are API-only for now: the browser workspace has no servicing views yet.
            if p["tenant_id"] != "tenant-demo" or p["role"] in ("demo_admin", "servicing_specialist"):
                continue
            pid = f"{p['principal_id']}@{session_id}"
            kind = p.get("kind", "human")
            insert(conn, "principal", {"principal_id": pid, "display_name": p["display_name"], "idp_subject": f"session:{pid}",
                                       "kind": kind, "created_at": clock.iso(now)})
            insert(conn, "membership", {"tenant_id": tenant_id, "principal_id": pid, "role": p["role"], "organization_id": p["organization_id"],
                                        "loan_scope_json": dumps(p["loan_scope"]), "active": 1})
            entry = {"principal_id": pid, "base_id": p["principal_id"], "display_name": p["display_name"], "role": p["role"],
                     "organization_id": p["organization_id"], "kind": kind}
            if kind == "human":
                entry["token"] = issue_token(conn, prefix="sess_", kind="session", tenant_id=tenant_id, principal_id=pid,
                                             expires_at=expires, session_id=session_id)
            identities.append(entry)
        seeded = seed_run_conn(conn, db, settings, "default", tenant_id=tenant_id, manifest=manifest)
    return {"session_id": session_id, "tenant_id": tenant_id, "expires_at": expires, "identities": identities,
            "loans": seeded["created"], "synthetic": True,
            "note": "Synthetic sandbox. Tokens are scoped to this session only and are shown once; role switching is not identity verification."}
