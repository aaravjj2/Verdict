#!/usr/bin/env python3
"""Serve the two SIMULATED partner sites, each on its own origin and host name.

  Harborline Insurance     http://localhost:8082/   (peers/hazard_insurance)
  Keystone Title & Escrow  http://[::1]:8083/       (peers/title_escrow)

`tools/serve.py --demo` starts them itself. Run this file only beside another lender on
http://127.0.0.1:8010, the address the checked-in partner files name:

    uv run python tools/serve_peers.py

`--dir OUT` serves the copies tools/render_deployment.py wrote for a deployment instead, on every address, for a
proxy in front (deploy/compose.showcase.yml).
"""

from __future__ import annotations

import argparse
import socket
import sys
import threading
import time
from pathlib import Path
from tempfile import TemporaryDirectory

import uvicorn
from starlette.applications import Starlette
from starlette.datastructures import MutableHeaders
from starlette.routing import Mount
from starlette.staticfiles import StaticFiles

from mortgage.api.app import PUBLIC_AGENT_FILE_RE, SANDBOX_WORKER_CSP
from mortgage.db import ROOT

# setting, folder, address to listen on, preferred port, host name in the origin
SITES = (
    ("INSURANCE_ORIGIN", "hazard_insurance", "127.0.0.1", 8082, "localhost"),
    ("TITLE_ORIGIN", "title_escrow", "::1", 8083, "[::1]"),
)


class PartnerSite:
    """Static files with the headers the agentic-web profile asks a host to send. Framing stays allowed: other
    agent sites open bridge/action-bridge.html."""

    def __init__(self, folder: Path) -> None:
        self.files = Starlette(routes=[Mount("/", StaticFiles(directory=folder, html=True))])

    async def __call__(self, scope, receive, send) -> None:
        async def with_headers(message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers["Cache-Control"] = "no-store"
                headers["X-Content-Type-Options"] = "nosniff"
                if PUBLIC_AGENT_FILE_RE.search(scope["path"]):
                    headers["Access-Control-Allow-Origin"] = "*"
                if scope["path"].endswith("/runtime/sandbox-worker.js"):
                    headers["Content-Security-Policy"] = SANDBOX_WORKER_CSP
            await send(message)

        await self.files(scope, receive, with_headers)


def listen(address: str, port: int) -> socket.socket:
    return socket.create_server((address, port), family=socket.AF_INET6 if ":" in address else socket.AF_INET)


def serve(sock: socket.socket, folder: Path) -> None:
    server = uvicorn.Server(uvicorn.Config(PartnerSite(folder), log_level="warning", lifespan="off"))
    threading.Thread(target=server.run, kwargs={"sockets": [sock]}, name=folder.name, daemon=True).start()


def start_for(public_origin: str) -> tuple[TemporaryDirectory, dict[str, str]]:
    """Serve both partners for a lender at `public_origin`, on spare ports when the usual ones are taken.

    Returns the directory that holds the rendered copies (keep it while serving) and the lender's settings.
    Raises OSError when this machine cannot listen on one of the addresses, for example without IPv6."""
    from render_deployment import render

    socks: list[socket.socket] = []
    try:
        for _, _, address, port, _ in SITES:
            try:
                socks.append(listen(address, port))
            except OSError:
                socks.append(listen(address, 0))
    except OSError:
        for sock in socks:
            sock.close()
        raise
    env = {name: f"http://{host}:{sock.getsockname()[1]}" for (name, _, _, _, host), sock in zip(SITES, socks, strict=True)}
    holder = TemporaryDirectory(prefix="verdict-partners-")
    out = Path(holder.name) / "sites"
    render({"public": public_origin, "insurance": env["INSURANCE_ORIGIN"], "title": env["TITLE_ORIGIN"]}, out)
    for folder, sock in zip(("insurance", "title"), socks, strict=True):
        serve(sock, out / folder)
    return holder, {**env, "FRONTEND_OVERLAY_DIR": str(out / "lender")}


def main() -> None:
    ap = argparse.ArgumentParser(description="Serve the two simulated partner sites.")
    ap.add_argument("--dir", type=Path, help="folder written by tools/render_deployment.py")
    out = ap.parse_args().dir
    for (_, folder, address, port, host), rendered in zip(SITES, ("insurance", "title"), strict=True):
        site = out / rendered if out else ROOT / "peers" / folder
        if not (site / "agent-manifest.json").is_file():
            sys.exit(f"No partner site in {site}")
        try:
            serve(listen("0.0.0.0" if out else address, port), site)
        except OSError as error:
            sys.exit(f"Cannot serve {folder} on port {port}: {error.strerror or error}")
        print(f"Serving {site} on port {port}" if out else f"Open http://{host}:{port}/", flush=True)
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
