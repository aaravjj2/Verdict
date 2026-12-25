"""Deployment configuration: exact origins, trusted hosts and the browser security policy.

Every origin is validated as an exact `scheme://host[:port]` with nothing else. Plain HTTP is
accepted only for loopback hosts, in any environment. `APP_ENV=production` additionally requires
HTTPS origins for the lender and both counterparty sites on distinct hosts, explicit trusted hosts,
an explicit artifact-link secret and no fixed demo tokens. Startup fails on any error; nothing is
silently relaxed.
"""

from __future__ import annotations

import base64
import hashlib
import re
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

if TYPE_CHECKING:  # pragma: no cover
    from .db import Settings

ENVIRONMENTS = ("local", "production")
CSP_MODES = ("enforce", "report-only", "off")
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
LOCAL_TRUSTED_HOSTS = ("127.0.0.1", "localhost", "[::1]", "testserver")
# The routers the workspace's model panel offers. A browser key goes only to the router the visitor picks.
DEFAULT_MODEL_ROUTERS = ("https://api.otari.ai", "https://eu.api.otari.ai", "https://otari.ai", "https://openrouter.ai",
                         "https://api.openai.com", "https://api.anthropic.com", "https://generativelanguage.googleapis.com",
                         "https://api.groq.com", "https://inference.freepi.ai", "https://api.kilo.ai")
HOST_RE = re.compile(r"^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)$")


class ConfigError(ValueError):
    def __init__(self, errors: list[str]) -> None:
        super().__init__("invalid deployment configuration:\n  - " + "\n  - ".join(errors))
        self.errors = errors


def origin_host(origin: str) -> str:
    return (urlsplit(origin).hostname or "").lower()


def check_origin(value: str, name: str, errors: list[str], *, https_only: bool = False) -> str | None:
    """Return the origin normalized (lowercase scheme and host), or record why it is not an exact origin."""
    raw = (value or "").strip()
    try:
        parts = urlsplit(raw)
        port = parts.port
    except ValueError:
        errors.append(f"{name}: {raw!r} is not a valid origin")
        return None
    host = (parts.hostname or "").lower()
    if parts.scheme not in ("http", "https") or not host or "*" in raw:
        errors.append(f"{name}: {raw!r} must be an exact http(s)://host[:port] origin, without wildcards")
        return None
    if parts.username or parts.password or parts.query or parts.fragment or parts.path not in ("", "/"):
        errors.append(f"{name}: {raw!r} must not contain credentials, a path, a query or a fragment")
        return None
    if parts.scheme == "http" and host not in LOOPBACK_HOSTS:
        errors.append(f"{name}: {raw!r} uses plain HTTP on a non-loopback host; use HTTPS")
        return None
    if https_only and parts.scheme != "https":
        errors.append(f"{name}: {raw!r} must use HTTPS in production")
        return None
    if https_only and ":" in host:
        errors.append(f"{name}: {raw!r} uses an IPv6 literal; a Content-Security-Policy cannot name one, so use a host name")
        return None
    shown = f"[{host}]" if ":" in host else host
    return f"{parts.scheme}://{shown}" + (f":{port}" if port is not None else "")


def normalize_valid_origin(value: str) -> str:
    """Return canonical scheme://host[:port] when ``value`` is a valid origin, else return ``value`` unchanged so validate() reports it."""
    errors: list[str] = []
    normalized = check_origin(value, "origin", errors, https_only=False)
    return normalized if normalized is not None and not errors else value


def check_frontend_home(value: str, errors: list[str]) -> str | None:
    """Require a local root-relative path; reject schemes, protocol-relative URLs, backslashes and control characters."""
    raw = value or ""
    if (
        not raw.startswith("/")
        or raw.startswith("//")
        or "\\" in raw
        or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in raw)
    ):
        errors.append(f"FRONTEND_HOME: {raw!r} must be a local path starting with a single '/' (no scheme, '//' or '\\\\')")
        return None
    parts = urlsplit(raw)
    if parts.scheme or parts.netloc:
        errors.append(f"FRONTEND_HOME: {raw!r} must not contain a URL scheme or host")
        return None
    return raw


