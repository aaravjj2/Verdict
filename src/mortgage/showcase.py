"""Hosted synthetic showcase: one isolated guided demonstration per visitor.

Each visit is its own invite-only organization (the accepted workspace mode), created through the
ordinary services and seeded through the ordinary HTTP API by the demonstration seeder. Isolation is
therefore the product's own tenant scoping, not a second mechanism: the browser holds an HttpOnly
visit cookie, that cookie names exactly one tenant, and persona entry mints a normal workspace
session for a person of *that* tenant only.

No passphrase is published or stored. Each persona's passphrase is derived from VIEW_URL_SECRET and
the visit id, which is also why a showcase deployment must set that secret explicitly.

The public /agent/ page has no visit, so it reads one more organization, seeded the same way when the
server starts and replaced every few hours, before its requests lapse and its history grows. Nobody holds its
cookie: it can be read through /v1/public and never entered or changed.

Seeding takes several seconds, so a few organizations are seeded before anyone asks ("spares"). A spare is a
visit without a ``demo_session`` row; claiming it inserts that row, whose key lets only one visitor win.
"""
from __future__ import annotations

import hashlib
import hmac
import secrets
import threading
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import Connection
from sqlalchemy.exc import IntegrityError

from . import demo_workspace, organizations
from .db import Database, Settings, all_rows, clock, dumps, execute, insert, loads, new_id, one
from .errors import NotFound, Unauthenticated
from .logs import log
from .services import accounts, sessions

VISIT_COOKIE = "verdict_visit"
VISIT_TTL = timedelta(hours=8)
SEED_DEADLINE = timedelta(minutes=5)
FAILED_SHOWN = timedelta(seconds=30)
ORGANIZATION = demo_workspace.ORGANIZATION
PUBLIC_RETRY_SECONDS = 60
SPARES = 8  # a burst of visitors must not all wait for seeding on one processor
SPARE_LIFE = timedelta(hours=6)  # its dates and history should still look recent to whoever gets it; public cases too
SPARE_CHECK_SECONDS = 3
_SEEDING: set[str] = set()
_SEEDING_LOCK = threading.Lock()
_RENEWING: set[str] = set()
_RENEWING_LOCK = threading.Lock()


def _passphrase(settings: Settings, visit_id: str, key: str) -> str:
    """Server-only, deterministic, never stored: the visit id changes the credential for every visitor."""
    return hmac.new(settings.view_url_secret, f"showcase:{visit_id}:{key}".encode(), hashlib.sha256).hexdigest()[:40]


def _people(settings: Settings, visit_id: str) -> list[dict[str, Any]]:
    people = [{**persona, "passphrase": _passphrase(settings, visit_id, persona["key"])} for persona in demo_workspace.PERSONAS]
    people.append({**demo_workspace.COUNTERPARTY, "passphrase": _passphrase(settings, visit_id, "counterparty")})
    people.append({"key": "responder", "display_name": demo_workspace.COUNTERPARTY["display_name"] + " (binder desk)",
                   "passphrase": _passphrase(settings, visit_id, "responder")})
    return people


def seeder_pass(settings: Settings, visit_id: str) -> str:
    """Proves that a sign-in comes from this server's own seeder. Sent only to SHOWCASE_SEED_BASE."""
    return f"{visit_id}.{_passphrase(settings, visit_id, 'seeder')}"


def seeding_visit(settings: Settings, value: str | None) -> str | None:
    """The name the login limiter counts a seeder's sign-ins under, or None for everybody else.

    Every seeder signs in from the server's own address, so together they would use up that address's
    limit. Each visit is counted alone instead; the limit itself stays in force.
    """
    visit_id = (value or "").partition(".")[0]
    if not settings.showcase_mode or not visit_id \
            or not hmac.compare_digest(value.encode(), seeder_pass(settings, visit_id).encode()):
        return None
    return f"seeder:{visit_id}"


def find(db: Database, token: str | None) -> dict[str, Any] | None:
    if not token:
        return None
    with db.read() as conn:
        return one(conn, "SELECT * FROM showcase_visit WHERE token_hash = :h", h=sessions.token_digest(token))


