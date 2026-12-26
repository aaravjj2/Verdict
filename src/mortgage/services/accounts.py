"""Local invite-only accounts bound to existing workspace memberships and credentials."""
from __future__ import annotations

import hmac
import secrets
from datetime import timedelta
from hashlib import scrypt
from threading import BoundedSemaphore

from .. import organizations
from ..db import all_rows, clock, execute, insert, loads, new_id, one
from ..errors import Conflict, Forbidden, Invalid, NotFound, RateLimited, Unauthenticated
from ..policy.firewall import authorize
from . import audit, sessions

STAFF_ROLES = ("org_admin", "closer", "approver", "auditor")
COOKIE = "verdict_workspace"
SESSION_SECONDS = 8 * 3600
_PASSWORD_SLOTS = BoundedSemaphore(4)
PASSWORD_WAIT_SECONDS = 3  # one check takes about 0.1 s, so a room signing in together waits instead of being refused
INVITATION_TTL = timedelta(hours=24)
ORG_CHAIN = "organization"


def subject_key(tenant_id, subject):
    return f"workspace:{tenant_id}:human:{subject.strip().lower()}"


def digest_password(password, salt):
    if not _PASSWORD_SLOTS.acquire(timeout=PASSWORD_WAIT_SECONDS):
        raise RateLimited("authentication is busy")
    try:
        return scrypt(password.encode("utf-8"), salt=bytes.fromhex(salt), n=2**15,
                      r=8, p=3, dklen=32, maxmem=64 * 1024 * 1024).hex()
    finally:
        _PASSWORD_SLOTS.release()


def admit_authentication(db, client_address):
    now = clock.now()
    window = clock.iso(now.replace(second=0, microsecond=0))
    host = sessions.token_digest(client_address)[:24]
    with db.tx() as conn:
        limit = "workspace-auth:" + host
        hits = one(conn, """INSERT INTO rate_window (bucket, window_start, hits) VALUES (:b, :w, 1)
                          ON CONFLICT (bucket, window_start) DO UPDATE SET hits = rate_window.hits + 1
                          RETURNING hits""", b=limit, w=window)["hits"]
        if hits > 30:
            raise RateLimited("too many authentication attempts", details={"retry_after_seconds": 60})


def lock_org(conn, db, tenant_id):
    # NO KEY: a member who holds their own membership can still insert rows that reference the organization.
    lock = "" if db.is_sqlite else " FOR NO KEY UPDATE"
    row = one(conn, "SELECT * FROM tenant WHERE tenant_id = :t AND operation_mode = 'workspace'" + lock, t=tenant_id)
    if row is None:
        raise NotFound("workspace organization not found")
    return row


def login_name(tenant_id, idp_subject):
    """The User ID a person types to sign in."""
    return idp_subject.removeprefix(f"workspace:{tenant_id}:human:")


def keep_demonstration_people(conn, tenant_id, subject):
    """A showcase visit's one-click entry signs in as its seeded people; a reset or deactivation would end that."""
    visit = one(conn, "SELECT manifest_json FROM showcase_visit WHERE tenant_id = :t", t=tenant_id)
    seeded = loads(visit["manifest_json"])["personas"] if visit and visit["manifest_json"] else []
    if any(p["subject"].lower() == subject for p in seeded):
        raise Conflict("The demonstration's own people stay as they are. Invite someone to try this.",
                       code="DEMONSTRATION_PERSONA")


def lock_member(conn, db, tenant_id, principal_id):
    row = one(conn, """SELECT m.*, p.display_name, p.kind, p.idp_subject FROM membership m
                        JOIN principal p ON p.principal_id = m.principal_id
                        WHERE m.tenant_id = :t AND m.principal_id = :p""" + db.for_update(),
              t=tenant_id, p=principal_id)
    if row is None or row["kind"] != "human":
        raise NotFound("workspace member not found")
    return row


def require_admin(conn, ctx):
    authorize(ctx.principal, "organization.manage")
    lock_org(conn, ctx.db, ctx.tenant_id)
    member = lock_member(conn, ctx.db, ctx.tenant_id, ctx.principal.principal_id)
    if member["role"] != "org_admin" or not member["active"]:
        raise Forbidden("active organization administrator required")
    sessions.verify_workspace_credential(conn, ctx.principal, lock=True)


