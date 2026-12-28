"""Operator-managed provisioning for persistent synthetic closing workspaces."""

from __future__ import annotations

import argparse
import json
import os
import re
from datetime import timedelta

from .db import Database, Settings, clock, dumps, execute, insert, new_id, one
from .errors import Conflict, DomainError, Invalid, NotFound
from .services.sessions import issue_token

HUMAN_ROLES = ("closer", "approver", "auditor", "title_peer", "insurance_peer")
SUBJECT = re.compile(r"[A-Za-z0-9._@-]{1,100}")


def _member(conn, tenant_id, subject, display_name, role, *, kind="human", counterparty_org=None, active=True):
    if not SUBJECT.fullmatch(subject) or not 1 <= len(display_name.strip()) <= 100:
        raise Invalid("invalid operator subject or display name")
    subject = f"workspace:{tenant_id}:{kind}:{subject.lower()}"
    if one(conn, "SELECT 1 FROM principal WHERE idp_subject = :s", s=subject):
        raise Conflict("this operator subject already has an identity in the organization", code="SUBJECT_EXISTS")
    pid = new_id("usr" if kind == "human" else "svc")
    org = f"{tenant_id}:peer:{counterparty_org.lower()}" if counterparty_org else pid if role.endswith("_peer") else tenant_id
    insert(conn, "principal", {"principal_id": pid, "display_name": display_name.strip(), "idp_subject": subject,
                               "kind": kind, "created_at": clock.iso()})
    insert(conn, "membership", {"tenant_id": tenant_id, "principal_id": pid, "role": role,
                                "organization_id": org, "loan_scope_json": dumps(["*"]), "active": int(active)})
    return pid


def _initialize_conn(conn, name: str) -> dict:
    if not 1 <= len(name.strip()) <= 100:
        raise Invalid("organization name must contain 1 to 100 characters")
    tenant_id = new_id("org")
    insert(conn, "tenant", {"tenant_id": tenant_id, "name": name.strip(),
                            "operation_mode": "workspace", "created_at": clock.iso()})
    _member(conn, tenant_id, "closing-coordinator", "Closing coordinator", "agent", kind="service")
    return {"tenant_id": tenant_id, "name": name.strip()}


def initialize(db: Database, name: str) -> dict:
    with db.tx() as conn:
        return _initialize_conn(conn, name)


def enroll(db: Database, tenant_id: str, subject: str, display_name: str, role: str, ttl_hours: int,
           *, counterparty_org: str | None = None) -> dict:
    if role not in HUMAN_ROLES or not 1 <= ttl_hours <= 720:
        raise Invalid("invalid workspace role or credential lifetime")
    if counterparty_org is not None and (not role.endswith("_peer") or not SUBJECT.fullmatch(counterparty_org)):
        raise Invalid("counterparty organization must be an operator-assigned identifier for a peer role")
    with db.tx() as conn:
        if not one(conn, "SELECT 1 FROM tenant WHERE tenant_id = :t AND operation_mode = 'workspace'" + db.for_update(), t=tenant_id):
            raise NotFound("workspace organization not found")
        pid = _member(conn, tenant_id, subject, display_name, role, counterparty_org=counterparty_org)
        return _issue(conn, tenant_id, pid, role, ttl_hours)


def _issue(conn, tenant_id, pid, role, ttl_hours):
    expires = clock.iso(clock.now() + timedelta(hours=ttl_hours))
    token = issue_token(conn, prefix="op_", kind="session", tenant_id=tenant_id, principal_id=pid, expires_at=expires)
    return {"tenant_id": tenant_id, "principal_id": pid, "role": role, "expires_at": expires, "token": token}


def _member_lock(db: Database) -> str:
    # Only the membership: locking the joined organization too can deadlock with an administrator's change.
    return "" if db.is_sqlite else " FOR UPDATE OF m"


