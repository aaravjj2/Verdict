"""MCP (streamable HTTP) adapter over the capability gateway.

Authentication is an agent-run token (`Authorization: Bearer run_...`) that a human issued
with an explicit capability list. `tools/list` returns exactly the run's approved
capabilities; `tools/call` goes through `agents.invoke`, the same code path as the REST
`/v1/agent-runs/{id}/invocations` endpoint and the website actions, so budgets, audit,
the policy firewall and the approval protocol are identical on every surface.
"""

from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager
from typing import TYPE_CHECKING, Any

import anyio

from .. import gateway
from ..db import Database, Settings, clock, loads, new_id, one
from ..errors import DomainError, Unauthenticated
from ..policy.firewall import Principal
from ..services import agents, sessions
from ..services.loans import Ctx

if TYPE_CHECKING:
    from mcp.server.streamable_http_manager import StreamableHTTPSessionManager


def _principal(db: Database, request: Any, *, demo_mode: bool | None = None) -> Principal:
    header = request.headers.get("authorization", "") if request is not None else ""
    token = header.removeprefix("Bearer ").strip() if header.startswith("Bearer ") else ""
    if not token.startswith("run_"):
        raise Unauthenticated("MCP requires an agent-run token (Authorization: Bearer run_...)")
    with db.read() as conn:
        try:
            return sessions.resolve_token(conn, token, demo_mode=demo_mode)
        except Unauthenticated:
            # Only the holder of this exact token learns that its run is over.
            run = one(conn, """SELECT r.state, r.deadline_at FROM credential c
                               JOIN agent_run r ON r.tenant_id = c.tenant_id AND r.run_id = c.run_id
                               WHERE c.token_hash = :h AND c.kind = 'agent_run'""", h=sessions.token_digest(token))
            if run and (run["state"] in agents.TERMINAL or clock.iso() >= run["deadline_at"]):
                raise Unauthenticated(ended(run["state"] if run["state"] in agents.TERMINAL else "DEADLINE_EXCEEDED"), code="RUN_ENDED") from None
            raise


def ended(state: str) -> str:
    return (f"This run has ended ({state}). Its access has stopped, and nothing more can be done with it. "
            "Ask the person who authorized it for a new run.")


def _split_host_header(raw_host: str) -> tuple[str, str | None] | None:
    raw = (raw_host or "").strip().lower()
    if not raw or any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F for ch in raw):
        return None
    if raw.startswith("["):
        end = raw.find("]")
        if end <= 1:
            return None
        host_part = raw[: end + 1]
        rest = raw[end + 1 :]
        if rest == "":
            port_part = None
        elif rest.startswith(":"):
            port_part = rest[1:]
        else:
            return None
    elif ":" in raw:
        if raw.count(":") > 1:
            return None
        host_part, port_part = raw.split(":", 1)
        if not host_part:
            return None
    else:
        host_part, port_part = raw, None
    if port_part is not None:
        if len(port_part) > 5 or not port_part.isascii() or not port_part.isdigit():
            return None
        if not 1 <= int(port_part) <= 65535:
            return None
    return host_part, port_part


def host_allowed(host: str, patterns: list[str]) -> bool:
    parsed = _split_host_header(host)
    if parsed is None:
        return False
    host_part, port_part = parsed
    full = f"{host_part}:{port_part}" if port_part is not None else host_part
    for raw_pat in patterns:
        pat = (raw_pat or "").strip().lower()
        if not pat:
            continue
        if pat.endswith(":*"):
            if port_part is not None and host_part == pat[:-2]:
                return True
        elif full == pat:
            return True
    return False


def authenticate_http(db: Database, headers: dict[str, str], *, demo_mode: bool | None = None) -> Principal:
    """Resolve and validate the run-scoped bearer credential before MCP transport sees the request."""
    class _Req:
        def __init__(self, h: dict[str, str]):
            self.headers = h
    return _principal(db, _Req(headers), demo_mode=demo_mode)