def site_separation(origins: dict[str, str | None], errors: list[str], warnings: list[str]) -> None:
    """The lender and the two counterparties must be separate sites, so browser storage and cookies
    never cross between them. The local loopback names (127.0.0.1, localhost, [::1]) are separate by design."""
    sites = [(n, origin_host(v)) for n, v in origins.items() if v]
    for i, (n1, h1) in enumerate(sites):
        for n2, h2 in sites[i + 1:]:
            if not h1 or not h2 or (h1 in LOOPBACK_HOSTS and h2 in LOOPBACK_HOSTS and h1 != h2):
                continue
            if h1 == h2 or h1.endswith("." + h2) or h2.endswith("." + h1):
                errors.append(f"{n1} and {n2} must be separate sites, not the same host or a subdomain of each other ({h1}, {h2})")
            elif h1.split(".")[-2:] == h2.split(".")[-2:]:
                warnings.append(f"{n1} and {n2} share the parent domain {'.'.join(h1.split('.')[-2:])}; they must be different "
                                "registrable domains (check the Public Suffix List) so they are cross-site")


def validate(s: Settings, *, secret_from_env: bool = True) -> list[str]:
    """Raise ConfigError listing every problem; return non-fatal warnings."""
    errors: list[str] = []
    warnings: list[str] = []
    prod = s.app_env == "production"
    if s.showcase_mode and s.demo_mode:
        errors.append("SHOWCASE_MODE and DEMO_MODE are separate deployments; enable exactly one")
    if s.showcase_mode and s.static_demo_tokens:
        errors.append("SHOWCASE_MODE refuses STATIC_DEMO_TOKENS: fixed demo bearer tokens are local only")
    if s.showcase_mode and not secret_from_env:
        # Every visit persona's passphrase is derived from this key, so the processes must agree on it.
        errors.append("SHOWCASE_MODE requires an explicit VIEW_URL_SECRET (persona entry is derived from it)")
    if s.app_env not in ENVIRONMENTS:
        errors.append(f"APP_ENV must be one of {ENVIRONMENTS}, not {s.app_env!r}")
    if s.csp_mode not in CSP_MODES:
        errors.append(f"CSP_MODE must be one of {CSP_MODES}, not {s.csp_mode!r}")
    check_frontend_home(s.frontend_home, errors)
    if s.artifact_store and s.artifact_store != "database" and not s.artifact_store.startswith("s3://"):
        errors.append(f"ARTIFACT_STORE must be empty, database or s3://bucket/prefix, not {s.artifact_store!r}")
    # The showcase submits counterparty evidence on the lender's own origin, so it needs no peer sites;
    # any peer origin that is configured is still validated and kept separate.
    for name, value in (("PUBLIC_ORIGIN", s.public_origin), ("TITLE_ORIGIN", s.title_origin), ("INSURANCE_ORIGIN", s.insurance_origin)):
        if value:
            check_origin(value, name, errors, https_only=prod)
        elif prod and not (s.showcase_mode and name != "PUBLIC_ORIGIN"):
            errors.append(f"{name} is required in production")
    for o in s.cors_origins:
        check_origin(o, "CORS_ORIGINS", errors, https_only=prod)
    for o in s.model_router_origins:
        check_origin(o, "MODEL_ROUTER_ORIGINS", errors, https_only=prod)
    for o in s.partner_origins:
        check_origin(o, "PARTNER_ORIGINS", errors, https_only=prod)
    for h in s.trusted_hosts:
        if not HOST_RE.match(h):
            errors.append(f"TRUSTED_HOSTS: {h!r} must be a bare host name (no scheme, port or wildcard)")
    site_separation({"PUBLIC_ORIGIN": s.public_origin, "TITLE_ORIGIN": s.title_origin, "INSURANCE_ORIGIN": s.insurance_origin},
                    errors, warnings)
    if prod:
        if s.static_demo_tokens:
            errors.append("STATIC_DEMO_TOKENS must be false in production (fixed demo:<principal> tokens are local only)")
        if not secret_from_env or len(s.view_url_secret) < 32:
            errors.append("VIEW_URL_SECRET must be set explicitly (at least 32 characters) in production")
        if not s.trusted_hosts:
            errors.append("TRUSTED_HOSTS is required in production")
        elif s.public_origin and origin_host(s.public_origin) not in {h.lower().strip("[]") for h in s.trusted_hosts}:
            errors.append("TRUSTED_HOSTS must include the host of PUBLIC_ORIGIN")
        if s.csp_mode == "off":
            errors.append("CSP_MODE=off is not allowed in production")
        if not s.demo_mode and not s.showcase_mode:
            errors.append("DEMO_MODE must stay true: this deployment is a synthetic sandbox, unless SHOWCASE_MODE serves the guided showcase")
        if s.database_url.startswith("sqlite"):
            warnings.append("DATABASE_URL is SQLite: run exactly one API process with EMBED_WORKER=true, or use PostgreSQL")
        if s.embed_worker and not s.database_url.startswith("sqlite"):
            warnings.append("EMBED_WORKER=true with PostgreSQL: prefer a separate worker process (python -m mortgage.worker.main)")
    if s.synthetic_demo_manifest is not None:
        # The manifest publishes synthetic sign-in passphrases; it may never reach a shared deployment.
        if s.app_env != "local":
            errors.append("SYNTHETIC_DEMO_MANIFEST is local only (it publishes synthetic sign-in passphrases)")
        if s.demo_mode:
            errors.append("SYNTHETIC_DEMO_MANIFEST describes a seeded workspace; it requires DEMO_MODE=false")
    if errors:
        raise ConfigError(errors)
    return warnings