def _new_organization_conn(conn: Connection, db: Database, settings: Settings, visit_id: str) -> dict[str, Any]:
    """An empty organization and the manifest the seeder needs to fill it."""
    tenant_id = organizations._initialize_conn(conn, ORGANIZATION)["tenant_id"]
    admin = accounts._bootstrap_admin_conn(conn, db, tenant_id, "admin", "Avery Administrator")
    return {"version": demo_workspace.MANIFEST_VERSION, "status": "preparing", "organization": ORGANIZATION,
            "tenant_id": tenant_id, "admin_invitation": admin["invitation_code"],
            "people": _people(settings, visit_id), "seeder": seeder_pass(settings, visit_id), "personas": [], "cases": []}


def _new_organization(db: Database, settings: Settings, visit_id: str) -> dict[str, Any]:
    """An empty organization and the manifest the seeder needs to fill it."""
    with db.tx() as conn:
        return _new_organization_conn(conn, db, settings, visit_id)


def _insert_visit(conn: Connection, visit_id: str, tenant_id: str, token: str, expires: datetime) -> None:
    insert(conn, "showcase_visit", {"visit_id": visit_id, "tenant_id": tenant_id, "token_hash": sessions.token_digest(token),
                                    "status": "preparing", "manifest_json": None, "error": None,
                                    "created_at": clock.iso(), "expires_at": clock.iso(expires)})


def _take_place(conn: Connection, visit_id: str, tenant_id: str, expires: datetime) -> None:
    """The same row type the sandbox uses: the worker retires it, and the per-tenant quotas apply."""
    insert(conn, "demo_session", {"session_id": visit_id, "tenant_id": tenant_id, "created_at": clock.iso(),
                                  "expires_at": clock.iso(expires)})


def create_visit(db: Database, settings: Settings, client: str) -> tuple[dict[str, Any], str]:
    """Admit a visitor with the sandbox limits and give them their own organization: a spare, or a new one."""
    token = "visit_" + secrets.token_urlsafe(32)
    claimed = _claim_spare(db, token, clock.now() + VISIT_TTL, settings=settings, client=client)
    if claimed is not None:
        return one_fresh(db, claimed), token
    visit_id = new_id("visit")
    # Keep admission, org creation, visit insert, and demo_session insert atomic so caps cannot race and refusals leave no rows.
    with db.tx() as conn:
        now = sessions.admit_session(db, settings, client, conn)
        expires = now + VISIT_TTL
        manifest = _new_organization_conn(conn, db, settings, visit_id)
        tenant_id = manifest["tenant_id"]
        _insert_visit(conn, visit_id, tenant_id, token, expires)
        _take_place(conn, visit_id, tenant_id, expires)
    _start_seed(db, settings, visit_id, manifest)
    return one_fresh(db, visit_id), token


def one_fresh(db: Database, visit_id: str) -> dict[str, Any]:
    with db.read() as conn:
        return one(conn, "SELECT * FROM showcase_visit WHERE visit_id = :v", v=visit_id)


def current_or_new(db: Database, settings: Settings, token: str | None, client: str) -> tuple[dict[str, Any], str | None]:
    """The visitor's own visit, or a new one. An abandoned or expired visit is replaced, never resumed.

    A failed one expires after FAILED_SHOWN, so a page that keeps asking cannot spend everybody's admissions."""
    visit = find(db, token)
    if visit is not None and clock.iso() < visit["expires_at"] and not _abandoned(visit):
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
    if persona_key == "approver":
        _renew_lapsed_correction(db, settings, visit, manifest)
    token, identity = accounts.login(db, visit["tenant_id"], persona["subject"],
                                     _passphrase(settings, visit["visit_id"], persona_key), old_browser_token)
    return token, {**identity, "lands_on": persona.get("lands_on")}


def _with_secrets(settings: Settings, visit_id: str, manifest: dict[str, Any]) -> dict[str, Any]:
    """A stored manifest plus what the seeder needs to sign in, which is derived and never stored."""
    people = [{**p, "passphrase": _passphrase(settings, visit_id, p["key"])} for p in manifest["personas"]]
    return {**manifest, "personas": people, "seeder": seeder_pass(settings, visit_id)}