def record(conn, db, tenant_id, actor, event_type, details, correlation_id=None):
    envelope = audit.append(conn, db, tenant_id=tenant_id, loan_id=ORG_CHAIN, actor_ref=actor,
                            event_type=event_type, correlation_id=correlation_id or new_id("corr"), details=details)
    return audit.receipt(envelope)


def new_invitation(conn, tenant_id, principal_id, purpose, actor, *, expires_at=None):
    now = clock.iso()
    expires = clock.iso(clock.now() + INVITATION_TTL)
    if expires_at is not None:
        expires = min(expires, expires_at)
    execute(conn, """UPDATE workspace_invitation SET revoked_at = :n WHERE tenant_id = :t
                    AND principal_id = :p AND accepted_at IS NULL AND revoked_at IS NULL""",
            t=tenant_id, p=principal_id, n=now)
    token = "invite_" + secrets.token_urlsafe(32)
    invitation_id = new_id("invite")
    insert(conn, "workspace_invitation", {
        "invitation_id": invitation_id, "token_hash": sessions.token_digest(token), "tenant_id": tenant_id,
        "principal_id": principal_id, "purpose": purpose, "issued_by": actor, "created_at": now,
        "expires_at": expires, "accepted_at": None, "revoked_at": None,
    })
    return {"invitation_id": invitation_id, "tenant_id": tenant_id, "principal_id": principal_id,
            "purpose": purpose, "expires_at": expires, "invitation_code": token}


def bootstrap_admin(db, tenant_id, subject, display_name):
    with db.tx() as conn:
        lock_org(conn, db, tenant_id)
        if one(conn, "SELECT 1 FROM membership WHERE tenant_id = :t AND role = 'org_admin'", t=tenant_id):
            raise Conflict("an administrator has already been enrolled or invited", code="ADMIN_ALREADY_BOOTSTRAPPED")
        pid = organizations._member(conn, tenant_id, subject, display_name, "org_admin", active=False)
        invitation = new_invitation(conn, tenant_id, pid, "enroll", "operator")
        invitation["audit_receipt"] = record(conn, db, tenant_id, "operator", "organization.admin_invited",
                                             {"principal_id": pid, "invitation_id": invitation["invitation_id"]})
        return invitation


def invite_staff(ctx, subject, display_name, role):
    if role not in STAFF_ROLES:
        raise Invalid("staff role required")
    with ctx.db.tx() as conn:
        require_admin(conn, ctx)
        pid = organizations._member(conn, ctx.tenant_id, subject, display_name, role, active=False)
        invitation = new_invitation(conn, ctx.tenant_id, pid, "enroll", ctx.principal.ref())
        invitation["audit_receipt"] = record(conn, ctx.db, ctx.tenant_id, ctx.principal.ref(), "organization.member_invited",
                                             {"principal_id": pid, "role": role, "invitation_id": invitation["invitation_id"]},
                                             ctx.correlation_id)
        return invitation


def recover_member(conn, db, tenant_id, principal_id, actor, correlation_id=None, expect_unregistered=False):
    member = lock_member(conn, db, tenant_id, principal_id)
    if member["role"] not in STAFF_ROLES:
        raise NotFound("workspace staff member not found")
    subject = login_name(tenant_id, member["idp_subject"])
    keep_demonstration_people(conn, tenant_id, subject)
    registered = one(conn, "SELECT 1 FROM workspace_password WHERE tenant_id = :t AND principal_id = :p",
                     t=tenant_id, p=principal_id)
    if registered and expect_unregistered:
        raise Conflict("this person has joined since the page was read", code="ALREADY_JOINED")
    if registered and not member["active"]:
        raise Conflict("activate the member before issuing account recovery", code="MEMBER_INACTIVE")
    invitation = new_invitation(conn, tenant_id, principal_id, "reset" if registered else "enroll", actor)
    invitation["audit_receipt"] = record(conn, db, tenant_id, actor, "organization.credential_invited",
                                         {"principal_id": principal_id, "invitation_id": invitation["invitation_id"]},
                                         correlation_id)
    return {**invitation, "subject": subject, "role": member["role"]}


