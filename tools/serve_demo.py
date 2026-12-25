#!/usr/bin/env python3
"""Serve the merged local demo: API + frontend (same origin) + embedded worker.

Prepares a fresh synthetic database where Scenario A's closing disclosure has already
been uploaded, quarantined, ingested and evaluated through the real services, so the
V3 page opens on live backend state (version 2, HELD, $615 cure).

Usage: uv run python tools/serve_demo.py [--port 8000] [--new-run]
Then open http://127.0.0.1:8000/
"""

from __future__ import annotations

import argparse
import base64

import uvicorn

from mortgage.api.app import create_app
from mortgage.config import DEFAULT_MODEL_ROUTERS, validate
from mortgage.db import ROOT, Database, Settings, new_id
from mortgage.policy.firewall import Principal
from mortgage.seed import bootstrap, seed_run
from mortgage.services import artifacts
from mortgage.services.loans import Ctx
from mortgage.worker.main import Worker

DEMO_DIR = ROOT / "var" / "demo"
# The two simulated peer sites (tools/serve_peers.py). Different host names from the
# workspace, so the runtime's per-host browser storage never reaches them.
INSURANCE_ORIGIN, TITLE_ORIGIN = "http://localhost:8082", "http://[::1]:8083"
PEER_ORIGINS = (INSURANCE_ORIGIN, TITLE_ORIGIN)
# The local scripted model router the browser verifiers use (tools/serve_scripted_router.py).
LOCAL_ROUTERS = ("http://127.0.0.1:8790", "http://localhost:11434")
# The unmodified agentic-web reference sites (tools/serve_reference.py) the interop check discovers.
REFERENCE_SITES = ("http://127.0.0.1:8080", "http://localhost:8081")


def prepare(settings: Settings, db: Database) -> None:
    bootstrap(db)
    seed_run(db, settings, "default")
    closer = Principal("closer-ana", "tenant-demo", "closer", "org-lender", ("*",), "demo closer")
    ctx = Ctx(db, settings, closer, new_id("corr"))
    data = (ROOT / "fixtures" / "synthetic" / "scenario_a" / "closing_disclosure.json").read_bytes()
    artifacts.upload(ctx, artifacts.ObjectStore(settings.artifact_dir), "loan-demo-001", {
        "kind": "closing_disclosure", "mime": "application/json", "filename": "closing_disclosure.json",
        "content_base64": base64.b64encode(data).decode(),
    })
    Worker(db, settings, worker_id="demo-prepare").run_until_idle()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8000)
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--keep", action="store_true", help="reuse the existing demo database (default)")
    mode.add_argument("--new-run", action="store_true", help="create a separate synthetic database and preserve earlier runs")
    args = ap.parse_args()
    demo_dir = DEMO_DIR.parent / "demo-runs" / new_id("run") if args.new_run else DEMO_DIR
    fresh = not (demo_dir / "demo.db").exists()
    settings = Settings(
        database_url=f"sqlite:///{demo_dir / 'demo.db'}", artifact_dir=demo_dir / "artifacts", demo_mode=True,
        view_url_secret=base64.b16encode(new_id("k").encode()), serve_frontend=True, embed_worker=True,
        public_origin=f"http://127.0.0.1:{args.port}", insurance_origin=INSURANCE_ORIGIN, title_origin=TITLE_ORIGIN,
        model_router_origins=(*DEFAULT_MODEL_ROUTERS, *LOCAL_ROUTERS), partner_origins=REFERENCE_SITES,
    )
    validate(settings)
    db = Database(settings.database_url)
    if fresh:
        prepare(settings, db)
    app = create_app(settings, db)
    print(f"Merged demo: http://127.0.0.1:{args.port}/   (opens the 3D Closing Engine; API under /v1, docs at /docs)")
    print(f"Operational workspace: http://127.0.0.1:{args.port}/workspace/   (isolated session per visitor; MCP at /mcp)")
    print(f"Cross-origin API access for the simulated peer sites: {', '.join(PEER_ORIGINS)}")
    uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