def _correction_expiry(db: Database, visit: dict[str, Any], manifest: dict[str, Any]) -> str | None:
    """Only an undecided correction on an unchanged case can be renewed."""
    if visit["status"] != "ready" or clock.iso() >= visit["expires_at"]:
        return None
    loan_id = next((c["loan_id"] for c in manifest.get("cases", []) if c.get("stage") == "approval"), None)
    if loan_id is None:
        return None
    with db.read() as conn:
        latest = one(conn, """SELECT p.status, p.expires_at, p.expected_version, l.current_version
                              FROM proposal p JOIN loan l ON l.tenant_id = p.tenant_id AND l.loan_id = p.loan_id
                              WHERE p.tenant_id = :t AND p.loan_id = :l
                              ORDER BY p.created_at DESC LIMIT 1""",
                     t=visit["tenant_id"], l=loan_id)
    # The worker marks a lapsed correction EXPIRED within seconds, so most are no longer PENDING_REVIEW here.
    if latest and latest["status"] in ("PENDING_REVIEW", "EXPIRED") and latest["expected_version"] == latest["current_version"]:
        return latest["expires_at"]
    return None


def _renewal_needed(db: Database, visit: dict[str, Any], manifest: dict[str, Any]) -> bool:
    expires = _correction_expiry(db, visit, manifest)
    return expires is not None and expires < clock.iso()


def _renew(settings: Settings, visit_id: str, manifest: dict[str, Any]) -> None:
    base = settings.showcase_seed_base or "http://127.0.0.1:8000"
    try:
        demo_workspace.renew_lapsed_correction(base, settings.public_origin or base,
                                               _with_secrets(settings, visit_id, manifest), accounts.COOKIE)
    except Exception as error:  # entry and workspace reads still work; the approver sees that nothing is waiting
        log.warning("showcase correction was not renewed: %s", error)
    finally:
        with _RENEWING_LOCK:
            _RENEWING.discard(visit_id)


def _renew_lapsed_correction(db: Database, settings: Settings, visit: dict[str, Any], manifest: dict[str, Any]) -> None:
    """A visit outlives the one-hour approval window, so the approver would otherwise find nothing to decide."""
    if _renewal_needed(db, visit, manifest):
        _renew(settings, visit["visit_id"], manifest)


def renew_in_background(db: Database, settings: Settings, visit: dict[str, Any]) -> bool:
    """Start at most one background renewal for a ready, unexpired visit without slowing or failing the read."""
    visit_id = visit.get("visit_id")
    if not visit_id or visit["status"] != "ready" or clock.iso() >= visit["expires_at"]:
        return False
    try:
        manifest = loads(visit["manifest_json"] or "{}")
        if not _renewal_needed(db, visit, manifest):
            return False
        with _RENEWING_LOCK:
            if visit_id in _RENEWING:
                return False
            _RENEWING.add(visit_id)
        try:
            thread = threading.Thread(target=_renew, args=(settings, visit_id, manifest),
                                      name=f"showcase-renew-{visit_id}", daemon=True)
            thread.start()
        except Exception:
            with _RENEWING_LOCK:
                _RENEWING.discard(visit_id)
            raise
        return True
    except Exception as error:  # workspace reads must never fail because of renewal
        log.warning("showcase renewal was not started: %s", error)
        return False


def _public_prefix(settings: Settings) -> str:
    """Fixed per VIEW_URL_SECRET, so a new secret prepares new cases."""
    return "public_" + _passphrase(settings, "public", "cases")[:16]