def operator_recover(db, tenant_id, principal_id):
    with db.tx() as conn:
        lock_org(conn, db, tenant_id)
        return recover_member(conn, db, tenant_id, principal_id, "operator")


def _redeemable(row):
    return row and row["accepted_at"] is None and row["revoked_at"] is None and clock.iso() < row["expires_at"]


def _task_expiry(conn, member):
    if member["task_scope_id"] is None:
        return None
    task = one(conn, """SELECT expires_at FROM task WHERE tenant_id = :t AND task_id = :k
                        AND assignee_principal_id = :p""",
               t=member["tenant_id"], k=member["task_scope_id"], p=member["principal_id"])
    if task is None or task["expires_at"] <= clock.iso():
        raise Unauthenticated("the evidence request has expired")
    return task["expires_at"]


def _browser_session(conn, member, old_browser_token):
    expires = clock.iso(clock.now() + timedelta(seconds=SESSION_SECONDS))
    task_expiry = _task_expiry(conn, member)
    if task_expiry:
        expires = min(expires, task_expiry)
    revoke_browser(conn, old_browser_token)
    token = sessions.issue_token(conn, prefix="web_", kind="session", tenant_id=member["tenant_id"],
                                 principal_id=member["principal_id"], expires_at=expires)
    return token, {"tenant_id": member["tenant_id"], "principal_id": member["principal_id"],
                   "expires_at": expires, "role": member["role"], "task_id": member["task_scope_id"]}


def accept(db, invitation_code, password, old_browser_token):
    digest = sessions.token_digest(invitation_code)
    with db.read() as conn:
        row = one(conn, "SELECT * FROM workspace_invitation WHERE token_hash = :h", h=digest)
    if not _redeemable(row):
        raise Unauthenticated("invitation is invalid, expired, or already used", code="INVITATION_UNAVAILABLE")
    salt = secrets.token_hex(16)
    hashed = digest_password(password, salt)
    with db.tx() as conn:
        lock_org(conn, db, row["tenant_id"])
        revoke_other_browser(conn, old_browser_token, row["tenant_id"], row["principal_id"])
        member = lock_member(conn, db, row["tenant_id"], row["principal_id"])
        current = one(conn, "SELECT * FROM workspace_invitation WHERE token_hash = :h" + db.for_update(), h=digest)
        if not _redeemable(current) or (current["purpose"] == "reset" and not member["active"]):
            raise Unauthenticated("invitation is invalid, expired, or already used", code="INVITATION_UNAVAILABLE")
        bind = {"t": row["tenant_id"], "p": row["principal_id"]}
        execute(conn, """INSERT INTO workspace_password (tenant_id, principal_id, salt, password_hash)
                        VALUES (:t,:p,:s,:h) ON CONFLICT (tenant_id, principal_id)
                        DO UPDATE SET salt = excluded.salt, password_hash = excluded.password_hash""",
                **bind, s=salt, h=hashed)
        execute(conn, "UPDATE membership SET active = 1 WHERE tenant_id = :t AND principal_id = :p", **bind)
        organizations._revoke(conn, row["tenant_id"], row["principal_id"])
        execute(conn, "UPDATE workspace_invitation SET accepted_at = :n WHERE invitation_id = :i",
                n=clock.iso(), i=row["invitation_id"])
        receipt = record(conn, db, row["tenant_id"], f"principal:{row['principal_id']}",
                         "organization.invitation_accepted", {"invitation_id": row["invitation_id"], "purpose": current["purpose"]})
        token, identity = _browser_session(conn, member, old_browser_token)
        return token, {**identity, "audit_receipt": receipt}