# ----------------------------------------------------------------------------- browser policy


def inline_script_hashes(frontend_dir: Path) -> tuple[str, ...]:
    """CSP hashes of the inline scripts in the served pages, so script-src needs no 'unsafe-inline'."""
    found: set[str] = set()
    if not frontend_dir.is_dir():
        return ()
    for page in frontend_dir.rglob("*.html"):
        if "node_modules" in page.parts:
            continue
        html = page.read_text(encoding="utf-8", errors="replace")
        for body in re.findall(r"<script(?![^>]*\bsrc=)[^>]*>(.*?)</script>", html, flags=re.DOTALL | re.IGNORECASE):
            if body.strip():
                found.add("'sha256-" + base64.b64encode(hashlib.sha256(body.encode("utf-8")).digest()).decode() + "'")
    return tuple(sorted(found))


def csp_source(origin: str) -> str:
    """The origin as a CSP source. CSP has no syntax for IPv6 literals (browsers ignore them), so a
    loopback one such as the local http://[::1]:8083 becomes scheme and port with any host. Production
    rejects IPv6-literal origins, so this widening exists only in local development."""
    norm = normalize_valid_origin(origin)
    parts = urlsplit(norm)
    if ":" in (parts.hostname or ""):
        return f"{parts.scheme}://*:{parts.port or (443 if parts.scheme == 'https' else 80)}"
    return norm


def page_policy(s: Settings, path: str, script_hashes: tuple[str, ...]) -> str:
    peers = " ".join(dict.fromkeys(csp_source(o) for o in (*s.peer_origins, *s.partner_origins)))
    routers = " ".join(dict.fromkeys(csp_source(o) for o in s.model_router_origins))
    # Only the two action bridge pages may be framed. They show nothing and offer no control. Compare the whole path:
    # an encoded "..%2f" after a matching prefix is served as another page, such as sign-in.
    ancestors = "'none'"
    if path == "/agent/bridge/action-bridge.html":
        ancestors = "*"  # any site may ask the public agent's reads, which are open to every site anyway
    elif path == "/workspace/bridge/action-bridge.html":
        ancestors = f"'self' {' '.join(csp_source(o) for o in s.peer_origins)}"
    directives = [
        "default-src 'self'",
        "script-src 'self' " + " ".join(script_hashes),
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self'",
        "media-src 'self'",
        f"connect-src 'self' {peers} {routers}",
        f"frame-src 'self' {peers}",
        "worker-src 'self' blob:",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        f"frame-ancestors {ancestors}",
    ]
    return "; ".join(" ".join(d.split()) for d in directives)


def describe(s: Settings) -> dict[str, Any]:
    """Non-secret view of the effective configuration, for startup logs and the deployment docs."""
    return {"app_env": s.app_env, "public_origin": s.public_origin, "title_origin": s.title_origin, "insurance_origin": s.insurance_origin,
            "cors_origins": list(s.allowed_cors_origins), "trusted_hosts": list(s.effective_trusted_hosts),
            "model_router_origins": list(s.model_router_origins), "partner_origins": list(s.partner_origins), "csp_mode": s.csp_mode, "hsts": s.hsts,
            "static_demo_tokens": s.static_demo_tokens, "embed_worker": s.embed_worker, "serve_frontend": s.serve_frontend,
            "database": "postgresql" if s.database_url.startswith("postgresql") else "sqlite",
            "artifact_store": (s.artifact_store or "local").partition(":")[0], "metrics_endpoint": bool(s.metrics_token)}
