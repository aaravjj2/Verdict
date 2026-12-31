"""Narrow relay for OpenAI-compatible providers that do not send browser CORS headers.

The browser supplies the provider key per request in the Authorization header; this endpoint
forwards it only to an allowlisted model origin, never stores it, never logs it and never
echoes it. It exists because some providers (Free-Pi) answer the API but block direct browser
calls, so a same-origin relay is the only way to use them without weakening the browser.
"""

from __future__ import annotations

import asyncio
import http.client
import json
import threading
import time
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
TOTAL_SECONDS = 60
_SLOTS = threading.BoundedSemaphore(8)
SUFFIX = {"models": "/models", "chat/completions": "/chat/completions"}


class _TooLarge(Exception):
    pass


def _remaining(deadline: float) -> float:
    left = deadline - time.monotonic()
    if left <= 0:
        raise TimeoutError("relay deadline exceeded")
    return left


def _set_timeout(fp, timeout: float) -> None:
    raw = getattr(getattr(fp, "fp", None), "raw", None)
    sock = getattr(raw, "_sock", None)
    if sock is not None and hasattr(sock, "settimeout"):
        sock.settimeout(timeout)


def _read_limited(fp, limit: int, deadline: float) -> bytes:
    buf = bytearray()
    reader = getattr(fp, "read1", fp.read)
    while True:
        _set_timeout(fp, _remaining(deadline))
        chunk = reader(min(65536, limit + 1 - len(buf)))
        if not chunk:
            return bytes(buf)
        buf.extend(chunk)
        if len(buf) > limit:
            raise _TooLarge()


def _reject_constant(token: str):
    raise ValueError(f"invalid JSON constant: {token}")


def _parse_json(payload: bytes, default: dict):
    if not payload:
        return default
    return json.loads(payload, parse_constant=_reject_constant)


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
    if not _SLOTS.acquire(blocking=False):
        return JSONResponse({"error": {"message": "too many relay requests in flight"}}, status_code=429)
    try:
        headers = {"Authorization": authorization, "Accept": "application/json", "User-Agent": "Verdict-model-relay/1"}
        if body is not None:
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(url, data=body, method=method, headers=headers)
        opener = urllib.request.build_opener(_NoRedirect)
        deadline = time.monotonic() + TOTAL_SECONDS
        try:
            with opener.open(request, timeout=_remaining(deadline)) as response:
                try:
                    payload = _read_limited(response, MAX_RELAY_RESPONSE, deadline)
                except _TooLarge:
                    return JSONResponse({"error": {"message": "provider response too large"}}, status_code=502)
                except TimeoutError:
                    return JSONResponse({"error": {"message": "provider timed out"}}, status_code=504)
                except (http.client.IncompleteRead, OSError):
                    return JSONResponse({"error": {"message": "provider returned an incomplete response"}}, status_code=502)
                try:
                    parsed = _parse_json(payload, {})
                    return JSONResponse(parsed, status_code=response.status)
                except (ValueError, TypeError):
                    return JSONResponse({"error": {"message": "provider returned invalid JSON"}}, status_code=502)
        except urllib.error.HTTPError as exc:
            status = exc.code if 400 <= exc.code < 600 else 502
            with exc:
                if exc.fp is None:
                    return JSONResponse({"error": {"message": "provider error"}}, status_code=status)
                try:
                    payload = _read_limited(exc.fp, MAX_RELAY_RESPONSE, deadline)
                except _TooLarge:
                    return JSONResponse({"error": {"message": "provider response too large"}}, status_code=502)
                except TimeoutError:
                    return JSONResponse({"error": {"message": "provider timed out"}}, status_code=504)
                except (http.client.IncompleteRead, OSError):
                    return JSONResponse({"error": {"message": "provider returned an incomplete error"}}, status_code=status)
            try:
                parsed = _parse_json(payload, {"error": {"message": "provider error"}})
                # A provider error body is untrusted; never add the key or local details to it.
                return JSONResponse(parsed, status_code=status)
            except (ValueError, TypeError):
                return JSONResponse({"error": {"message": "provider returned a non-JSON error"}}, status_code=status)
        except TimeoutError:
            return JSONResponse({"error": {"message": "provider timed out"}}, status_code=504)
        except urllib.error.URLError as exc:
            if isinstance(exc.reason, TimeoutError):
                return JSONResponse({"error": {"message": "provider timed out"}}, status_code=504)
            return JSONResponse({"error": {"message": "provider unreachable from this server"}}, status_code=502)
        except Exception:
            return JSONResponse({"error": {"message": "provider unreachable from this server"}}, status_code=502)
    finally:
        _SLOTS.release()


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
        body = bytearray()
        async for chunk in request.stream():
            if len(body) + len(chunk) > MAX_RELAY_BODY:
                raise Invalid("relay request too large", code="RELAY_BODY_TOO_LARGE")
            body.extend(chunk)
        target = _target(base, c.settings.model_router_origins, SUFFIX["chat/completions"])
        key = _key(provider_key)
        return await asyncio.to_thread(_forward, "POST", target, key, bytes(body))

    return routes


__all__ = ["router", "MAX_RELAY_BODY", "TOTAL_SECONDS"]