def login(db, tenant_id, subject, password, old_browser_token):
    with db.read() as conn:
        row = one(conn, """SELECT w.salt, w.password_hash, w.principal_id FROM workspace_password w
                            JOIN principal p ON p.principal_id = w.principal_id
                            WHERE w.tenant_id = :t AND p.idp_subject = :s""", t=tenant_id, s=subject_key(tenant_id, subject))
    candidate = digest_password(password, row["salt"] if row else "0" * 32)
    if row is None or not hmac.compare_digest(row["password_hash"], candidate):
        raise Unauthenticated("invalid workspace credentials")
    with db.tx() as conn:
        revoke_other_browser(conn, old_browser_token, tenant_id, row["principal_id"])
        member = lock_member(conn, db, tenant_id, row["principal_id"])
        current = one(conn, "SELECT password_hash FROM workspace_password WHERE tenant_id = :t AND principal_id = :p",
                      t=tenant_id, p=row["principal_id"])
        if not member["active"] or current is None or not hmac.compare_digest(current["password_hash"], candidate):
            raise Unauthenticated("invalid workspace credentials")
        return _browser_session(conn, member, old_browser_token)


def revoke_browser(conn, browser_token):
    if browser_token and browser_token.startswith("web_"):
        execute(conn, "UPDATE credential SET revoked = 1 WHERE token_hash = :h AND kind = 'session'",
                h=sessions.token_digest(browser_token))


def revoke_other_browser(conn, browser_token, tenant_id, principal_id):
    """Someone else's session in this browser is ended before this member is locked: their own change to this
    member holds that credential first. This member's own session waits for the membership, as every write does."""
    if not one(conn, "SELECT 1 FROM credential WHERE token_hash = :h AND tenant_id = :t AND principal_id = :p",
               h=sessions.token_digest(browser_token or ""), t=tenant_id, p=principal_id):
        revoke_browser(conn, browser_token)


def organization(ctx):
    authorize(ctx.principal, "organization.read")
    with ctx.db.read() as conn:
        return one(conn, "SELECT tenant_id, name, created_at FROM tenant WHERE tenant_id = :t", t=ctx.tenant_id)


def list_members(ctx, after, limit):
    authorize(ctx.principal, "organization.manage")
    with ctx.db.read() as conn:
        rows = all_rows(conn, """SELECT m.principal_id, p.display_name, p.idp_subject AS subject, m.role, m.active, m.task_scope_id,
                    EXISTS (SELECT 1 FROM workspace_password w WHERE w.tenant_id = m.tenant_id
                            AND w.principal_id = m.principal_id) AS registered
                    FROM membership m JOIN principal p ON p.principal_id = m.principal_id
                    WHERE m.tenant_id = :t AND p.kind = 'human' AND m.principal_id > :a
                    ORDER BY m.principal_id LIMIT :n""", t=ctx.tenant_id, a=after, n=limit + 1)
    next_after = rows[limit - 1]["principal_id"] if len(rows) > limit else None
    return {"items": [{**r, "subject": login_name(ctx.tenant_id, r["subject"]), "active": bool(r["active"]),
                       "registered": bool(r["registered"])} for r in rows[:limit]],
            "next_after": next_after}