@asynccontextmanager
async def transport(db: Database, settings: Settings, allowed_hosts: list[str]):
    """One manager per lifespan. Only an authorized MCP request needs the SDK on the showcase."""
    manager = None
    lock = asyncio.Lock()
    stop = asyncio.Event()

    async def serve(*, task_status):
        instance = await asyncio.to_thread(build, db, settings, allowed_hosts)
        async with instance.run():
            task_status.started(instance)
            await stop.wait()

    async def get_manager():
        nonlocal manager
        async with lock:
            if manager is None:
                manager = await group.start(serve)
        return manager

    async with anyio.create_task_group() as group:
        if not settings.showcase_mode:
            await get_manager()
        try:
            yield get_manager
        finally:
            stop.set()


def build(db: Database, settings: Settings, allowed_hosts: list[str]) -> StreamableHTTPSessionManager:
    import mcp.types as types
    from mcp.server.lowlevel import Server
    from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
    from mcp.server.transport_security import TransportSecuritySettings

    def _text(payload: dict[str, Any], is_error: bool) -> types.CallToolResult:
        return types.CallToolResult(content=[types.TextContent(type="text", text=json.dumps(payload, default=str))],
                                    structured_content=payload, is_error=is_error)

    async def list_tools(ctx, params) -> types.ListToolsResult:
        p = _principal(db, ctx.request, demo_mode=settings.demo_mode)
        with db.read() as conn:
            run = one(conn, """SELECT r.agent_kind, r.approved_capabilities_json, r.network_name, r.inference_json, r.loan_id, l.external_ref
                               FROM agent_run r LEFT JOIN loan l ON l.tenant_id = r.tenant_id AND l.loan_id = r.loan_id
                               WHERE r.tenant_id = :t AND r.run_id = :r""", t=p.tenant_id, r=p.run_id)
        approved = set(loads(run["approved_capabilities_json"])) if run else set()
        if run and gateway.is_evidence_review(run):
            approved.intersection_update(gateway.REVIEW_READS)
        tools = []
        for cap in gateway.capabilities_for(run["agent_kind"] if run else ""):
            if cap.name not in approved:
                continue
            schema = cap.input_schema()
            if run["loan_id"] and "loan_id" in schema["properties"]:
                # The run works on one loan, and this list is the only place an outside agent can learn which.
                schema["properties"]["loan_id"].update(
                    enum=[run["loan_id"]], description=f"The one loan this run is authorized for ({run['external_ref']}).")
            tools.append(types.Tool(
                name=cap.name, description=cap.description, input_schema=schema, output_schema=None,
                annotations=types.ToolAnnotations(read_only_hint=cap.classification == "read", destructive_hint=False,
                                                  idempotent_hint=cap.classification == "read", open_world_hint=False)))
        return types.ListToolsResult(tools=tools)

    async def call_tool(ctx, params: types.CallToolRequestParams) -> types.CallToolResult:
        try:
            p = _principal(db, ctx.request, demo_mode=settings.demo_mode)
        except DomainError as exc:
            return _text({"ok": False, "code": exc.code, "message": exc.message}, True)
        meta = params.meta.model_dump() if params.meta is not None and hasattr(params.meta, "model_dump") else (params.meta or {})
        idem = meta.get("idempotency_key") if isinstance(meta, dict) else None
        c = Ctx(db, settings, p, new_id("corr"))
        try:
            receipt = await asyncio.to_thread(agents.invoke, c, p.run_id, {"tool": params.name, "agent": "mcp-client",
                                                                            "arguments": dict(params.arguments or {})}, idem)
        except DomainError as exc:
            return _text({"ok": False, "code": exc.code, "message": exc.message, "details": exc.details}, True)
        if receipt.get("run_state") in agents.TERMINAL:
            receipt = {**receipt, "run_ended": ended(receipt["run_state"])}
        return _text(receipt, receipt.get("status") != "SUCCEEDED")

    server = Server("mortgage-closing-gateway", version="0.2.0",
                    instructions="Synthetic mortgage closing coordination. Capabilities are scoped to one human-authorized run. "
                                 "No capability can approve, release funds, deliver disclosures or change payment destinations.",
                    on_list_tools=list_tools, on_call_tool=call_tool)
    security = TransportSecuritySettings(enable_dns_rebinding_protection=True, allowed_hosts=allowed_hosts,
                                         allowed_origins=[o for o in (settings.public_origin, *settings.allowed_cors_origins) if o])
    return StreamableHTTPSessionManager(app=server, json_response=True, stateless=True, security_settings=security)