def rotate(db: Database, tenant_id: str, principal_id: str, ttl_hours: int) -> dict:
    if not 1 <= ttl_hours <= 720:
        raise Invalid("invalid workspace credential lifetime")
    with db.tx() as conn:
        member = one(conn, """SELECT m.role FROM membership m JOIN tenant t ON t.tenant_id = m.tenant_id
                             JOIN principal p ON p.principal_id = m.principal_id
                             WHERE m.tenant_id = :t AND m.principal_id = :p AND m.active = 1
                             AND t.operation_mode = 'workspace' AND p.kind = 'human'""" + _member_lock(db),
                     t=tenant_id, p=principal_id)
        if member is None:
            raise NotFound("active workspace member not found")
        _revoke(conn, tenant_id, principal_id)
        return _issue(conn, tenant_id, principal_id, member["role"], ttl_hours)


def _revoke(conn, tenant_id, principal_id):
    return execute(conn, """UPDATE credential SET revoked = 1 WHERE tenant_id = :t AND principal_id = :p
                            AND kind = 'session' AND revoked = 0""", t=tenant_id, p=principal_id)


def revoke(db: Database, tenant_id: str, principal_id: str) -> dict:
    with db.tx() as conn:
        if not one(conn, """SELECT 1 FROM membership m JOIN tenant t ON t.tenant_id = m.tenant_id
                            WHERE m.tenant_id = :t AND m.principal_id = :p AND t.operation_mode = 'workspace'""" + _member_lock(db),
                   t=tenant_id, p=principal_id):
            raise NotFound("workspace member not found")
        count = _revoke(conn, tenant_id, principal_id)
    return {"principal_id": principal_id, "credentials_revoked": count}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    init = commands.add_parser("init")
    init.add_argument("name")
    add = commands.add_parser("enroll")
    add.add_argument("tenant_id")
    add.add_argument("subject")
    add.add_argument("display_name")
    add.add_argument("role", choices=HUMAN_ROLES)
    add.add_argument("--ttl-hours", type=int, default=24)
    add.add_argument("--counterparty-org")
    admin = commands.add_parser("bootstrap-admin")
    admin.add_argument("tenant_id")
    admin.add_argument("subject")
    admin.add_argument("display_name")
    recovery = commands.add_parser("recover-member")
    recovery.add_argument("tenant_id")
    recovery.add_argument("principal_id")
    rotate_cmd = commands.add_parser("rotate")
    rotate_cmd.add_argument("tenant_id")
    rotate_cmd.add_argument("principal_id")
    rotate_cmd.add_argument("--ttl-hours", type=int, default=24)
    revoke_cmd = commands.add_parser("revoke")
    revoke_cmd.add_argument("tenant_id")
    revoke_cmd.add_argument("principal_id")
    args = parser.parse_args()
    settings = Settings.from_env()
    if settings.demo_mode or not os.environ.get("DATABASE_URL", "").strip():
        parser.error("workspace provisioning requires DEMO_MODE=false and an explicit workspace database")
    db = Database(settings.database_url)
    db.migrate()
    try:
        if args.command == "init":
            result = initialize(db, args.name)
        elif args.command == "enroll":
            result = enroll(db, args.tenant_id, args.subject, args.display_name, args.role, args.ttl_hours,
                            counterparty_org=args.counterparty_org)
        elif args.command in ("bootstrap-admin", "recover-member"):
            from .services import accounts
            if args.command == "bootstrap-admin":
                result = accounts.bootstrap_admin(db, args.tenant_id, args.subject, args.display_name)
            else:
                result = accounts.operator_recover(db, args.tenant_id, args.principal_id)
        elif args.command == "rotate":
            result = rotate(db, args.tenant_id, args.principal_id, args.ttl_hours)
        else:
            result = revoke(db, args.tenant_id, args.principal_id)
        print(json.dumps(result))
    except DomainError as exc:
        parser.exit(1, f"{exc.code}: {exc.message}\n")
    finally:
        db.engine.dispose()


if __name__ == "__main__":
    main()

