"""HTTP endpoints for invite-only onboarding and same-origin browser sessions."""
from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, Header, Query, Request, Response
from fastapi.security import APIKeyCookie
from pydantic import Field, SecretStr

from .. import showcase
from ..contracts import AuditReceipt, EvidenceRequestOrigin, Strict
from ..db import Database, clock
from ..errors import Forbidden, Invalid, Unauthenticated
from ..services import accounts, sessions, tasks
from ..services.loans import Ctx

browser_cookie = APIKeyCookie(
    name=accounts.COOKIE, scheme_name="VerdictWorkspaceCookie", auto_error=False,
    description="Same-origin HTTP-only workspace cookie. Writes require Origin and X-Verdict-Request: 1.",
)
Role = Literal["org_admin", "closer", "approver", "auditor"]
Subject = Annotated[str, Field(pattern=r"^[A-Za-z0-9._@-]{1,100}$")]
Passphrase = Annotated[SecretStr, Field(min_length=15, max_length=128)]


class StaffInvite(Strict):
    subject: Subject
    display_name: str = Field(min_length=1, max_length=100)
    role: Role


class InvitationAccept(Strict):
    invitation_code: str = Field(pattern=r"^invite_[A-Za-z0-9_-]{43}$")
    passphrase: Passphrase


class Login(Strict):
    tenant_id: str = Field(min_length=1, max_length=80)
    subject: Subject
    passphrase: Passphrase


class ShowcaseEntry(Strict):
    """Which of this visit's own synthetic personas the browser asks to become."""

    persona: str = Field(pattern=r"^[a-z][a-z0-9_]{1,31}$")


class SessionView(Strict):
    tenant_id: str
    principal_id: str
    role: str
    expires_at: str
    task_id: str | None
    audit_receipt: AuditReceipt | None = None


class MemberChange(Strict):
    role: Role | None = None
    active: bool | None = None
    revoke_sessions: bool = False
    expect_unregistered: bool = False  # the page showed someone who has not joined; refuse if they have since


class MemberReset(Strict):
    expect_unregistered: bool = False  # as for MemberChange


class CounterpartyInvite(Strict):
    display_name: str = Field(min_length=1, max_length=100)
    kind: Literal["INSURANCE_BINDER", "TITLE_FEE_REVISION"]
    expires_in_seconds: int = Field(default=72 * 3600, ge=60, le=14 * 24 * 3600)
    finding_id: str | None = Field(default=None, max_length=80)
    fee_key: str | None = Field(default=None, min_length=1, max_length=100)
    instructions: str = Field(default="", max_length=1000)
    origin: EvidenceRequestOrigin | None = None


class CounterpartyInvitation(Strict):
    invitation_id: str
    tenant_id: str
    principal_id: str
    purpose: Literal["task"]
    expires_at: str
    task_id: str
    login_subject: str
    invitation_code: str | None = None
    idempotent_replay: bool | None = None
    audit_receipt: AuditReceipt


class OrganizationView(Strict):
    tenant_id: str
    name: str
    created_at: str


class InvitationView(Strict):
    invitation_id: str
    tenant_id: str
    principal_id: str
    purpose: Literal["enroll", "reset", "task"]
    expires_at: str
    invitation_code: str
    audit_receipt: AuditReceipt


class RecoveryInvitationView(InvitationView):
    subject: str
    role: str


class Member(Strict):
    principal_id: str
    display_name: str
    subject: str
    role: str
    active: bool
    registered: bool
    task_scope_id: str | None


class MemberPage(Strict):
    items: list[Member]
    next_after: str | None


def browser_origin(request: Request) -> str:
    """The origin the browser addresses: PUBLIC_ORIGIN when configured, because a TLS proxy in front
    rewrites scheme and host before the request reaches this process; otherwise the request's own."""
    settings = getattr(getattr(request.app.state, "cp", None), "settings", None)
    return getattr(settings, "public_origin", None) or f"{request.url.scheme}://{request.url.netloc}"


def guard_browser_write(request: Request):
    base = browser_origin(request)
    parts = urlsplit(base)
    local = parts.hostname in ("127.0.0.1", "::1", "localhost")
    if (request.headers.get("origin") != base or request.headers.get("x-verdict-request") != "1"
            or (parts.scheme != "https" and not local)):
        raise Forbidden("same-origin browser request required", code="BROWSER_ORIGIN_REQUIRED")


def browser_identity(db: Database, request: Request):
    token = request.cookies.get(accounts.COOKIE)
    if token:
        with db.read() as conn:
            try:
                return sessions.resolve_token(conn, token, demo_mode=False)
            except Unauthenticated:
                return None  # An expired cookie must not prevent a fresh sign-in.