def _public_period() -> int:
    return int(clock.now().timestamp() // SPARE_LIFE.total_seconds())


def public_visit_id(settings: Settings) -> str:
    """The set for the current period: every process names the same row, so only one of them seeds it."""
    return f"{_public_prefix(settings)}_{_public_period()}"


def public_manifest(conn: Connection, settings: Settings) -> dict[str, Any]:
    """The shared cases /agent/ may read: the newest set that is ready, so a set stays until the next one is. Empty before the first."""
    visit = one(conn, "SELECT manifest_json FROM showcase_visit WHERE visit_id LIKE :p AND status = 'ready' "
                      "ORDER BY created_at DESC LIMIT 1", p=_public_prefix(settings) + "%")
    return loads(visit["manifest_json"]) if visit else {}


def _retire_public_cases(db: Database, settings: Settings, current: str) -> None:
    """Sets other than the current one are over: the worker retires them like any visit."""
    with db.read() as conn:
        old = all_rows(conn, """SELECT visit_id, tenant_id FROM showcase_visit v WHERE v.visit_id LIKE :p AND v.visit_id <> :v
                                AND NOT EXISTS (SELECT 1 FROM demo_session d WHERE d.session_id = v.visit_id)""",
                       p=_public_prefix(settings) + "%", v=current)
    for visit in old:
        try:
            with db.tx() as conn:
                _take_place(conn, visit["visit_id"], visit["tenant_id"], clock.now())
        except IntegrityError:  # another process did it
            pass


def prepare_public_cases(db: Database, settings: Settings) -> str:
    """Seed the shared cases for this period, or renew their lapsed correction. Returns when to look again.

    Safe to run in several processes: the row's primary key lets one of them seed, and the others look again shortly.
    """
    visit_id = public_visit_id(settings)
    soon = clock.iso(clock.now() + timedelta(seconds=PUBLIC_RETRY_SECONDS))
    visit = one_fresh(db, visit_id)
    if visit is not None and visit["status"] == "ready":
        manifest = loads(visit["manifest_json"])
        _retire_public_cases(db, settings, visit_id)
        lapses = _correction_expiry(db, visit, manifest)
        if lapses and lapses < clock.iso():
            base = settings.showcase_seed_base or "http://127.0.0.1:8000"
            lapses = demo_workspace.renew_lapsed_correction(base, settings.public_origin or base,
                                                            _with_secrets(settings, visit_id, manifest), accounts.COOKIE)
        period_ends = clock.iso(datetime.fromtimestamp((_public_period() + 1) * SPARE_LIFE.total_seconds(), UTC))
        return min(lapses or period_ends, period_ends)
    if visit is not None:
        if visit["status"] == "preparing" and not _abandoned(visit):
            return soon
        with db.tx() as conn:
            if not execute(conn, "DELETE FROM showcase_visit WHERE visit_id = :v AND tenant_id = :t AND status <> 'ready'",
                           v=visit_id, t=visit["tenant_id"]):
                return soon  # it finished, or another process replaced it, in the meantime
            _take_place(conn, new_id("visit"), visit["tenant_id"], clock.now())  # already over: the worker retires it
    manifest = _new_organization(db, settings, visit_id)
    try:
        with db.tx() as conn:
            # The token is thrown away, so no browser can ever enter this organization.
            _insert_visit(conn, visit_id, manifest["tenant_id"], secrets.token_urlsafe(32), clock.now() + timedelta(days=3650))
    except IntegrityError:  # another process claimed it first
        return soon
    _seed(db, settings, visit_id, manifest)
    done = one_fresh(db, visit_id)
    if done["status"] != "ready":
        raise demo_workspace.SeedError(done["error"] or "seeding did not finish")
    return clock.iso()


def keep_public_cases(db: Database, settings: Settings, stop: threading.Event) -> None:
    """Runs beside the server for as long as it is up."""
    failures = 0
    while not stop.is_set():
        try:
            until = prepare_public_cases(db, settings)
            failures = 0
        except Exception as error:  # the visitors' own workspaces do not depend on this
            failures += 1
            log.warning("the public agent cases are not ready (attempt %d): %s", failures, error)
            until = clock.iso(clock.now() + timedelta(seconds=min(PUBLIC_RETRY_SECONDS * failures, 600)))
        while clock.iso() <= until and not stop.wait(15 + secrets.randbelow(15)):
            pass  # uneven waits, so two processes seldom renew the same correction


def _spares(db: Database) -> list[dict[str, Any]]:
    """Every prepared or preparing organization that no visitor has, oldest first."""
    with db.read() as conn:
        return all_rows(conn, """SELECT visit_id, tenant_id, status, created_at, expires_at
                                 FROM showcase_visit v WHERE v.visit_id LIKE 'spare%'
                                 AND NOT EXISTS (SELECT 1 FROM demo_session d WHERE d.session_id = v.visit_id)
                                 ORDER BY v.created_at""")


def _claim_spare(db: Database, token: str, expires: datetime, *,
                 settings: Settings | None = None, client: str | None = None) -> str | None:
    for spare in _spares(db):
        if spare["status"] != "ready" or clock.iso() >= spare["expires_at"]:
            continue
        try:
            with db.tx() as conn:
                visit_expires = (sessions.admit_session(db, settings, client, conn) + VISIT_TTL
                                 if settings is not None and client is not None else expires)
                _take_place(conn, spare["visit_id"], spare["tenant_id"], visit_expires)
                execute(conn, "UPDATE showcase_visit SET token_hash = :h, expires_at = :x WHERE visit_id = :v",
                        h=sessions.token_digest(token), x=clock.iso(visit_expires), v=spare["visit_id"])
            return spare["visit_id"]
        except IntegrityError:  # another visitor took it first; rolls back any admission hit in this tx
            continue
    return None


def top_up_spares(db: Database, settings: Settings) -> bool:
    """Retire spares nobody should get any more, then prepare at most one. True when it prepared one."""
    usable = 0
    for spare in _spares(db):
        if spare["status"] != "failed" and clock.iso() < spare["expires_at"] and not _abandoned(spare):
            usable += 1
            continue
        try:
            with db.tx() as conn:  # a place that is already over: the worker retires it like any other
                _take_place(conn, spare["visit_id"], spare["tenant_id"], clock.now())
        except IntegrityError:  # claimed or retired by another process
            pass
    if usable >= SPARES or _SEEDING:  # a visitor who is waiting comes first
        return False
    visit_id = new_id("spare")
    manifest = _new_organization(db, settings, visit_id)
    with db.tx() as conn:
        # The token is thrown away; the visitor who claims this organization gets a new one.
        _insert_visit(conn, visit_id, manifest["tenant_id"], secrets.token_urlsafe(32), clock.now() + SPARE_LIFE)
    _seed(db, settings, visit_id, manifest)
    done = one_fresh(db, visit_id)
    if done["status"] != "ready":
        raise demo_workspace.SeedError(done["error"] or "seeding did not finish")
    return True


def keep_spares(db: Database, settings: Settings, stop: threading.Event) -> None:
    """Runs beside the server for as long as it is up. Without it every visitor simply waits for the seeding."""
    failures = 0
    while not stop.wait(SPARE_CHECK_SECONDS + min(PUBLIC_RETRY_SECONDS * failures, 600)):
        try:
            with db.read() as conn:
                if not public_manifest(conn, settings):
                    continue  # the cases the public agent reads come first
            top_up_spares(db, settings)
            failures = 0
        except Exception as error:
            failures += 1
            log.warning("no spare workspace was prepared (attempt %d): %s", failures, error)


def set_visit_cookie(response, token: str, settings: Settings) -> None:
    response.set_cookie(VISIT_COOKIE, token, max_age=int(VISIT_TTL.total_seconds()), httponly=True,
                        samesite="strict", secure=(settings.public_origin or "").startswith("https://"), path="/")


def _store(db: Database, visit_id: str, status: str, manifest: dict[str, Any] | None, error: str | None) -> None:
    with db.tx() as conn:
        execute(conn, "UPDATE showcase_visit SET status = :s, manifest_json = :m, error = :e "
                      "WHERE visit_id = :v AND status = 'preparing'",
                s=status, m=dumps(manifest) if manifest is not None else None, e=error, v=visit_id)
        if status == "failed":
            execute(conn, "UPDATE showcase_visit SET expires_at = :x WHERE visit_id = :v AND status = 'failed'",
                    x=clock.iso(clock.now() + FAILED_SHOWN), v=visit_id)
            # Its place is free again at once.
            execute(conn, "UPDATE demo_session SET expires_at = :n WHERE session_id = :v", n=clock.iso(), v=visit_id)


def _start_seed(db: Database, settings: Settings, visit_id: str, manifest: dict[str, Any]) -> None:
    with _SEEDING_LOCK:
        if visit_id in _SEEDING:
            return
        _SEEDING.add(visit_id)
    thread = threading.Thread(target=_seed, args=(db, settings, visit_id, manifest), name=f"showcase-{visit_id}", daemon=True)
    thread.start()


def _seed(db: Database, settings: Settings, visit_id: str, manifest: dict[str, Any]) -> None:
    """Seed one visitor's organization over the API, exactly as the local demonstration does."""
    base = settings.showcase_seed_base or "http://127.0.0.1:8000"
    origin = settings.public_origin or base
    try:
        ready = demo_workspace.seed_workspace_http(base, origin, manifest, cookie_name=accounts.COOKIE)
        personas = [{key: value for key, value in persona.items() if key != "passphrase"}
                    for persona in ready.get("personas", [])]
        _store(db, visit_id, "ready", {"version": demo_workspace.MANIFEST_VERSION, "hosted": True, "status": "ready",
                                       "organization": ORGANIZATION, "tenant_id": manifest["tenant_id"],
                                       "personas": personas, "cases": ready.get("cases", [])}, None)
    except Exception as error:  # a broken visit is replaced by the next request, never shared
        _store(db, visit_id, "failed", None, str(error)[:300])
    finally:
        with _SEEDING_LOCK:
            _SEEDING.discard(visit_id)