def change_member(ctx, principal_id, role, active, revoke_sessions, expect_unregistered=False):
    from . import tasks

    with ctx.db.tx() as conn:
        require_admin(conn, ctx)
        member = lock_member(conn, ctx.db, ctx.tenant_id, principal_id)
        if active is False:
            tasks.lock_open_request_loans(conn, ctx, principal_id)
        # accept() takes the same organization lock, so nobody can join between this read and the change.
        if expect_unregistered and one(conn, "SELECT 1 FROM workspace_password WHERE tenant_id = :t AND principal_id = :p",
                                       t=ctx.tenant_id, p=principal_id):
            raise Conflict("this person has joined since the page was read", code="ALREADY_JOINED")
        if active is False:
            keep_demonstration_people(conn, ctx.tenant_id, login_name(ctx.tenant_id, member["idp_subject"]))
        if role is not None and (role not in STAFF_ROLES or member["role"] not in STAFF_ROLES):
            raise Invalid("counterparty role is fixed to the evidence request")
        target_role = role or member["role"]
        target_active = bool(member["active"]) if active is None else active
        if member["role"] == "org_admin" and member["active"] and (target_role != "org_admin" or not target_active):
            other = one(conn, """SELECT 1 FROM membership WHERE tenant_id = :t AND principal_id <> :p
                                AND role = 'org_admin' AND active = 1""", t=ctx.tenant_id, p=principal_id)
            if other is None:
                raise Conflict("organization requires an active administrator", code="LAST_ADMIN")
        changed = target_role != member["role"] or target_active != bool(member["active"])
        if changed and target_active and not member["active"] and not one(
                conn, "SELECT 1 FROM workspace_password WHERE tenant_id = :t AND principal_id = :p",
                t=ctx.tenant_id, p=principal_id):
            raise Conflict("member must accept enrollment before activation", code="ENROLLMENT_REQUIRED")
        execute(conn, "UPDATE membership SET role = :r, active = :a WHERE tenant_id = :t AND principal_id = :p",
                r=target_role, a=int(target_active), t=ctx.tenant_id, p=principal_id)
        if changed or revoke_sessions:
            organizations._revoke(conn, ctx.tenant_id, principal_id)
        if not target_active or changed:
            execute(conn, """UPDATE workspace_invitation SET revoked_at = :n WHERE tenant_id = :t AND principal_id = :p
                            AND accepted_at IS NULL AND revoked_at IS NULL""",
                    n=clock.iso(), t=ctx.tenant_id, p=principal_id)
        if not target_active and member["role"] in tasks.PEER_ROLES:
            tasks.close_open_requests(conn, ctx, principal_id)
        receipt = record(conn, ctx.db, ctx.tenant_id, ctx.principal.ref(), "organization.member_updated",
                         {"principal_id": principal_id, "role": target_role, "active": target_active,
                          "sessions_revoked": bool(changed or revoke_sessions)}, ctx.correlation_id)
        return {"principal_id": principal_id, "role": target_role, "active": target_active, "audit_receipt": receipt}


def invite_counterparty(ctx, loan_id, body, idem_key):
    """Create one existing domain task and one task-bound invitation in one transaction."""
    from ..canonical import DOMAIN_REQUEST, domain_hash
    from ..db import dumps
    from ..policy.firewall import TASK_KIND_ROLE, authorize_loan
    from . import idempotency, tasks

    authorize_loan(ctx.principal, "task.invite", loan_id)
    role = TASK_KIND_ROLE[body["kind"]]
    fee_key = body.get("fee_key")
    if (body["kind"] == "TITLE_FEE_REVISION") != (fee_key is not None):
        raise Invalid("a fee key is required only for a title fee revision", code="INVALID_TASK_FEE")
    digest = domain_hash(DOMAIN_REQUEST, {"route": "counterparty.invite", "loan_id": loan_id, "body": body})
    with ctx.db.tx() as conn:
        sessions.verify_workspace_credential(conn, ctx.principal, lock=True)
        previous = idempotency.lookup(conn, ctx, idem_key, digest)
        if previous:
            return previous[1]
        username = new_id("peer")
        pid = organizations._member(conn, ctx.tenant_id, username, body["display_name"], role)
        task = tasks.create_request(conn, ctx, loan_id, {
            "kind": body["kind"], "assignee_principal_id": pid, "expires_in_seconds": body["expires_in_seconds"],
            "finding_id": body.get("finding_id"), "instructions": body.get("instructions", ""),
            "origin": body.get("origin"),
        }, invited_fee_key=fee_key)
        execute(conn, """UPDATE membership SET active = 0, task_scope_id = :k, loan_scope_json = :s
                        WHERE tenant_id = :t AND principal_id = :p""",
                k=task["task_id"], s=dumps([]), t=ctx.tenant_id, p=pid)
        invitation = new_invitation(conn, ctx.tenant_id, pid, "task", ctx.principal.ref(), expires_at=task["expires_at"])
        envelope = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id,
                                event_type="task.access_invited", actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                                details={"task_id": task["task_id"], "invitation_id": invitation["invitation_id"], "role": role})
        invitation_code = invitation.pop("invitation_code")
        response = {**invitation, "task_id": task["task_id"], "login_subject": username,
                    "audit_receipt": audit.receipt(envelope)}
        idempotency.store(conn, ctx, idem_key, "counterparty.invite", digest, 201, response)
        return {**response, "invitation_code": invitation_code}
