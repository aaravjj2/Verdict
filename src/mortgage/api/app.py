"""HTTP API (FastAPI). The server is authoritative; the browser only renders
server-derived capabilities. Run: uv run uvicorn mortgage.api.app:app --host 127.0.0.1 --port 8000
"""

from __future__ import annotations

import asyncio
import base64
import json
import re
import threading
import time
from contextlib import asynccontextmanager
from datetime import timedelta
from typing import Any

from fastapi import Depends, FastAPI, Header, Path, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse, Response, StreamingResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from .. import gateway
from ..canonical import sha256_bytes
from ..config import ConfigError, check_frontend_home, describe, inline_script_hashes, page_policy
from ..contracts import (
    DECIMAL_RATE_PATTERN,
    MAX_MINOR,
    ArtifactEvidence,
    ArtifactReceipt,
    AuditPage,
    AuditVerification,
    CorrectionPreview,
    DecisionReceipt,
    EvaluationRecord,
    ProposalRecord,
    ArtifactUpload,
    AssistanceCaseRequest,
    CallbackRequest,
    CaseReviewRequest,
    ClosingConfirmedEvent,
    ConsentGrantRequest,
    ConsentRevokeRequest,
    DecisionRequest,
    DashboardRecord,
    DemoRunRequest,
    ErrorEnvelope,
    LoanReadiness,
    EvaluationRequest,
    HardshipReportRequest,
    OutreachDraftRequest,
    ProposalRequest,
    PortfolioPage,
    QueuePage,
    SimulateConfirmationRequest,
    SubmissionReceipt,
    SubmissionRequest,
    TaskAccessRevocation,
    TaskAccessRevoke,
    TaskRequest,
    WorkspaceIdentity,
    ScenarioRequest,
)
from ..db import ROOT, Database, Settings, all_rows, clock, dumps, execute, loads, new_id, one
from ..errors import (
    DomainError,
    Forbidden,
    Invalid,
    NotFound,
    RateLimited,
    Unauthenticated,
)
from ..logs import configure_logging, log
from ..metrics import metrics
from ..policy import rule_pack
from ..policy.firewall import Principal, authorize, authorize_loan, role_allows
from ..seed import bootstrap, seed_run
from ..services import artifacts, audit, boarding, events, proposals, queries, scenarios, servicing, sessions, tasks, transaction
from ..services.evaluations import get_evaluation, run_evaluation
from ..services.loans import Ctx, get_loan_row, lock_loan
from ..services.standard_disclosure import ExtractionStatus
from . import accounts as account_routes
from .accounts import ShowcaseEntry, cookie_identity
from . import agents as agent_routes
from . import loans as loan_routes
from . import model_relay as model_relay_routes
from . import public_site

CORR_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
MAX_EVENT_CURSOR = 2_147_483_647
MAX_NAME, MAX_TEXT = 200, 4000  # transaction workspace: names and references, free text
MAX_AUDITED_VALUE = 500  # longest document value, in characters, that a correction may set or the audit will quote
# Files other agent sites fetch to discover and run a published network (agentic-web "Static hosting").
STATIC_ASSET_RE = re.compile(r"^/(?!v1/).*\.(?:js|mjs|css|woff2|svg|png|jpg|webp|mp4|typeface\.json)$")
PUBLIC_AGENT_FILE_RE = re.compile(r"(/agent-manifest\.json|\.network\.json|/links\.json|/agent-mcp\.json|"
                                  r"/\.well-known/nsdeploy\.json|/\.well-known/nsdeploy-agent\.json)$")
SANDBOX_WORKER_CSP = "default-src 'none'; script-src blob:; connect-src 'none'; worker-src 'none'"
# Everything else an agent does goes through invocations, where capabilities, steps and records are enforced.
RUN_TOKEN_ROUTES = frozenset({"/v1/me", "/v1/capabilities", "/v1/agent-runs/{run_id}", "/v1/agent-runs/{run_id}/invocations",
                              "/v1/agent-runs/{run_id}/transitions", "/v1/agent-runs/{run_id}/cancel", "/v1/agent-runs/{run_id}/model-contract",
                              "/v1/agent-runs/{run_id}/automation"})


PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=()"


def request_host(raw: str) -> str:
    """The host part of a Host header: `example.com:443` -> example.com, `[::1]:8010` -> ::1."""
    match = re.fullmatch(r"(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::([0-9]{1,5}))?", raw.lower())
    if not match or (match[2] and int(match[2]) > 65535):
        return ""
    return match[1].strip("[]")


