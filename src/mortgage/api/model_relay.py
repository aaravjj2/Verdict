"""Narrow relay for OpenAI-compatible providers that do not send browser CORS headers.

The browser supplies the provider key per request in the Authorization header; this endpoint
forwards it only to an allowlisted model origin, never stores it, never logs it and never
echoes it. It exists because some providers (Free-Pi) answer the API but block direct browser
calls, so a same-origin relay is the only way to use them without weakening the browser.
"""

from __future__ import annotations

import asyncio
import json
import urllib.error
import urllib.request
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, Header, Query, Request
from fastapi.responses import JSONResponse

from ..config import normalize_valid_origin
from ..errors import Forbidden, Invalid
from ..policy.firewall import authorize
from ..services.loans import Ctx

MAX_RELAY_BODY = 512 * 1024
MAX_RELAY_RESPONSE = 4 * 1024 * 1024
SUFFIX = {"models": "/models", "chat/completions": "/chat/completions"}


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # never follow a redirect to another origin
        return None


def _target(base: str, allowed: tuple[str, ...], suffix: str) -> str:
    parts = urlsplit((base or "").strip())
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password \
            or parts.query or parts.fragment:
        raise Invalid("base must be an exact provider base URL", code="RELAY_BASE_INVALID")
    if parts.scheme == "http" and (parts.hostname or "").lower() not in {"127.0.0.1", "localhost", "::1"}:
        raise Invalid("plain HTTP is allowed only for a loopback provider", code="RELAY_BASE_INVALID")
    origin = normalize_valid_origin(f"{parts.scheme}://{parts.netloc}")
    if not any(normalize_valid_origin(candidate) == origin for candidate in allowed):
        raise Forbidden("this provider origin is not allowlisted", code="RELAY_ORIGIN_NOT_ALLOWED")
    return origin + parts.path.rstrip("/") + suffix


def _forward(method: str, url: str, authorization: str, body: bytes | None) -> JSONResponse:
    headers = {"Authorization": authorization, "Accept": "application/json", "User-Agent": "Verdict-model-relay/1"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=body, method=method, headers=headers)
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(request, timeout=60) as response:
            payload = response.read(MAX_RELAY_RESPONSE + 1)
            if len(payload) > MAX_RELAY_RESPONSE:
                return JSONResponse({"error": {"message": "provider response too large"}}, status_code=502)
            return JSONResponse(json.loads(payload) if payload else {}, status_code=response.status)
    except urllib.error.HTTPError as exc:
        payload = exc.read(MAX_RELAY_RESPONSE)
        try:
            parsed = json.loads(payload) if payload else {"error": {"message": "provider error"}}
        except Exception:
            parsed = {"error": {"message": "provider returned a non-JSON error"}}
        # A provider error body is untrusted; never add the key or local details to it.
        return JSONResponse(parsed, status_code=exc.code if 400 <= exc.code < 600 else 502)
    except Exception:
        return JSONResponse({"error": {"message": "provider unreachable from this server"}}, status_code=502)


def _key(provider_key: str | None) -> str:
    value = (provider_key or "").strip()
    if len(value) < 8:
        raise Invalid("provider key required", code="RELAY_KEY_REQUIRED")
    return "Bearer " + value


def router(ctx):
    routes = APIRouter(prefix="/v1/model-relay", tags=["models"])

    @routes.get("/models")
    def relay_models(base: str = Query(min_length=8, max_length=300), c: Ctx = Depends(ctx),
                     provider_key: str | None = Header(default=None, alias="X-Provider-Key")) -> JSONResponse:
        """List a provider's models through the allowlisted relay. The key is forwarded, not stored."""
        authorize(c.principal, "agent.run")
        return _forward("GET", _target(base, c.settings.model_router_origins, SUFFIX["models"]), _key(provider_key), None)

    @routes.post("/chat/completions")
    async def relay_chat(request: Request, base: str = Query(min_length=8, max_length=300), c: Ctx = Depends(ctx),
                         provider_key: str | None = Header(default=None, alias="X-Provider-Key")) -> JSONResponse:
        """Forward one OpenAI-compatible chat request. The key is forwarded, not stored or logged."""
        authorize(c.principal, "agent.run")
        body = await request.body()
        if len(body) > MAX_RELAY_BODY:
            raise Invalid("relay request too large", code="RELAY_BODY_TOO_LARGE")
        target = _target(base, c.settings.model_router_origins, SUFFIX["chat/completions"])
        key = _key(provider_key)
        return await asyncio.to_thread(_forward, "POST", target, key, body)

    return routes


__all__ = ["router", "MAX_RELAY_BODY"]
