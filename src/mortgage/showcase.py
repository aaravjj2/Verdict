"""Hosted synthetic showcase: one isolated guided demonstration per visitor.

Each visit is its own invite-only organization (the accepted workspace mode), created through the
ordinary services and seeded through the ordinary HTTP API by the demonstration seeder. Isolation is
therefore the product's own tenant scoping, not a second mechanism: the browser holds an HttpOnly
visit cookie, that cookie names exactly one tenant, and persona entry mints a normal workspace
session for a person of *that* tenant only.

No passphrase is published or stored. Each persona's passphrase is derived from VIEW_URL_SECRET and
the visit id, which is also why a showcase deployment must set that secret explicitly.
"""
from __future__ import annotations

import hashlib
import hmac
import secrets
import threading
from datetime import timedelta
from typing import Any

from sqlalchemy import Connection

from . import demo_workspace, organizations
from .db import Database, Settings, clock, dumps, execute, insert, loads, new_id, one
from .errors import NotFound, Unauthenticated
from .services import accounts, sessions

VISIT_COOKIE = "verdict_visit"
VISIT_TTL = timedelta(hours=8)
SEED_DEADLINE = timedelta(minutes=5)
ORGANIZATION = demo_workspace.ORGANIZATION
_SEEDING: set[str] = set()
_SEEDING_LOCK = threading.Lock()


def _passphrase(settings: Settings, visit_id: str, key: str) -> str:
    """Server-only, deterministic, never stored: the visit id changes the credential for every visitor."""
    return hmac.new(settings.view_url_secret, f"showcase:{visit_id}:{key}".encode(), hashlib.sha256).hexdigest()[:40]


def _people(settings: Settings, visit_id: str) -> list[dict[str, Any]]:
    people = [{**persona, "passphrase": _passphrase(settings, visit_id, persona["key"])} for persona in demo_workspace.PERSONAS]
    people.append({**demo_workspace.COUNTERPARTY, "passphrase": _passphrase(settings, visit_id, "counterparty")})
    people.append({"key": "responder", "display_name": demo_workspace.COUNTERPARTY["display_name"] + " (binder desk)",
                   "passphrase": _passphrase(settings, visit_id, "responder")})
    return people


def find(db: Database, token: str | None) -> dict[str, Any] | None:
    if not token:
        return None
    with db.read() as conn:
        return one(conn, "SELECT * FROM showcase_visit WHERE token_hash = :h", h=sessions.token_digest(token))


def create_visit(db: Database, settings: Settings, client: str) -> tuple[dict[str, Any], str]:
    """Admit a visitor with the sandbox limits, give them their own organization, and start seeding."""
    sessions.admit_session(db, settings, client)
    token = "visit_" + secrets.token_urlsafe(32)
    visit_id = new_id("visit")
    organization = organizations.initialize(db, ORGANIZATION)
    tenant_id = organization["tenant_id"]
    admin = accounts.bootstrap_admin(db, tenant_id, "admin", "Avery Administrator")
    manifest = {"version": demo_workspace.MANIFEST_VERSION, "status": "preparing", "organization": ORGANIZATION,
                "tenant_id": tenant_id, "admin_invitation": admin["invitation_code"],
                "people": _people(settings, visit_id), "personas": [], "cases": []}
    expires = clock.iso(clock.now() + VISIT_TTL)
    with db.tx() as conn:
        insert(conn, "showcase_visit", {"visit_id": visit_id, "tenant_id": tenant_id, "token_hash": sessions.token_digest(token),
                                        "status": "preparing", "manifest_json": None, "error": None,
                                        "created_at": clock.iso(), "expires_at": expires})
        # The same row type the sandbox uses: the worker retires it, and the per-tenant quotas apply.
        insert(conn, "demo_session", {"session_id": visit_id, "tenant_id": tenant_id, "created_at": clock.iso(),
                                      "expires_at": expires})
    _start_seed(db, settings, visit_id, manifest)
    return one_fresh(db, visit_id), token


def one_fresh(db: Database, visit_id: str) -> dict[str, Any]:
    with db.read() as conn:
        return one(conn, "SELECT * FROM showcase_visit WHERE visit_id = :v", v=visit_id)