class ForwardedClient:
    """Take the visitor's address from the last X-Forwarded-For entry, the one our own proxy added.

    With --forwarded-allow-ips '*' uvicorn takes the first entry, which the visitor writes, so every
    per-address limit could be stepped around. One proxy in front is assumed (Cloud Run, Vercel, Caddy).
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            lines = [value for key, value in scope["headers"] if key == b"x-forwarded-for"]
            last = lines[-1].decode("latin-1").rsplit(",", 1)[-1].strip() if lines else ""
            if last:
                scope["client"] = (last, 0)  # in place: the access log reads this same scope
        await self.app(scope, receive, send)


class EdgeHeaders:
    """Outermost ASGI layer.

    Rejects requests whose Host is not a trusted host (DNS-rebinding and host-header attacks).
    Strips all browser cookies except the exact workspace session cookie on workspace API routes.
    Model-provider cookies must never reach a route, a log or a stored record. Adds the public CORS header to
    published agent files only, the sandbox CSP to the runtime's worker script, and the page CSP,
    HSTS, Referrer-Policy and Permissions-Policy to everything else.
    """

    def __init__(self, app, settings: Settings | None = None, script_hashes: tuple[str, ...] = ()):
        self.app = app
        self.settings = settings
        self.hosts = {h.lower().strip("[]") for h in settings.effective_trusted_hosts} if settings else None
        self.script_hashes = script_hashes

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return
        caller, scope = scope, dict(scope)
        hosts = [v.decode("latin-1") for k, v in scope.get("headers", []) if k.lower() == b"host"]
        if self.hosts is not None and (len(hosts) != 1 or request_host(hosts[0]) not in self.hosts):
            if scope["type"] == "http":
                await JSONResponse({"code": "UNTRUSTED_HOST", "message": "this host is not served here", "details": {}},
                                   status_code=421)(scope, receive, send)
            return
        original_headers = scope.get("headers", [])
        scope["headers"] = [(k, v) for k, v in original_headers if k.lower() != b"cookie"]
        path = scope.get("path", "")
        public_api = scope["type"] == "http" and public_site.is_public_path(path)
        if public_api and scope.get("method") == "OPTIONS":
            await Response(
                status_code=204,
                headers={
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "GET, POST",
                    "Access-Control-Allow-Headers": "Content-Type",
                    "Cache-Control": "no-store",
                    "X-Content-Type-Options": "nosniff",
                },
            )(scope, receive, send)
            return
        if self.settings and not self.settings.demo_mode and scope["type"] == "http" and path.startswith("/v1/") and not public_api:
            # Exactly the workspace session cookie, plus (in the hosted showcase) the visit cookie that
            # names the visitor's own tenant. Any other cookie is dropped before it reaches a route.
            allowed = [(account_routes.accounts.COOKIE, rb"web_[A-Za-z0-9_-]{43}")]
            if self.settings.showcase_mode:
                allowed.append(("verdict_visit", rb"visit_[A-Za-z0-9_-]{43}"))
            for name, pattern in allowed:
                cookie_name = name.encode() + b"="
                candidates = [part.strip() for key, value in original_headers if key.lower() == b"cookie"
                              for part in value.split(b";") if part.strip().startswith(cookie_name)]
                if len(candidates) == 1 and re.fullmatch(pattern, candidates[0][len(cookie_name):]):
                    scope["headers"].append((b"cookie", candidates[0]))
        public = public_api or (not path.startswith("/v1/") and PUBLIC_AGENT_FILE_RE.search(path))
        worker = path.endswith("/runtime/sandbox-worker.js")
        s = self.settings

        async def edge_send(message):
            if message["type"] == "http.response.start":
                caller["route"] = scope.get("route")  # the request log sits outside and sees only its own scope
                headers = [(k, v) for k, v in message.get("headers", [])
                           if not (public and k.lower() == b"access-control-allow-origin")]
                if public:
                    headers.append((b"access-control-allow-origin", b"*"))
                if worker:
                    headers.append((b"content-security-policy", SANDBOX_WORKER_CSP.encode()))
                if s is not None:
                    headers.append((b"referrer-policy", b"no-referrer"))
                    headers.append((b"permissions-policy", PERMISSIONS_POLICY.encode()))
                    if not s.demo_mode and path.startswith("/v1/") and not any(k.lower() == b"cache-control" for k, _ in headers):
                        headers.append((b"cache-control", b"no-store"))
                    if s.hsts:
                        headers.append((b"strict-transport-security", b"max-age=31536000"))
                    ctype = next((v for k, v in headers if k.lower() == b"content-type"), b"")
                    if s.csp_mode != "off" and ctype.startswith(b"text/html") and path not in ("/docs", "/docs/oauth2-redirect", "/redoc"):
                        name = b"content-security-policy" if s.csp_mode == "enforce" else b"content-security-policy-report-only"
                        headers.append((name, page_policy(s, path, self.script_hashes).encode()))
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, edge_send)


class State:
    db: Database
    settings: Settings
    store: artifacts.ObjectStore


def _audited(value: Any) -> Any:
    """A document value as the audit quotes it; one too long (or not a single value) is named by its digest."""
    if (value is None or type(value) in (str, int, bool)) and len(str(value)) <= MAX_AUDITED_VALUE:
        return value
    return {"omitted_sha256": sha256_bytes(dumps(value).encode())}


def create_app(settings: Settings | None = None, db: Database | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    home_errors: list[str] = []
    check_frontend_home(settings.frontend_home, home_errors)
    if home_errors:
        raise ConfigError(home_errors)
    owns_database = db is None
    db = db or Database(settings.database_url)
    if settings.demo_mode:
        bootstrap(db)
    else:
        db.migrate()
        with db.tx() as conn:
            rule_pack.load_packs(conn)
    configure_logging()
    log.info("configuration", extra={"config": describe(settings)})

    from . import mcp_server

    mcp_hosts = [x for h in settings.effective_trusted_hosts for x in (h.lower(), f"{h.lower()}:*")]
    get_mcp_manager = None

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        nonlocal get_mcp_manager
        stop = threading.Event()
        threads = []
        if settings.embed_worker:
            from ..worker.main import Worker
            threads.append(threading.Thread(target=Worker(db, settings).run_forever, kwargs={"poll_seconds": 0.5, "stop": stop},
                                            name="embedded-worker", daemon=True))
        if settings.showcase_mode:
            from ..showcase import keep_public_cases, keep_spares
            for target in (keep_public_cases, keep_spares):
                threads.append(threading.Thread(target=target, args=(db, settings, stop), name=f"showcase-{target.__name__}", daemon=True))
        for thread in threads:
            thread.start()
        try:
            async with mcp_server.transport(db, settings, mcp_hosts) as get_mcp_manager:
                yield
        finally:
            get_mcp_manager = None
            stop.set()
            for thread in threads:
                await asyncio.to_thread(thread.join, 2)
            if owns_database and not any(thread.is_alive() for thread in threads):
                db.engine.dispose()

    app = FastAPI(
        lifespan=lifespan,
        title="Mortgage Closing Control Plane (synthetic demo)" if settings.demo_mode else "Verdict Persistent Closing Workspace",
        version="0.1.0",
        description="RFC-001 B0–B2 vertical slice. Synthetic data only. Money = integer minor units; rates = decimal strings "
                    "in percentage points. No lender release, disclosure delivery or payment is ever performed.",
        # The interactive docs load third-party scripts; production serves only /openapi.json.
        responses={422: {"model": ErrorEnvelope, "description": "Request rejected by schema or domain validation"},
                   "default": {"model": ErrorEnvelope, "description": "Structured application error"}},
        docs_url=None if settings.app_env == "production" else "/docs",
        redoc_url=None if settings.app_env == "production" else "/redoc",
    )
    state = State()
    state.db, state.settings, state.store = db, settings, artifacts.open_store(settings, db)
    app.state.cp = state
    if settings.allowed_cors_origins:
        from fastapi.middleware.cors import CORSMiddleware

        # Bearer tokens only (no cookies), exact origins only: the counterparty agent sites.
        app.add_middleware(CORSMiddleware, allow_origins=list(settings.allowed_cors_origins), allow_credentials=False,
                           allow_methods=["GET", "POST"] if settings.demo_mode else ["GET", "POST", "PATCH"], allow_headers=["Authorization", "Content-Type", "Idempotency-Key", "X-Correlation-ID"],
                           expose_headers=["X-Correlation-ID"], max_age=600)
    frontend_dirs = [d for d in (settings.frontend_overlay_dir, ROOT / "frontend") if d is not None and d.is_dir()]
    if settings.showcase_mode and settings.serve_frontend and settings.frontend_overlay_dir is None:
        from ..hosted_agent import write_hosted_files
        app.state.hosted_files, hosted_dir = write_hosted_files(settings)  # kept on the app: removed with it
        frontend_dirs.insert(0, hosted_dir)
    app.add_middleware(GZipMiddleware, minimum_size=1000, compresslevel=6)  # leaves event streams, pictures and fonts alone
    app.add_middleware(EdgeHeaders, settings=settings,
                       script_hashes=tuple(sorted({h for d in frontend_dirs for h in inline_script_hashes(d)})))
    app.add_middleware(ForwardedClient)
    # ------------------------------------------------------------------ middleware / errors

    @app.middleware("http")
    async def correlation(request: Request, call_next):
        cid = request.headers.get("X-Correlation-ID", "")
        request.state.correlation_id = cid if CORR_RE.match(cid) else new_id("corr")
        start = time.perf_counter()
        response = await call_next(request)
        response.headers["X-Correlation-ID"] = request.state.correlation_id
        response.headers["X-Content-Type-Options"] = "nosniff"
        # Scripts, fonts and media are public files: a browser may keep them but asks first. Pages and API
        # answers are never stored, so signed-out screens cannot come back from a cache.
        static = bool(STATIC_ASSET_RE.search(request.scope["path"])) and response.status_code in (200, 206, 304)
        response.headers["Cache-Control"] = "no-cache" if static else "no-store"
        dur = (time.perf_counter() - start) * 1000
        metrics.observe("http_ms", dur)
        route = getattr(request.scope.get("route"), "path", None)
        if request.scope["path"] != "/v1/public/bill-prefill":
            log.info("request", extra={"correlation_id": request.state.correlation_id, "method": request.method,
                                       "path": route or "(unmatched)", "status": response.status_code, "duration_ms": round(dur, 2)})
        return response

    def error_body(request: Request, code: str, message: str, details: dict[str, Any] | None = None) -> dict[str, Any]:
        return ErrorEnvelope(code=code, message=message, correlation_id=getattr(request.state, "correlation_id", None),
                             details=details or {}).model_dump()

    @app.exception_handler(DomainError)
    async def domain_error(request: Request, exc: DomainError):
        if exc.status == 403:
            metrics.inc("policy_denials" if exc.code == "POLICY_DENIED" else "authz_denials")
        return JSONResponse(error_body(request, exc.code, exc.message, exc.details), status_code=exc.status)

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, exc: RequestValidationError):
        errors = exc.errors()
        details = [{"loc": [str(x) for x in e.get("loc", [])], "msg": e.get("msg")} for e in errors]
        fields = []
        for e in errors[:3]:
            loc = [str(x) for x in e.get("loc", [])]
            if loc and loc[0] in ("body", "query", "path", "header", "cookie"):
                loc = loc[1:]
            fields.append(f"{'.'.join(loc) or 'request'}: {e.get('msg', '')}")
        message = "request failed schema validation" + (": " + "; ".join(fields) if fields else "")
        return JSONResponse(error_body(request, "INVALID", message, {"errors": details}), status_code=422)

    @app.exception_handler(Exception)
    async def unhandled(request: Request, exc: Exception):  # pragma: no cover - defensive
        log.error("unhandled error (%s)", type(exc).__name__,
                  extra={"correlation_id": getattr(request.state, "correlation_id", None)})
        # ServerErrorMiddleware sits outside EdgeHeaders and correlation, so apply edge headers here too.
        headers = dict(public_site.PUBLIC_HEADERS) if public_site.is_public_path(request.scope["path"]) else {"Cache-Control": "no-store"}
        headers["X-Content-Type-Options"] = "nosniff"
        headers["Referrer-Policy"] = "no-referrer"
        headers["Permissions-Policy"] = PERMISSIONS_POLICY
        if settings.hsts:
            headers["Strict-Transport-Security"] = "max-age=31536000"
        cid = getattr(request.state, "correlation_id", None)
        if cid:
            headers["X-Correlation-ID"] = cid
        return JSONResponse(error_body(request, "INTERNAL", "internal error"), status_code=500, headers=headers)

    # ------------------------------------------------------------------ auth

    def rate_check(p: Principal, limit: int) -> None:
        if limit <= 0:
            raise RateLimited("rate limit exceeded", details={"limit": limit, "window_seconds": 60})
        principal_key = f"{p.tenant_id}:{p.principal_id}:{p.run_id or ''}"
        bucket = f"principal:{sessions.token_digest(principal_key)[:24]}"
        with db.tx() as conn:
            now = clock.now()
            window_start = clock.iso(now.replace(second=0, microsecond=0))
            # One statement counts and returns the window total, instead of an upsert plus a re-read.
            hits = one(conn, """INSERT INTO rate_window (bucket, window_start, hits) VALUES (:b, :w, 1)
                                ON CONFLICT (bucket, window_start) DO UPDATE SET hits = rate_window.hits + 1
                                RETURNING hits""", b=bucket, w=window_start)["hits"]
            if hits == 1:
                execute(conn, "DELETE FROM rate_window WHERE bucket LIKE 'principal:%' AND window_start < :c",
                        c=clock.iso(now - timedelta(hours=2)))
            if hits > limit:
                # Roll back this attempt, matching admit_session's "refused attempt is not counted".
                raise RateLimited("rate limit exceeded", details={"limit": limit, "window_seconds": 60})

    bearer = HTTPBearer(auto_error=False, scheme_name="VerdictBearer",
                        description="Workspace operator or scoped agent-run token. Demo tokens are mode-isolated.")
    browser_auth = (lambda: None) if settings.demo_mode else account_routes.browser_cookie

    def principal(request: Request, credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
                  browser_token: str | None = Depends(browser_auth)) -> Principal:
        token = credentials.credentials.strip() if credentials else ""
        if not settings.demo_mode and "authorization" not in request.headers and browser_token and browser_token.startswith("web_"):
            if request.method not in ("GET", "HEAD", "OPTIONS"):
                account_routes.guard_browser_write(request)
            with db.read() as conn:
                p = sessions.resolve_token(conn, browser_token, demo_mode=False)
        elif token.startswith(sessions.TOKEN_PREFIXES):
            with db.read() as conn:
                p = sessions.resolve_token(conn, token, demo_mode=settings.demo_mode)
        elif token.startswith("demo:") and settings.demo_mode and settings.static_demo_tokens:
            pid = token.removeprefix("demo:").strip()
            with db.read() as conn:
                m = one(conn, """SELECT m.*, p.display_name, p.kind FROM membership m JOIN principal p ON p.principal_id = m.principal_id
                                 JOIN tenant t ON t.tenant_id = m.tenant_id
                                 WHERE m.principal_id = :p AND m.active = 1
                                 AND t.operation_mode = 'demo' AND p.idp_subject LIKE 'demo:%'""", p=pid)
            if m is None:
                raise Unauthenticated("unknown or inactive identity")
            p = Principal(pid, m["tenant_id"], m["role"], m["organization_id"], tuple(loads(m["loan_scope_json"])), m["display_name"], kind=m["kind"])
        else:
            raise Unauthenticated("a valid bearer credential is required")
        route = request.scope.get("route")
        if p.run_id and getattr(route, "path", None) not in RUN_TOKEN_ROUTES:
            raise Forbidden("an agent-run credential may only call its run's capability gateway", code="RUN_TOKEN_GATEWAY_ONLY")
        rate_check(p, settings.rate_limit_per_minute)
        # An open event stream checks the same credential again; see loan_events.
        request.state.credential = browser_token if not token and browser_token else token
        return p

    def ctx(request: Request, p: Principal = Depends(principal)) -> Ctx:
        path = request.url.path
        business_write = (request.method not in ("GET", "HEAD", "OPTIONS")
                          and not path.startswith(("/v1/organization/", "/v1/agent-runs"))
                          and not path.endswith("/counterparty-invitations"))
        database = db
        if business_write and not p.demo_mode and p.run_id is None:
            database = sessions.WorkspaceWriteDatabase(db, p)
        return Ctx(database, settings, p, request.state.correlation_id)

    def json_response(status: int, body: dict[str, Any]) -> JSONResponse:
        return JSONResponse(body, status_code=status)

    # ------------------------------------------------------------------ ops

    # /health is the same answer for hosts that keep some paths ending in "z" for themselves (Cloud Run does).
    @app.get("/health", tags=["ops"])
    @app.get("/healthz", tags=["ops"])
    def healthz() -> dict[str, str]:
        return {"status": "alive"}

    @app.get("/readyz", tags=["ops"])
    def readyz() -> JSONResponse:
        try:
            with db.read() as conn:
                packs = [r["rule_pack_id"] for r in all_rows(conn, "SELECT rule_pack_id FROM rule_pack")]
                ok = bool(packs) and all(rule_pack.get_pack(conn, p) for p in packs)
        except Exception:  # pragma: no cover
            ok, packs = False, []
        return JSONResponse({"status": "ready" if ok else "not_ready", "rule_packs": packs}, status_code=200 if ok else 503)

    @app.get("/healthz/worker", tags=["ops"])
    def worker_healthz() -> JSONResponse:
        """503 unless a worker has reported in recently. Counts only; no job contents or host names."""
        from ..worker.main import worker_health

        try:
            health = worker_health(db)
        except Exception:  # pragma: no cover
            health = {"status": "unavailable"}
        return JSONResponse(health, status_code=200 if health.get("status") == "ok" else 503)

    @app.get("/v1/ops/metrics", tags=["ops"])
    def get_metrics(c: Ctx = Depends(ctx)) -> dict[str, Any]:
        authorize(c.principal, "audit.read")
        return metrics.snapshot()

    @app.get("/metrics", include_in_schema=False)
    def prometheus_metrics(authorization: str | None = Header(default=None)) -> Response:
        """Prometheus scrape. Disabled (404) unless METRICS_TOKEN is set; requires `Authorization: Bearer <token>`.
        Queue gauges come from the shared database, so they include the separate worker process's state."""
        import hmac as _hmac
        if not settings.metrics_token:
            raise NotFound("not found")
        supplied = (authorization or "").removeprefix("Bearer ").strip()
        if not _hmac.compare_digest(supplied.encode(), settings.metrics_token.encode()):
            raise Unauthenticated("metrics token required")
        now = clock.now()
        gauges: dict[str, float] = {}
        with db.read() as conn:
            for state, n in ((r["state"], r["n"]) for r in all_rows(conn, "SELECT state, COUNT(*) AS n FROM job GROUP BY state")):
                gauges[f"jobs_{state.lower()}"] = n
            for state, n in ((r["state"], r["n"]) for r in all_rows(conn, "SELECT state, COUNT(*) AS n FROM outbox GROUP BY state")):
                gauges[f"outbox_{state.lower()}"] = n
            beats = [r["beat_at"] for r in all_rows(conn, "SELECT beat_at FROM worker_heartbeat WHERE state = 'RUNNING'")]
        gauges["workers_running"] = len(beats)
        if beats:
            gauges["worker_heartbeat_age_seconds"] = round((now - clock.parse(max(beats))).total_seconds(), 3)
        return Response(metrics.prometheus(gauges), media_type="text/plain; version=0.0.4; charset=utf-8")

    app.include_router(loan_routes.router(ctx, workspace=not settings.demo_mode))
    app.include_router(model_relay_routes.router(ctx))
    if not settings.demo_mode:
        app.include_router(account_routes.router(db, ctx))

    # ------------------------------------------------------------------ artifacts

    @app.post("/v1/loans/{loan_id}/artifacts", status_code=202, tags=["evidence"], response_model=ArtifactReceipt)
    def upload_artifact(loan_id: str, body: ArtifactUpload, c: Ctx = Depends(ctx)) -> JSONResponse:
        return json_response(202, artifacts.upload(c, state.store, loan_id, body.model_dump()))

    @app.get("/v1/artifacts/{artifact_id}/evidence", tags=["evidence"], response_model=ArtifactEvidence)
    def artifact_evidence(artifact_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        return artifacts.evidence(c, artifact_id)

    @app.get("/v1/artifacts/{artifact_id}/content", tags=["evidence"])
    def artifact_content(artifact_id: str, exp: int, sig: str, c: Ctx = Depends(ctx)) -> Response:
        data, mime = artifacts.content(c, state.store, artifact_id, exp, sig)
        # PDFs render inline for the evidence inspector; every other type stays an opaque download.
        if mime == "application/pdf":
            return Response(data, media_type="application/pdf", headers={
                "Content-Disposition": f'inline; filename="{artifact_id}.pdf"',
                "X-Content-Type-Options": "nosniff",
            })
        return Response(data, media_type="application/octet-stream", headers={
            "Content-Disposition": f'attachment; filename="{artifact_id}.bin"',
            "Content-Security-Policy": "sandbox; default-src 'none'",
            "X-Content-Type-Options": "nosniff",
        })

    @app.patch("/v1/artifacts/{artifact_id}/fields/{field_id}", tags=["evidence"])
    def confirm_field(artifact_id: str, field_id: str, body: dict[str, Any], c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """Confirm or correct an extracted field. review_status and normalized_value may be updated."""
        with c.db.tx() as conn:
            art = one(conn, "SELECT * FROM artifact WHERE tenant_id = :t AND artifact_id = :a", t=c.tenant_id, a=artifact_id)
            if art is None:
                raise NotFound("artifact not found")
            authorize_loan(c.principal, "artifact.upload", art["loan_id"])
            loan = lock_loan(conn, c.db, c.tenant_id, art["loan_id"])
            row = one(conn, "SELECT * FROM field_evidence WHERE tenant_id = :t AND artifact_id = :a AND field_id = :f",
                      t=c.tenant_id, a=artifact_id, f=field_id)
            if row is None:
                raise NotFound("field not found")
            if row["sensitivity"] not in ("public", "internal"):
                raise Forbidden("this field is masked and cannot be confirmed or corrected here")
            updates: dict[str, Any] = {}
            if "review_status" in body:
                if body["review_status"] not in ("confirmed", "corrected", "ambiguous"):
                    raise Invalid("review_status must be confirmed, corrected or ambiguous")
                updates["review_status"] = body["review_status"]
            if "normalized_value" in body:
                value = body["normalized_value"]
                if row["json_pointer"].endswith("_minor") and value is not None and (type(value) is not int or abs(value) >= 2**53):
                    raise Invalid("A monetary field requires integer cents in the supported range")
                if type(value) not in (str, int, bool) and value != loads(row["normalized_value_json"]):
                    raise Invalid("A corrected value must be text, an integer or true/false")
                if type(value) in (str, int) and len(str(value)) > MAX_AUDITED_VALUE and value != loads(row["normalized_value_json"]):
                    raise Invalid(f"A corrected value must be {MAX_AUDITED_VALUE} characters or fewer")
                updates["normalized_value_json"] = dumps(value)
            if "extraction_status" in body:
                try:
                    updates["extraction_status"] = ExtractionStatus(body["extraction_status"]).value
                except (TypeError, ValueError) as error:
                    raise Invalid("Invalid extraction status") from error
            if not updates:
                raise Invalid("Send a review_status, a normalized_value or an extraction_status")
            if "review_status" not in updates and "normalized_value_json" in updates \
                    and dumps(loads(row["normalized_value_json"])) != updates["normalized_value_json"]:
                updates["review_status"] = "corrected"  # an earlier confirmation was of the old value
            changes: dict[str, Any] = {}
            for key, new in updates.items():
                old = row[key]
                if key == "normalized_value_json":
                    old, new = loads(old), loads(new)
                if (type(old), old) != (type(new), new):
                    changes[key] = {"old": _audited(old), "new": _audited(new)}
            sets = ", ".join(f"{k} = :{k}" for k in updates)
            params = {**updates, "t": c.tenant_id, "f": field_id, "a": artifact_id}
            execute(conn, f"UPDATE field_evidence SET {sets} WHERE tenant_id = :t AND field_id = :f AND artifact_id = :a", **params)
            env = audit.append(conn, c.db, tenant_id=c.tenant_id, loan_id=art["loan_id"], event_type="artifact.field_confirmed",
                               actor_ref=c.principal.ref(), correlation_id=c.correlation_id,
                               input_hashes=[art["sha256"]], details={"artifact_id": artifact_id, "field_id": field_id, "updates": list(updates),
                                                              "changes": changes})
            events.emit(conn, c.db, tenant_id=c.tenant_id, loan_id=art["loan_id"], event_type="artifact.field_confirmed",
                        loan_version=loan["current_version"],
                        actor_ref=c.principal.ref(), correlation_id=c.correlation_id, causation_id=env["event_id"],
                        payload={"artifact_id": artifact_id, "field_id": field_id})
        return {"ok": True}

    @app.get("/v1/loans/{loan_id}/documents/compare", tags=["evidence"])
    def compare_documents(loan_id: str, artifact1: str, artifact2: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """Compare two extracted documents field-by-field. Returns added, changed, and removed fields."""
        with c.db.read() as conn:
            authorize_loan(c.principal, "artifact.read", loan_id)
            bound = all_rows(conn, """SELECT artifact_id FROM artifact
                                    WHERE tenant_id = :t AND loan_id = :l AND artifact_id IN (:a, :b)""",
                             t=c.tenant_id, l=loan_id, a=artifact1, b=artifact2)
            if {item["artifact_id"] for item in bound} != {artifact1, artifact2}:
                raise NotFound("one or both documents were not found for this case")
            rows = all_rows(conn, """SELECT artifact_id, json_pointer, normalized_value_json, extraction_status
                                   FROM field_evidence
                                   WHERE tenant_id = :t AND artifact_id IN (:a, :b)
                                     AND sensitivity NOT IN ('restricted', 'npi')""",
                            t=c.tenant_id, a=artifact1, b=artifact2)
        rows1 = [row for row in rows if row["artifact_id"] == artifact1]
        rows2 = [row for row in rows if row["artifact_id"] == artifact2]
        added, removed, changed = artifacts.compare_fields(rows1, rows2)
        return {
            "loan_id": loan_id,
            "artifact1": artifact1,
            "artifact2": artifact2,
            "added": added,
            "removed": removed,
            "changed": changed,
            "summary": {"added": len(added), "removed": len(removed), "changed": len(changed)},
        }

    # ------------------------------------------------------------------ transaction workspace

    def _text(value: Any, key: str, limit: int) -> str:
        if not isinstance(value, str) or len(value) > limit:
            raise Invalid(f"{key} must be a string of at most {limit} characters")
        return value

    def _req_str(body: dict[str, Any], key: str, limit: int = MAX_NAME) -> str:
        value = body.get(key)
        if not value:
            raise Invalid(f"{key} must be a non-empty string")
        return _text(value, key, limit)

    def _opt_str(body: dict[str, Any], key: str, default: str | None = None, limit: int = MAX_NAME) -> str | None:
        value = body.get(key)
        return default if value is None else _text(value, key, limit)

    def _req_int(body: dict[str, Any], key: str, low: int = 0, high: int = MAX_MINOR) -> int:
        value = body.get(key)
        if type(value) is not int or not low <= value <= high:
            raise Invalid(f"{key} must be an integer from {low} to {high}")
        return value

    def _opt_int(body: dict[str, Any], key: str, default: int | None = None, low: int = 0, high: int = MAX_MINOR) -> int | None:
        return default if body.get(key) is None else _req_int(body, key, low, high)

    def _rate(key: str, value: str | None) -> str | None:
        if value is not None and not re.fullmatch(DECIMAL_RATE_PATTERN, value):
            raise Invalid(f"{key} must be a decimal such as 6.500")
        return value

    @app.get("/v1/loans/{loan_id}/offers", tags=["transaction"])
    def list_offers(loan_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """List all mortgage offers for a loan."""
        authorize_loan(c.principal, "loan.read", loan_id)
        with c.db.read() as conn:
            get_loan_row(conn, c.tenant_id, loan_id)
            return {"items": transaction.list_offers(conn, c.tenant_id, loan_id)}

    @app.post("/v1/loans/{loan_id}/offers", status_code=201, tags=["transaction"])
    def create_offer(loan_id: str, body: dict[str, Any], c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """Create a new mortgage offer for a loan."""
        authorize_loan(c.principal, "loan.edit_draft", loan_id)
        lender_name = _req_str(body, "lender_name")
        external_ref = _req_str(body, "external_ref")
        note_rate_pct = _rate("note_rate_pct", _req_str(body, "note_rate_pct"))
        principal_minor = _req_int(body, "principal_minor", low=1)
        term_months = _req_int(body, "term_months", low=1, high=600)
        monthly_payment_minor = _req_int(body, "monthly_payment_minor", low=1)
        upfront_costs_minor = _opt_int(body, "upfront_costs_minor", 0)
        discount_points_pct = _rate("discount_points_pct", _opt_str(body, "discount_points_pct"))
        lender_credits_minor = _opt_int(body, "lender_credits_minor", 0)
        down_payment_minor = _opt_int(body, "down_payment_minor", 0)
        cash_required_at_closing_minor = _opt_int(body, "cash_required_at_closing_minor")
        total_interest_minor = _opt_int(body, "total_interest_minor", 0)
        total_of_payments_minor = _opt_int(body, "total_of_payments_minor", 0)
        apr_pct = _rate("apr_pct", _opt_str(body, "apr_pct"))
        source_artifact_id = _opt_str(body, "source_artifact_id")
        with c.db.tx() as conn:
            return transaction.create_offer(
                conn, c, loan_id,
                lender_name=lender_name,
                external_ref=external_ref,
                note_rate_pct=note_rate_pct,
                principal_minor=principal_minor,
                term_months=term_months,
                monthly_payment_minor=monthly_payment_minor,
                upfront_costs_minor=upfront_costs_minor,
                discount_points_pct=discount_points_pct,
                lender_credits_minor=lender_credits_minor,
                down_payment_minor=down_payment_minor,
                cash_required_at_closing_minor=cash_required_at_closing_minor,
                total_interest_minor=total_interest_minor,
                total_of_payments_minor=total_of_payments_minor,
                apr_pct=apr_pct,
                source_artifact_id=source_artifact_id,
            )

    @app.post("/v1/loans/{loan_id}/offers/{offer_id}/select", tags=["transaction"])
    def select_offer_endpoint(loan_id: str, offer_id: str, body: dict[str, Any], c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """Select an offer as the consumer's choice."""
        authorize_loan(c.principal, "loan.edit_draft", loan_id)
        reason = _opt_str(body, "reason", "", limit=MAX_TEXT)
        with c.db.tx() as conn:
            return transaction.select_offer(conn, c, loan_id, offer_id, reason=reason)

    @app.get("/v1/loans/{loan_id}/offers/selected", tags=["transaction"])
    def get_selected_offer(loan_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """Get the currently selected offer for a loan."""
        authorize_loan(c.principal, "loan.read", loan_id)
        with c.db.read() as conn:
            get_loan_row(conn, c.tenant_id, loan_id)
            row = one(conn, "SELECT offer_id FROM selected_offer WHERE tenant_id = :t AND loan_id = :l",
                      t=c.tenant_id, l=loan_id)
            if row is None:
                return {"selected": None}
            return {"selected": transaction.get_offer(conn, c.tenant_id, row["offer_id"])}

    @app.get("/v1/loans/{loan_id}/documents/history", tags=["transaction"])
    def list_document_history(loan_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """List all documents in the transaction's document history."""
        authorize_loan(c.principal, "loan.read", loan_id)
        with c.db.read() as conn:
            get_loan_row(conn, c.tenant_id, loan_id)
            return {"items": transaction.list_document_history(conn, c.tenant_id, loan_id)}

    @app.post("/v1/loans/{loan_id}/documents/history", status_code=201, tags=["transaction"])
    def add_document_history(loan_id: str, body: dict[str, Any], c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """Add a document to the transaction's document history."""
        authorize_loan(c.principal, "loan.edit_draft", loan_id)
        artifact_id = _req_str(body, "artifact_id")
        document_kind = _req_str(body, "document_kind")
        revision = _opt_int(body, "revision", low=1, high=999)
        issued_on = _opt_str(body, "issued_on")
        with c.db.tx() as conn:
            return transaction.add_document_to_history(
                conn, c, loan_id, artifact_id, document_kind,
                revision=revision, issued_on=issued_on,
            )

    @app.get("/v1/loans/{loan_id}/questions", tags=["transaction"])
    def list_questions(loan_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """List all financial questions for a loan."""
        authorize_loan(c.principal, "loan.read", loan_id)
        with c.db.read() as conn:
            get_loan_row(conn, c.tenant_id, loan_id)
            return {"items": transaction.list_questions(conn, c.tenant_id, loan_id)}

    @app.post("/v1/loans/{loan_id}/questions", status_code=201, tags=["transaction"])
    def create_question(loan_id: str, body: dict[str, Any], c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """Create a financial question about a discrepancy."""
        authorize_loan(c.principal, "loan.edit_draft", loan_id)
        explanation = _req_str(body, "explanation", limit=MAX_TEXT)
        question_text = _req_str(body, "question_text", limit=MAX_TEXT)
        disputed_amount_minor = _opt_int(body, "disputed_amount_minor")
        original_document_id = _opt_str(body, "original_document_id")
        original_page = _opt_int(body, "original_page", low=1, high=1000)
        revised_document_id = _opt_str(body, "revised_document_id")
        revised_page = _opt_int(body, "revised_page", low=1, high=1000)
        missing_information = _opt_str(body, "missing_information", limit=MAX_TEXT)
        status = _opt_str(body, "status", "detected")
        link = body.get("evidence_link")
        if link is not None:
            if not isinstance(link, dict) or any(not isinstance(link.get(key), str) or not link[key]
                                                  for key in ("field_id", "artifact_id")):
                raise Invalid("evidence_link requires a field_id and artifact_id")
            for key in ("field_id", "artifact_id"):
                _req_str(link, key)
            _opt_str(link, "discrepancy_type")
            _opt_str(link, "original_value", limit=MAX_TEXT)
            _opt_str(link, "revised_value", limit=MAX_TEXT)
            _opt_int(link, "difference_minor", low=-MAX_MINOR)
        with c.db.tx() as conn:
            question = transaction.create_question(
                conn, c, loan_id,
                explanation=explanation,
                question_text=question_text,
                disputed_amount_minor=disputed_amount_minor,
                original_document_id=original_document_id,
                original_page=original_page,
                revised_document_id=revised_document_id,
                revised_page=revised_page,
                missing_information=missing_information,
                status=status,
            )
            if link is not None:
                question["discrepancy"] = transaction.create_discrepancy_link(
                    conn, c, loan_id, question["question_id"], link["field_id"], link["artifact_id"],
                    original_value=link.get("original_value"), revised_value=link.get("revised_value"),
                    difference_minor=link.get("difference_minor"), discrepancy_type=link.get("discrepancy_type") or "other",
                )
            return question

    @app.patch("/v1/loans/{loan_id}/questions/{question_id}/status", tags=["transaction"])
    def update_question_status(loan_id: str, question_id: str, body: dict[str, Any], c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """Update the status of a financial question."""
        authorize_loan(c.principal, "loan.edit_draft", loan_id)
        status = _req_str(body, "status")
        with c.db.tx() as conn:
            return transaction.update_question_status(conn, c, question_id, status, loan_id=loan_id)

    @app.get("/v1/loans/{loan_id}/questions/{question_id}/explanations", tags=["transaction"])
    def list_explanations(loan_id: str, question_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """List all lender explanations for a question."""
        authorize_loan(c.principal, "loan.read", loan_id)
        with c.db.read() as conn:
            return {"items": transaction.list_explanations(conn, c.tenant_id, question_id, loan_id=loan_id)}

    @app.post("/v1/loans/{loan_id}/questions/{question_id}/explanations", status_code=201, tags=["transaction"])
    def create_explanation(loan_id: str, question_id: str, body: dict[str, Any], c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """Record a lender's explanation/response to a financial question."""
        authorize_loan(c.principal, "loan.edit_draft", loan_id)
        explanation_text = _req_str(body, "explanation_text", limit=MAX_TEXT)
        evidence_ids = body.get("supporting_evidence_ids")
        if evidence_ids is not None:
            if not isinstance(evidence_ids, list) or len(evidence_ids) > 100:
                raise Invalid("supporting_evidence_ids must be a list of at most 100 strings")
            for item in evidence_ids:
                _text(item, "supporting_evidence_ids", MAX_NAME)
        with c.db.tx() as conn:
            return transaction.create_explanation(
                conn, c, loan_id, question_id,
                explanation_text=explanation_text,
                supporting_evidence_ids=evidence_ids,
            )

    @app.patch("/v1/loans/{loan_id}/explanations/{explanation_id}/assess", tags=["transaction"])
    def assess_explanation(loan_id: str, explanation_id: str, body: dict[str, Any], c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """Record the user's assessment of a lender explanation."""
        authorize_loan(c.principal, "loan.edit_draft", loan_id)
        assessment = _req_str(body, "assessment")
        with c.db.tx() as conn:
            return transaction.assess_explanation(conn, c, explanation_id, assessment, loan_id=loan_id)

    @app.get("/v1/loans/{loan_id}/discrepancies", tags=["transaction"])
    def list_discrepancies(loan_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """List all discrepancy links for a loan."""
        authorize_loan(c.principal, "loan.read", loan_id)
        with c.db.read() as conn:
            get_loan_row(conn, c.tenant_id, loan_id)
            return {"items": transaction.list_discrepancies(conn, c.tenant_id, loan_id)}

    @app.post("/v1/loans/{loan_id}/discrepancies", status_code=201, tags=["transaction"])
    def create_discrepancy(loan_id: str, body: dict[str, Any], c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """Link a discrepancy to a specific field evidence entry."""
        authorize_loan(c.principal, "loan.edit_draft", loan_id)
        question_id = _req_str(body, "question_id")
        field_id = _req_str(body, "field_id")
        artifact_id = _req_str(body, "artifact_id")
        original_value = _opt_str(body, "original_value", limit=MAX_TEXT)
        revised_value = _opt_str(body, "revised_value", limit=MAX_TEXT)
        difference_minor = _opt_int(body, "difference_minor", low=-MAX_MINOR)
        discrepancy_type = _opt_str(body, "discrepancy_type", "other")
        with c.db.tx() as conn:
            return transaction.create_discrepancy_link(
                conn, c, loan_id, question_id, field_id, artifact_id,
                original_value=original_value,
                revised_value=revised_value,
                difference_minor=difference_minor,
                discrepancy_type=discrepancy_type,
            )

    @app.get("/v1/loans/{loan_id}/financial-outcome", tags=["transaction"])
    def get_financial_outcome(loan_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """Get the financial outcome summary for a transaction."""
        authorize_loan(c.principal, "loan.read", loan_id)
        with c.db.read() as conn:
            get_loan_row(conn, c.tenant_id, loan_id)
            return transaction.get_financial_outcome(conn, c.tenant_id, loan_id, can_read_evidence=role_allows(c.principal, "artifact.read"))

    @app.get("/v1/loans/{loan_id}/lender-question-report", tags=["transaction"])
    def generate_lender_question_report_endpoint(loan_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """Generate a structured lender-question report for unresolved discrepancies.

        Returns exact disputed amounts, original/revised document and page
        references, explanations, missing information, and specific questions
        for the lender. Suitable for copy or export; does not contact the lender.
        """
        authorize_loan(c.principal, "loan.read", loan_id)
        with c.db.read() as conn:
            get_loan_row(conn, c.tenant_id, loan_id)
            return transaction.generate_lender_question_report(conn, c.tenant_id, loan_id, can_read_evidence=role_allows(c.principal, "artifact.read"))

    # ------------------------------------------------------------------ evaluations

    @app.post("/v1/loans/{loan_id}/evaluations", tags=["evaluations"], response_model=EvaluationRecord)
    def evaluate_loan(loan_id: str, body: EvaluationRequest, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        authorize_loan(c.principal, "evaluation.run", loan_id)
        with c.db.tx() as conn:
            return run_evaluation(conn, c, loan_id, body.expected_version, body.rule_pack_id)

    @app.get("/v1/evaluations/{evaluation_id}", tags=["evaluations"], response_model=EvaluationRecord)
    def read_evaluation(evaluation_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        with db.read() as conn:
            row = one(conn, "SELECT loan_id FROM evaluation WHERE tenant_id = :t AND evaluation_id = :e", t=c.tenant_id, e=evaluation_id)
            if row is None:
                raise NotFound("evaluation not found")
            authorize_loan(c.principal, "evaluation.read", row["loan_id"])
            return get_evaluation(conn, c.tenant_id, evaluation_id)

    # ------------------------------------------------------------------ proposals / decisions

    @app.get("/v1/loans/{loan_id}/proposals", tags=["proposals"])
    def list_proposals(loan_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        authorize_loan(c.principal, "proposal.read", loan_id)
        with db.read() as conn:
            get_loan_row(conn, c.tenant_id, loan_id)
            ids = all_rows(conn, "SELECT proposal_id FROM proposal WHERE tenant_id = :t AND loan_id = :l ORDER BY created_at", t=c.tenant_id, l=loan_id)
            return {"items": [proposals.proposal_view(conn, c.tenant_id, r["proposal_id"]) for r in ids]}

    @app.post("/v1/loans/{loan_id}/proposals", status_code=201, tags=["proposals"], response_model=ProposalRecord)
    def create_proposal(loan_id: str, body: ProposalRequest, c: Ctx = Depends(ctx),
                        idempotency_key: str | None = Header(default=None)) -> JSONResponse:
        status, resp = proposals.create_proposal(c, loan_id, body.as_service_body(), idempotency_key)
        return json_response(status, resp)

    @app.get("/v1/proposals/{proposal_id}", tags=["proposals"], response_model=ProposalRecord)
    def read_proposal(proposal_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        return proposals.get_proposal(c, proposal_id)

    @app.post("/v1/proposals/{proposal_id}/decisions", tags=["proposals"], response_model=DecisionReceipt)
    def decide(proposal_id: str, body: DecisionRequest, c: Ctx = Depends(ctx),
               idempotency_key: str | None = Header(default=None)) -> JSONResponse:
        status, resp = proposals.decide(c, proposal_id, body.model_dump(exclude_none=True), idempotency_key)
        return json_response(status, resp)

    # ------------------------------------------------------------------ tasks

    @app.post("/v1/loans/{loan_id}/tasks", status_code=201, tags=["tasks"])
    def create_task(loan_id: str, body: TaskRequest, c: Ctx = Depends(ctx),
                    idempotency_key: str | None = Header(default=None)) -> JSONResponse:
        return json_response(201, tasks.create_task(c, loan_id, body.model_dump(), idempotency_key))

    @app.post("/v1/loans/{loan_id}/scenarios", tags=["tasks"])
    def preview_scenario(loan_id: str, body: ScenarioRequest, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """Read-only hypothetical correction preview. Commits nothing."""
        return scenarios.compute_scenario(c, loan_id, body.model_dump())

    @app.get("/v1/tasks/{task_id}", tags=["tasks"])
    def read_task(task_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        return tasks.get_task(c, task_id)

    @app.post("/v1/tasks/{task_id}/submissions", status_code=201, tags=["tasks"])
    def submit_task(task_id: str, body: SubmissionRequest, c: Ctx = Depends(ctx),
                    idempotency_key: str | None = Header(default=None)) -> JSONResponse:
        status, resp = tasks.submit(c, task_id, body.model_dump(), idempotency_key)
        return json_response(status, resp)

    @app.get("/v1/tasks/{task_id}/submissions/{submission_id}", tags=["tasks"], response_model=SubmissionReceipt)
    def read_submission_receipt(task_id: str, submission_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        with c.db.read() as conn:
            return tasks.submission_receipt(conn, c, task_id, submission_id)

    @app.post("/v1/tasks/{task_id}/access/revoke", tags=["tasks"], response_model=TaskAccessRevocation)
    def revoke_task_access(task_id: str, c: Ctx = Depends(ctx), body: TaskAccessRevoke | None = None) -> dict[str, Any]:
        """End the counterparty's access to this request. Records, submissions and audit stay intact."""
        return tasks.revoke_access(c, task_id, body.reason if body else None)

    # ------------------------------------------------------------------ audit / jobs / events

    @app.get("/v1/loans/{loan_id}/audit", tags=["audit"], response_model=AuditPage)
    def audit_log(loan_id: str, c: Ctx = Depends(ctx), cursor: int = Query(default=0, ge=0, le=MAX_EVENT_CURSOR),
                  limit: int = Query(default=100, ge=1, le=500)) -> dict[str, Any]:
        authorize_loan(c.principal, "audit.read", loan_id)
        with db.read() as conn:
            get_loan_row(conn, c.tenant_id, loan_id)
            rows = all_rows(conn, "SELECT envelope_json FROM audit_event WHERE tenant_id = :t AND chain_id = :ch AND seq > :c ORDER BY seq LIMIT :n",
                            t=c.tenant_id, ch=audit.chain_id_for(c.tenant_id, loan_id), c=cursor, n=limit + 1)
            items = [loads(r["envelope_json"]) for r in rows[:limit]]
            names = queries.audit_actor_names(conn, c.tenant_id, items)
        return {"items": items, "actor_names": names, "next_cursor": items[-1]["seq"] if len(rows) > limit else None,
                "integrity_note": "Hash chain is tamper evidence only; not WORM storage or legal authorization."}

    @app.get("/v1/loans/{loan_id}/audit/verify", tags=["audit"], response_model=AuditVerification)
    def audit_verify(loan_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        authorize_loan(c.principal, "audit.read", loan_id)
        with db.read() as conn:
            get_loan_row(conn, c.tenant_id, loan_id)
            result = audit.verify_loan_chain(conn, c.tenant_id, loan_id)
        if not result["valid"]:
            metrics.inc("audit_verification_failures")
        return result

    @app.get("/v1/jobs/{job_id}", tags=["jobs"])
    def read_job(job_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        with db.read() as conn:
            j = one(conn, "SELECT * FROM job WHERE job_id = :j AND tenant_id = :t", j=job_id, t=c.tenant_id)
        if j is None:
            raise NotFound("job not found")
        payload = loads(j["payload_json"])
        authorize_loan(c.principal, "job.read", payload.get("loan_id", ""))
        return {"job_id": j["job_id"], "kind": j["kind"], "state": j["state"], "attempt": j["attempt"], "max_attempts": j["max_attempts"],
                "last_error": (j["last_error"] or "")[:500] or None, "result": loads(j["checkpoint_json"]), "updated_at": j["updated_at"]}

    @app.get("/v1/loans/{loan_id}/events", tags=["events"])
    async def loan_events(loan_id: str, request: Request, c: Ctx = Depends(ctx),
                          cursor: int | None = Query(default=None, ge=0, le=MAX_EVENT_CURSOR),
                          wait: int = Query(default=25, ge=0, le=60),
                          last_event_id: str | None = Header(default=None)) -> StreamingResponse:
        """Server-sent events. Monotonic per-loan cursor; resume with Last-Event-ID, else refetch state."""
        authorize_loan(c.principal, "events.read", loan_id)
        with db.read() as conn:
            get_loan_row(conn, c.tenant_id, loan_id)
        if cursor is None and last_event_id is not None:
            if not re.fullmatch(r"[0-9]{1,10}", last_event_id) or int(last_event_id) > MAX_EVENT_CURSOR:
                raise Invalid("invalid event cursor", code="INVALID_CURSOR")
            cursor = int(last_event_id)
        start = cursor if cursor is not None else 0

        async def stream():
            pos = start
            deadline = time.monotonic() + wait
            yield "retry: 2000\n\n"
            while True:
                with db.read() as conn:
                    rows = all_rows(conn, """SELECT seq, event_id, event_type, loan_version, occurred_at, correlation_id, causation_id, payload_json
                                             FROM domain_event WHERE tenant_id = :t AND loan_id = :l AND seq > :s ORDER BY seq LIMIT 200""",
                                    t=c.tenant_id, l=loan_id, s=pos)
                    # Signed out, deactivated or expired since the stream opened: nothing more is delivered.
                    if rows and not sessions.may_still_read(conn, c.principal, request.state.credential, loan_id):
                        break
                for r in rows:
                    data = {k: r[k] for k in ("event_id", "event_type", "loan_version", "occurred_at", "correlation_id", "causation_id")}
                    data["payload"] = loads(r["payload_json"])
                    yield f"id: {r['seq']}\nevent: {r['event_type']}\ndata: {json.dumps(data)}\n\n"
                    pos = r["seq"]
                if rows:
                    continue
                if time.monotonic() >= deadline or await request.is_disconnected():
                    break
                await asyncio.sleep(0.5)

        return StreamingResponse(stream(), media_type="text/event-stream")

    # ------------------------------------------------------------------ workspace read models

    @app.get("/v1/me", tags=["workspace"], response_model=WorkspaceIdentity, response_model_exclude_unset=True)
    def me(c: Ctx = Depends(ctx)) -> dict[str, Any]:
        record = queries.whoami(c.principal)
        if record["peer"]:  # an outside party is shown nowhere else what it signs in with
            with db.read() as conn:
                row = one(conn, """SELECT p.idp_subject FROM principal p JOIN workspace_password w
                                   ON w.principal_id = p.principal_id WHERE w.tenant_id = :t AND p.principal_id = :p""",
                          t=c.tenant_id, p=c.principal.principal_id)
            if row:
                record["login_subject"] = account_routes.accounts.login_name(c.tenant_id, row["idp_subject"])
        return record

    @app.get("/v1/dashboard", tags=["workspace"], response_model=DashboardRecord)
    def dashboard(c: Ctx = Depends(ctx)) -> dict[str, Any]:
        with db.read() as conn:
            return queries.dashboard(conn, c.principal)

    @app.get("/v1/queue", tags=["workspace"], response_model=QueuePage)
    def work_queue(mine: bool = Query(default=False), limit: int = Query(default=500, ge=1, le=500),
                   cursor: str | None = Query(default=None, max_length=512), readiness: LoanReadiness | None = None,
                   c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """Open work by authorized loan page, with status and actionable filters."""
        with db.read() as conn:
            return queries.work_queue(conn, c.principal, mine=mine, limit=limit, cursor=cursor, readiness=readiness)

    @app.get("/v1/portfolio", tags=["workspace"], response_model=PortfolioPage)
    def portfolio(limit: int = Query(default=500, ge=1, le=500), cursor: str | None = Query(default=None, max_length=512),
                  readiness: LoanReadiness | None = None, q: str | None = Query(default=None, max_length=100),
                  c: Ctx = Depends(ctx)) -> dict[str, Any]:
        with db.read() as conn:
            return queries.portfolio(conn, c.principal, limit=limit, cursor=cursor, readiness=readiness, search=q)

    @app.get("/v1/loans/{loan_id}/artifacts", tags=["evidence"])
    def list_artifacts(loan_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        with db.read() as conn:
            return queries.loan_artifacts(conn, c.principal, loan_id)

    @app.get("/v1/loans/{loan_id}/tasks", tags=["tasks"])
    def list_loan_tasks(loan_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        with db.read() as conn:
            return queries.loan_tasks(conn, c.principal, loan_id)

    @app.get("/v1/assigned-tasks", tags=["tasks"])
    def list_assigned(c: Ctx = Depends(ctx)) -> dict[str, Any]:
        with db.read() as conn:
            return queries.assigned_tasks(conn, c.principal)

    @app.get("/v1/task-kinds/{kind}", tags=["tasks"])
    def task_kind(kind: str = Path(pattern=r"^[A-Z_]{1,40}$")) -> JSONResponse:
        """Public: the evidence fields a counterparty task kind accepts. Contains no loan data."""
        return JSONResponse(queries.task_requirements(kind), headers={"Access-Control-Allow-Origin": "*"})

    @app.get("/v1/approvals", tags=["proposals"])
    def list_approvals(c: Ctx = Depends(ctx), status: str | None = Query(default=None, pattern=r"^[A-Z_]{1,20}$")) -> dict[str, Any]:
        with db.read() as conn:
            return queries.approvals(conn, c.principal, status)

    @app.get("/v1/loans/{loan_id}/evaluations", tags=["evaluations"])
    def list_evaluations(loan_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        with db.read() as conn:
            return queries.loan_evaluations(conn, c.principal, loan_id)

    @app.get("/v1/loans/{loan_id}/versions/{version}", tags=["loans"])
    def read_version(loan_id: str, version: int = Path(ge=0, le=MAX_EVENT_CURSOR), c: Ctx = Depends(ctx)) -> dict[str, Any]:
        from ..services.loans import get_version
        authorize_loan(c.principal, "loan.read", loan_id)
        with db.read() as conn:
            get_loan_row(conn, c.tenant_id, loan_id)
            v = get_version(conn, c.tenant_id, loan_id, version)
        return {"loan_id": loan_id, "version": v["version"], "snapshot_hash": v["snapshot_hash"], "cause": v["cause"],
                "created_by": v["created_by"], "created_at": v["created_at"], "snapshot": v["snapshot"]}

    @app.get("/v1/loans/{loan_id}/correction-preview", tags=["proposals"], response_model=CorrectionPreview)
    def correction_preview(loan_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """Dry run shared with the agent capability `preview_financial_correction`: nothing is stored."""
        return gateway.preview_financial_correction(c, gateway.LoanArgs(loan_id=loan_id))

    @app.get("/v1/loans/{loan_id}/audit/export", tags=["audit"])
    def audit_export(loan_id: str, c: Ctx = Depends(ctx)) -> JSONResponse:
        with db.read() as conn:
            body = queries.audit_export(conn, c.principal, loan_id)
        return JSONResponse(body, headers={"Content-Disposition": f'attachment; filename="audit-{loan_id}.json"'})

    @app.get("/v1/directory", tags=["workspace"])
    def directory(c: Ctx = Depends(ctx)) -> dict[str, Any]:
        with db.read() as conn:
            return queries.directory(conn, c.principal)

    app.include_router(agent_routes.router(ctx))
    # Public synthetic case reads and bill tools for the closing desk site.
    app.include_router(public_site.build_router(db, settings))

    class _MCPEndpoint:
        def _preflight(self, headers: dict[str, str]) -> DomainError | None:
            try:
                p = mcp_server.authenticate_http(db, headers, demo_mode=settings.demo_mode)
                rate_check(p, settings.rate_limit_per_minute)
            except DomainError as exc:
                return exc
            return None

        async def __call__(self, scope, receive, send):
            get_manager = get_mcp_manager
            if get_manager is None:
                await JSONResponse({"code": "MCP_UNAVAILABLE", "message": "MCP transport is not running", "details": {}},
                                   status_code=503)(scope, receive, send)
                return
            headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers", [])}
            if not mcp_server.host_allowed(headers.get("host", ""), mcp_hosts):
                await JSONResponse({"code": "UNTRUSTED_HOST", "message": "this host is not served here", "details": {}},
                                   status_code=421)(scope, receive, send)
                return
            err = await asyncio.to_thread(self._preflight, headers)
            if err is not None:
                extra = {"WWW-Authenticate": 'Bearer realm="mcp", error="invalid_token"'} if err.status == 401 else None
                await JSONResponse({"code": err.code, "message": err.message, "details": err.details},
                                   status_code=err.status, headers=extra)(scope, receive, send)
                return
            manager = await get_manager()
            await manager.handle_request(scope, receive, send)

    from starlette.routing import Route
    app.router.routes.append(Route("/mcp", endpoint=_MCPEndpoint(), methods=["GET", "POST", "DELETE"]))

    # ------------------------------------------------------------------ status, boarding, servicing (PRD §16–§19)

    issuers = boarding.IssuerRegistry.from_settings(settings)

    @app.get("/v1/loans/{loan_id}/status", tags=["loans"])
    def loan_status(loan_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """Tier R: committed version, state digest, lifecycle stage and the deterministic cure/APR figures."""
        with db.read() as conn:
            return queries.loan_status(conn, c.principal, loan_id)

    @app.get("/v1/capability-tiers", tags=["workspace"])
    def capability_tiers(c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """The nine PRD capabilities with their tier (R read / D draft / C human commit) and whether you may call them."""
        return queries.capability_tiers(c.principal)

    @app.post("/v1/boarding/closing-confirmations", status_code=201, tags=["boarding"])
    def ingest_closing_confirmation(body: ClosingConfirmedEvent, c: Ctx = Depends(ctx)) -> JSONResponse:
        """Verify a signed ClosingConfirmedExternalEvent, reconcile it against committed state, and open a servicing account."""
        status, resp = boarding.ingest(c, issuers, body.model_dump())
        return json_response(status, resp)

    @app.get("/v1/loans/{loan_id}/payment-schedule", tags=["servicing"])
    def payment_schedule(loan_id: str, c: Ctx = Depends(ctx), count: int = Query(default=12, ge=1, le=600)) -> dict[str, Any]:
        return boarding.payment_schedule(c, loan_id, count)

    @app.get("/v1/servicing/accounts", tags=["servicing"])
    def servicing_accounts(c: Ctx = Depends(ctx)) -> dict[str, Any]:
        return boarding.list_accounts(c)

    @app.get("/v1/servicing/accounts/{account_id}", tags=["servicing"])
    def servicing_account(account_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        return servicing.get_account(c, account_id)

    @app.post("/v1/servicing/accounts/{account_id}/consents", status_code=201, tags=["servicing"])
    def grant_consent(account_id: str, body: ConsentGrantRequest, c: Ctx = Depends(ctx)) -> JSONResponse:
        return json_response(201, servicing.grant_consent(c, account_id, body.model_dump()))

    @app.post("/v1/servicing/consents/{consent_id}/revocations", tags=["servicing"])
    def revoke_consent(consent_id: str, body: ConsentRevokeRequest, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        return servicing.revoke_consent(c, consent_id, body.model_dump())

    @app.post("/v1/servicing/hardship-reports", status_code=201, tags=["servicing"])
    def submit_hardship(body: HardshipReportRequest, c: Ctx = Depends(ctx),
                        idempotency_key: str | None = Header(default=None)) -> JSONResponse:
        return json_response(*servicing.submit_hardship(c, body.model_dump(), idempotency_key))

    @app.post("/v1/servicing/assistance-cases", status_code=201, tags=["servicing"])
    def create_case(body: AssistanceCaseRequest, c: Ctx = Depends(ctx),
                    idempotency_key: str | None = Header(default=None)) -> JSONResponse:
        return json_response(*servicing.create_case(c, body.model_dump(), idempotency_key))

    @app.get("/v1/servicing/assistance-cases/{case_id}", tags=["servicing"])
    def read_case(case_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        return servicing.get_case(c, case_id)

    @app.post("/v1/servicing/assistance-cases/{case_id}/reviews", tags=["servicing"])
    def review_case(case_id: str, body: CaseReviewRequest, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        return servicing.review_case(c, case_id, body.model_dump())

    @app.post("/v1/servicing/callback-requests", status_code=201, tags=["servicing"])
    def request_callback(body: CallbackRequest, c: Ctx = Depends(ctx),
                         idempotency_key: str | None = Header(default=None)) -> JSONResponse:
        return json_response(*servicing.request_callback(c, body.model_dump(), idempotency_key))

    @app.post("/v1/servicing/outreach-drafts", status_code=201, tags=["servicing"])
    def draft_outreach(body: OutreachDraftRequest, c: Ctx = Depends(ctx)) -> JSONResponse:
        return json_response(201, servicing.draft_outreach(c, body.model_dump()))

    # ------------------------------------------------------------------ demo

    SAMPLES = {
        "scenario-a-closing-disclosure": ("closing_disclosure", ROOT / "fixtures" / "synthetic" / "scenario_a" / "closing_disclosure.json"),
        "scenario-a-closing-disclosure-pdf": ("closing_disclosure", ROOT / "fixtures" / "synthetic" / "scenario_a" / "closing_disclosure.pdf"),
        "scenario-c-title-notice": ("title_notice", ROOT / "fixtures" / "synthetic" / "scenario_c" / "title_notice.json"),
    }

    if settings.demo_mode:
        @app.post("/v1/demo/sessions", status_code=201, tags=["demo"])
        def create_demo_session(request: Request) -> JSONResponse:
            """Creates an isolated synthetic tenant with its own loans and role tokens. No credentials required (synthetic sandbox)."""
            # Behind a proxy, run uvicorn with --proxy-headers --forwarded-allow-ips=<proxy> so this is the visitor.
            return json_response(201, sessions.create_session(db, settings, client=request.client.host if request.client else "unknown"))

        @app.post("/v1/demo/settlement-simulator/loans/{loan_id}/confirmations", tags=["demo"])
        def simulate_closing_confirmation(loan_id: str, body: SimulateConfirmationRequest, c: Ctx = Depends(ctx)) -> dict[str, Any]:
            """Synthetic external Settlement Simulator: returns a signed ClosingConfirmedExternalEvent to submit for boarding."""
            return boarding.simulate_confirmation(c, issuers, loan_id, body.model_dump())

        @app.get("/v1/demo/samples", tags=["demo"])
        def list_samples(c: Ctx = Depends(ctx)) -> dict[str, Any]:
            return {"items": [{"sample_id": k, "kind": v[0], "filename": v[1].name, "mime": "application/pdf" if v[1].suffix == ".pdf" else "application/json", "synthetic": True}
                              for k, v in SAMPLES.items()]}

        @app.get("/v1/demo/samples/{sample_id}", tags=["demo"])
        def get_sample(sample_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
            if sample_id not in SAMPLES:
                raise NotFound("sample not found")
            kind, path = SAMPLES[sample_id]
            return {"sample_id": sample_id, "kind": kind, "filename": path.name, "mime": "application/pdf" if path.suffix == ".pdf" else "application/json",
                    "content_base64": base64.b64encode(path.read_bytes()).decode(), "synthetic": True}

    if settings.synthetic_demo_manifest is not None and not settings.demo_mode and settings.app_env == "local":
        manifest_path = settings.synthetic_demo_manifest

        @app.get("/v1/demo/workspace", tags=["demo"])
        def synthetic_workspace(request: Request) -> JSONResponse:
            """Local synthetic demonstration only (`tools/serve.py --demo`): the seeded organization, its
            synthetic personas and their sign-in passphrases, and the prepared cases. Sign-in still goes
            through POST /v1/session/login; this endpoint grants nothing by itself."""
            from ..demo_workspace import current_cases, public_view

            account_routes.guard_account_selection(db, request)
            return JSONResponse(current_cases(db, public_view(manifest_path)), headers={"Cache-Control": "no-store"})

    if settings.showcase_mode:
        from .. import showcase
        from ..demo_workspace import current_cases

        @app.get("/v1/demo/workspace", tags=["demo"])
        def hosted_workspace(request: Request) -> JSONResponse:
            """This visitor's own guided demonstration. The first request creates their isolated visit,
            and the HttpOnly visit cookie is the only thing that identifies it afterwards."""
            account_routes.guard_account_selection(db, request)
            visit, token = showcase.current_or_new(db, settings, request.cookies.get(showcase.VISIT_COOKIE),
                                                   request.client.host if request.client else "unknown")
            if token is None and visit["status"] == "ready":
                current = account_routes.browser_identity(db, request)
                if current is not None and current.tenant_id == visit["tenant_id"] and current.role == "approver":
                    showcase.renew_in_background(db, settings, visit)
            response = JSONResponse(current_cases(db, showcase.public_view(visit)), headers={"Cache-Control": "no-store"})
            if token:
                showcase.set_visit_cookie(response, token, settings)
            return response

        @app.post("/v1/showcase/enter", tags=["demo"])
        def showcase_enter(body: ShowcaseEntry, request: Request, response: Response) -> dict[str, Any]:
            """Become one synthetic person of this browser's own visit. Nothing else is addressable."""
            account_routes.guard_browser_write(request)
            account_routes.guard_account_selection(db, request)
            account_routes.accounts.admit_authentication(db, request.client.host if request.client else "unknown")
            visit = showcase.find(db, request.cookies.get(showcase.VISIT_COOKIE))
            if visit is None:
                raise NotFound("no demonstration visit for this browser")
            token, identity = showcase.enter(db, settings, visit, body.persona,
                                             request.cookies.get(account_routes.accounts.COOKIE))
            return cookie_identity(request, response, (token, identity))

    def demo_run(body: DemoRunRequest, c: Ctx = Depends(ctx)) -> JSONResponse:
        """Local synthetic mode only. Creates a fresh run of fixture loans; never deletes history."""
        authorize(c.principal, "demo.seed")
        if body.run_id == "default":
            raise Invalid("use a new run_id")
        return json_response(201, seed_run(db, settings, body.run_id, c.tenant_id))

    if settings.demo_mode:
        app.post("/v1/demo/runs", status_code=201, tags=["demo"])(demo_run)

    # ------------------------------------------------------------------ frontend + embedded worker (local demo)

    frontend_dir = ROOT / "frontend"
    if (settings.demo_mode or settings.showcase_mode) and settings.serve_frontend and frontend_dir.is_dir():
        # Same origin as the API: no CORS, and /v1 routes above take precedence over static paths.
        from fastapi.responses import RedirectResponse
        from fastapi.staticfiles import StaticFiles

        if settings.frontend_home != "/":  # "/" is the landing page itself
            @app.get("/", include_in_schema=False)
            def home() -> RedirectResponse:
                return RedirectResponse(settings.frontend_home, status_code=307)

        static = StaticFiles(directory=frontend_dir, html=True)
        # Files rendered for this deployment's origins (tools/render_deployment.py) take precedence over the loopback originals.
        static.all_directories = [d for d in frontend_dirs]
        app.mount("/", static, name="frontend")

    return app


def _lazy_app() -> FastAPI:  # pragma: no cover
    return create_app()


class _LazyASGI:  # pragma: no cover - lets `uvicorn mortgage.api.app:app` work without import-time side effects
    _app: FastAPI | None = None

    async def __call__(self, scope, receive, send):
        if self._app is None:
            self._app = _lazy_app()
        await self._app(scope, receive, send)


app = _LazyASGI()