def guard_account_selection(db: Database, request: Request) -> None:
    """Only a browser may choose a demo identity. A counterparty must sign out first."""
    if "authorization" in request.headers:
        raise Forbidden("Use a browser session to sign in.")
    current = browser_identity(db, request)
    if current and (current.role in tasks.PEER_ROLES or current.task_scope_id):
        raise Forbidden("Sign out of this evidence request before choosing an account.", code="SIGN_OUT_REQUIRED")


def _cookie_response(request, response, result):
    token, identity = result
    remaining = max(0, int((datetime.fromisoformat(identity["expires_at"]) - clock.now()).total_seconds()))
    response.set_cookie(accounts.COOKIE, token, max_age=remaining, httponly=True, samesite="strict",
                        secure=urlsplit(browser_origin(request)).scheme == "https", path="/")
    response.headers["Cache-Control"] = "no-store"
    return identity


def cookie_identity(request: Request, response: Response, result):
    """Set the ordinary workspace session cookie for a server-minted session (showcase entry)."""
    return _cookie_response(request, response, result)


def router(db: Database, context):
    routes = APIRouter(prefix="/v1", tags=["organization and session"])

    def auth_attempt(request: Request):
        guard_browser_write(request)
        guard_account_selection(db, request)
        seeding = showcase.seeding_visit(request.app.state.cp.settings, request.headers.get("X-Verdict-Seeder"))
        accounts.admit_authentication(db, seeding or (request.client.host if request.client else "unknown"))

    @routes.get("/session/status")
    def session_status(request: Request) -> dict[str, bool]:
        """Check for a live browser cookie without exposing identity or issuing a session."""
        return {"signed_in": browser_identity(db, request) is not None}

    @routes.post("/session/login", response_model=SessionView, response_model_exclude_unset=True)
    def login(body: Login, request: Request, response: Response):
        """Sign in to the explicitly selected organization and replace this browser's previous session."""
        auth_attempt(request)
        return _cookie_response(request, response, accounts.login(
            db, body.tenant_id, body.subject, body.passphrase.get_secret_value(), request.cookies.get(accounts.COOKIE)))

    @routes.post("/session/logout", status_code=204)
    def logout(request: Request):
        guard_browser_write(request)
        with db.tx() as conn:
            accounts.revoke_browser(conn, request.cookies.get(accounts.COOKIE))
        response = Response(status_code=204, headers={"Cache-Control": "no-store"})
        response.delete_cookie(accounts.COOKIE, path="/", secure=urlsplit(browser_origin(request)).scheme == "https",
                               httponly=True, samesite="strict")
        return response

    @routes.post("/invitations/accept", response_model=SessionView, response_model_exclude_unset=True)
    def accept(body: InvitationAccept, request: Request, response: Response):
        auth_attempt(request)
        return _cookie_response(request, response, accounts.accept(
            db, body.invitation_code, body.passphrase.get_secret_value(), request.cookies.get(accounts.COOKIE)))

    @routes.post("/loans/{loan_id}/counterparty-invitations", status_code=201, response_model=CounterpartyInvitation,
                 response_model_exclude_unset=True)
    def counterparty(loan_id: str, body: CounterpartyInvite, response: Response,
                     key: str = Header(alias="Idempotency-Key", min_length=1, max_length=200), c: Ctx = Depends(context)):
        """Issue a one-use handoff code for one permitted evidence request."""
        response.headers["Cache-Control"] = "no-store"
        return accounts.invite_counterparty(c, loan_id, body.model_dump(), key)

    @routes.get("/organization", response_model=OrganizationView)
    def organization(c: Ctx = Depends(context)):
        return accounts.organization(c)

    @routes.get("/organization/members", response_model=MemberPage)
    def members(after: str = Query(default="", max_length=80), limit: int = Query(default=25, ge=1, le=100),
                c: Ctx = Depends(context)):
        return accounts.list_members(c, after, limit)

    @routes.post("/organization/invitations", status_code=201, response_model=InvitationView)
    def invite(body: StaffInvite, response: Response, c: Ctx = Depends(context)):
        response.headers["Cache-Control"] = "no-store"
        return accounts.invite_staff(c, body.subject, body.display_name, body.role)

    @routes.post("/organization/members/{principal_id}/reset", status_code=201, response_model=RecoveryInvitationView)
    def reset(principal_id: str, response: Response, body: MemberReset | None = None, c: Ctx = Depends(context)):
        response.headers["Cache-Control"] = "no-store"
        with c.db.tx() as conn:
            accounts.require_admin(conn, c)
            return accounts.recover_member(conn, c.db, c.tenant_id, principal_id, c.principal.ref(), c.correlation_id,
                                           bool(body and body.expect_unregistered))

    @routes.patch("/organization/members/{principal_id}")
    def change(principal_id: str, body: MemberChange, c: Ctx = Depends(context)):
        if body.role is None and body.active is None and not body.revoke_sessions:
            raise Invalid("supply a role, activation change, or session revocation")
        return accounts.change_member(c, principal_id, body.role, body.active, body.revoke_sessions,
                                      body.expect_unregistered)

    return routes