def current_or_new(db: Database, settings: Settings, token: str | None, client: str) -> tuple[dict[str, Any], str | None]:
    """The visitor's own visit, or a new one. A failed, abandoned or expired visit is replaced, never resumed."""
    visit = find(db, token)
    if visit is not None and visit["status"] != "failed" and clock.iso() < visit["expires_at"] \
            and not _abandoned(visit):
        return visit, None
    return create_visit(db, settings, client)


def _abandoned(visit: dict[str, Any]) -> bool:
    """A visit that never finished seeding (process restart, missing worker) is replaced by a fresh one."""
    if visit["status"] != "preparing":
        return False
    try:
        created = clock.parse(visit["created_at"])
    except (KeyError, TypeError, ValueError):
        return True
    return clock.now() - created > SEED_DEADLINE


def public_view(visit: dict[str, Any]) -> dict[str, Any]:
    manifest = loads(visit["manifest_json"]) if visit.get("manifest_json") else {}
    return {"synthetic": True, "hosted": True, "status": visit["status"], "error": visit["error"],
            "organization": manifest.get("organization") or ORGANIZATION, "tenant_id": visit["tenant_id"],
            "personas": manifest.get("personas", []), "cases": manifest.get("cases", [])}


def enter(db: Database, settings: Settings, visit: dict[str, Any], persona_key: str,
          old_browser_token: str | None) -> tuple[str, dict[str, Any]]:
    """Sign this browser in as one person of this visitor's own tenant."""
    if visit["status"] != "ready":
        raise NotFound("the demonstration is still being prepared")
    if clock.iso() >= visit["expires_at"]:
        raise Unauthenticated("this demonstration visit has expired")
    manifest = loads(visit["manifest_json"] or "{}")
    persona = next((item for item in manifest.get("personas", []) if item.get("key") == persona_key), None)
    if persona is None:
        raise NotFound("unknown demonstration persona")
    token, identity = accounts.login(db, visit["tenant_id"], persona["subject"],
                                     _passphrase(settings, visit["visit_id"], persona_key), old_browser_token)
    return token, {**identity, "lands_on": persona.get("lands_on")}


def set_visit_cookie(response, token: str, settings: Settings) -> None:
    response.set_cookie(VISIT_COOKIE, token, max_age=int(VISIT_TTL.total_seconds()), httponly=True,
                        samesite="strict", secure=(settings.public_origin or "").startswith("https://"), path="/")


def _store(db: Database, visit_id: str, status: str, manifest: dict[str, Any] | None, error: str | None) -> None:
    with db.tx() as conn:
        execute(conn, "UPDATE showcase_visit SET status = :s, manifest_json = :m, error = :e "
                      "WHERE visit_id = :v AND status = 'preparing'",
                s=status, m=dumps(manifest) if manifest is not None else None, e=error, v=visit_id)


def _start_seed(db: Database, settings: Settings, visit_id: str, manifest: dict[str, Any]) -> None:
    with _SEEDING_LOCK:
        if visit_id in _SEEDING:
            return
        _SEEDING.add(visit_id)
    thread = threading.Thread(target=_seed, args=(settings, visit_id, manifest), name=f"showcase-{visit_id}", daemon=True)
    thread.start()


def _seed(settings: Settings, visit_id: str, manifest: dict[str, Any]) -> None:
    """Seed one visitor's organization over the API, exactly as the local demonstration does."""
    base = settings.showcase_seed_base or "http://127.0.0.1:8000"
    origin = settings.public_origin or base
    database = Database(settings.database_url)
    try:
        ready = demo_workspace.seed_workspace_http(base, origin, manifest, cookie_name=accounts.COOKIE)
        personas = [{key: value for key, value in persona.items() if key != "passphrase"}
                    for persona in ready.get("personas", [])]
        _store(database, visit_id, "ready", {"version": demo_workspace.MANIFEST_VERSION, "hosted": True, "status": "ready",
                                             "organization": ORGANIZATION, "tenant_id": manifest["tenant_id"],
                                             "personas": personas, "cases": ready.get("cases", [])}, None)
    except Exception as error:  # a broken visit is replaced by the next request, never shared
        _store(database, visit_id, "failed", None, str(error)[:300])
    finally:
        database.engine.dispose()
        with _SEEDING_LOCK:
            _SEEDING.discard(visit_id)