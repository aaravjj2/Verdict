#!/usr/bin/env python3
"""Verdict release launcher: one process for the API, the product frontend and its worker.

This is the single documented entry point for the release tree. It reads the same environment
variables the deployment image uses (see .env.example and PORTABILITY.md), applies the database
migrations, mounts the product frontend on the API's own origin, and starts the background worker
as a separate process against the same database.

    uv run python tools/serve.py                     # http://127.0.0.1:8100/
    uv run python tools/serve.py --port 8100 --data var/data --no-worker

Why one origin: the workspace session cookie is HttpOnly + SameSite=Strict and the API refuses a
browser write whose Origin is not its own base URL, so the product and the API must share an
origin unless the frontend is configured with an explicit `apiOrigin` (frontend/config.js).

Nothing here is specific to a machine, a shell or a drive letter. Paths come from DATABASE_URL,
ARTIFACT_DIR and the current working directory.
"""
from __future__ import annotations

import argparse
import os
import secrets
import shutil
import signal
import subprocess
import sys
import threading
import time
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

import uvicorn
from fastapi.staticfiles import StaticFiles

from mortgage.api.app import create_app
from mortgage.db import ROOT, Database, Settings, clock


def load_dotenv(path: Path) -> None:
    """Read KEY=VALUE lines from an optional .env into the environment (existing values win).

    No expansion, no quoting rules beyond stripping one pair of surrounding quotes: the file is
    deployment configuration, and the same file works for `docker compose --env-file` and here.
    """
    if not path.is_file():
        return
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        if key and key not in os.environ:
            os.environ[key] = value.strip().strip('"').strip("'")


def build_app(settings: Settings, db: Database | None = None):
    """The API with the product frontend on the same origin, mounted last so /v1 keeps precedence."""
    app = create_app(settings, db or Database(settings.database_url))
    static = StaticFiles(directory=ROOT / "frontend", html=True)
    if settings.frontend_overlay_dir is not None and settings.frontend_overlay_dir.is_dir():
        # A rendered deployment overlays per-environment files in front of the shipped ones.
        static.all_directories = [settings.frontend_overlay_dir, ROOT / "frontend"]
    app.mount("/", static, name="frontend")
    return app


# Everything `--demo` itself writes into its directory. Anything else means the directory is not only a
# demonstration, so --reset leaves it alone rather than deleting files it did not create.
DEMO_ENTRIES = frozenset({"demo.json", "demo.tmp", "verdict.db", "verdict.db-journal", "verdict.db-wal",
                          "verdict.db-shm", "artifacts", "outbox"})
LOOPBACK = frozenset({"127.0.0.1", "::1", "localhost"})


def reset_demo_directory(data: Path) -> None:
    """Remove a demonstration workspace, refusing any directory that is not provably one.

    A directory qualifies only when its manifest names the synthetic organization and it holds nothing
    but what the demonstration writes. Symbolic links, the repository itself and filesystem roots are
    refused outright."""
    from mortgage.demo_workspace import ORGANIZATION, read_manifest

    if not data.exists():
        return
    if data.is_symlink():
        raise SystemExit(f"--reset refused: {data} is a symbolic link")
    resolved = data.resolve()
    if resolved in {ROOT.resolve(), Path.home().resolve(), Path(resolved.anchor)}:
        raise SystemExit(f"--reset refused: {data} is not a demonstration directory")
    entries = {entry.name for entry in data.iterdir()}
    if not entries:
        data.rmdir()
        return
    manifest = read_manifest(data / "demo.json") or {}
    if manifest.get("organization") != ORGANIZATION or "tenant_id" not in manifest:
        raise SystemExit(f"--reset refused: {data} is not a demonstration workspace (no synthetic demo.json)")
    unexpected = sorted(entries - DEMO_ENTRIES)
    if unexpected:
        raise SystemExit(f"--reset refused: {data} also holds {', '.join(unexpected[:5])}, which --demo did not create")
    shutil.rmtree(data)


def start_demo_partners(public_origin: str) -> TemporaryDirectory | None:
    """Serve the simulated insurer and title company too, so the public agent has someone to ask.

    Skipped when the operator names partner sites, or when the lender does not use the one loopback name
    the partners leave free: the three must be separate sites. Returns the directory to keep while serving."""
    if any(os.environ.get(name) for name in ("INSURANCE_ORIGIN", "TITLE_ORIGIN", "FRONTEND_OVERLAY_DIR")):
        return None
    if urlsplit(public_origin).hostname != "127.0.0.1":
        print("demo: partner sites not started; they need the demonstration on 127.0.0.1", file=sys.stderr)
        return None
    from serve_peers import start_for
    try:
        holder, env = start_for(public_origin)
    except OSError as error:  # no IPv6, for example: everything but asking a partner still works
        print(f"demo: partner sites not started: {error}", file=sys.stderr)
        return None
    os.environ.update(env)
    print(f"demo: simulated partner sites at {env['INSURANCE_ORIGIN']} and {env['TITLE_ORIGIN']}")
    return holder


def start_demo_seeding(settings: Settings, port: int, *, worker_running: bool) -> None:
    """Provision the synthetic organization now; seed its people and cases over HTTP once the API answers."""
    from mortgage import demo_workspace

    manifest_path = settings.synthetic_demo_manifest
    db = Database(settings.database_url)
    db.migrate()
    manifest = demo_workspace.provision(db, manifest_path)
    db.engine.dispose()
    ready = manifest.get("status") == "ready"
    if ready:
        print(f"demo: synthetic workspace ready · sign in at {settings.public_origin}/signin.html")
    elif not worker_running:
        print("demo: seeding needs the worker; start it yourself (python -m mortgage.worker.main)", file=sys.stderr)

    base = f"http://127.0.0.1:{port}"

    def keep_correction_waiting() -> None:
        """A correction lapses an hour after it is proposed; keep one waiting until a person decides it."""
        try:
            demo_workspace.wait_until_healthy(base, host=urlsplit(settings.public_origin).netloc)
            while until := demo_workspace.renew_lapsed_correction(base, settings.public_origin,
                                                                  demo_workspace.read_manifest(manifest_path)):
                while clock.iso() <= until:  # short sleeps: a laptop that slept catches up on waking
                    time.sleep(15)
        except Exception as error:  # the demonstration still works; only this case needs a new proposal
            print(f"demo: the waiting correction is no longer renewed: {error}", file=sys.stderr)

    def seed() -> None:
        if ready:
            keep_correction_waiting()
            return
        try:
            demo_workspace.seed_over_http(base, settings.public_origin, manifest_path)
            print(f"demo: sign in at {settings.public_origin}/signin.html and choose a synthetic role")
        except Exception as error:  # the server stays up; the sign-in page reports the failure
            current = demo_workspace.read_manifest(manifest_path) or {}
            demo_workspace.write_manifest(manifest_path, {**current, "status": "failed", "error": str(error)})
            print(f"demo: seeding failed: {error}", file=sys.stderr)
            return
        keep_correction_waiting()

    threading.Thread(target=seed, name="demo-seed", daemon=True).start()


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(prog="serve", description="Run the Verdict release (API + frontend + worker).")
    ap.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"),
                    help="bind address; keep the loopback default unless a proxy fronts this process")
    ap.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8100")))
    ap.add_argument("--data", type=Path, default=None,
                    help="directory for the default SQLite database and artifact store")
    ap.add_argument("--no-worker", action="store_true", help="do not start the worker (run it yourself)")
    ap.add_argument("--reload", action="store_true", help="development only: reload on source changes")
    ap.add_argument("--demo", action="store_true",
                    help="synthetic demonstration: a separate seeded workspace (var/demo) with one-click synthetic roles")
    ap.add_argument("--showcase", action="store_true",
                    help="hosted showcase rehearsal: one isolated synthetic organization per visitor (var/showcase)")
    ap.add_argument("--reset", action="store_true", help="with --demo: discard the demonstration workspace and seed it again")
    args = ap.parse_args(argv)

    load_dotenv(Path(os.environ.get("ENV_FILE", ROOT / ".env")))
    partners = None
    if args.showcase and args.demo:
        raise SystemExit("--demo and --showcase are separate deployments; choose one")
    if not args.demo and os.environ.get("SYNTHETIC_DEMO_MANIFEST", "").strip():
        raise SystemExit("SYNTHETIC_DEMO_MANIFEST requires --demo; refusing to seed the ordinary workspace")
    # The shipped product is the invite-only workspace: cookie sessions, no demo tokens, no seed data.
    os.environ.setdefault("DEMO_MODE", "false")
    if args.showcase:
        # Same product, one origin: each visit seeds its own organization through this API.
        if args.host not in LOOPBACK:
            raise SystemExit(f"--showcase binds to loopback only locally (got --host {args.host}); deploy with deploy/compose.showcase.yml")
        data = args.data or ROOT / "var" / "showcase"
        data.mkdir(parents=True, exist_ok=True)
        os.environ.update(DEMO_MODE="false", SHOWCASE_MODE="true", SERVE_FRONTEND="true", APP_ENV="local",
                          STATIC_DEMO_TOKENS="false", DATABASE_URL=f"sqlite:///{data / 'verdict.db'}",
                          ARTIFACT_DIR=str(data / "artifacts"),
                          PUBLIC_ORIGIN=f"http://{args.host}:{args.port}",
                          SHOWCASE_SEED_BASE=f"http://127.0.0.1:{args.port}")
        # Every visitor's persona passphrase is derived from this key, and the worker must agree.
        os.environ.setdefault("VIEW_URL_SECRET", secrets.token_hex(32))
    elif args.demo:
        # The demonstration publishes synthetic passphrases to whoever can reach it: loopback only.
        if args.host not in LOOPBACK:
            raise SystemExit(f"--demo binds to loopback only (got --host {args.host}); it publishes synthetic sign-in passphrases")
        # Never the operator's own database: the demonstration lives in its own directory.
        data = args.data or ROOT / "var" / "demo"
        # Explicit --data must not turn an existing ordinary workspace into a demonstration.
        if data.is_symlink() or data.resolve() in {ROOT.resolve(), Path.home().resolve(), Path(data.resolve().anchor)}:
            raise SystemExit("--demo refused: not a dedicated demonstration directory")
        if data.exists():
            if not data.is_dir():
                raise SystemExit("--demo refused: data path is not a directory")
            entries = list(data.iterdir())
            if entries:
                from mortgage.demo_workspace import ORGANIZATION, read_manifest
                manifest = read_manifest(data / "demo.json") or {}
                if (manifest.get("organization") != ORGANIZATION or "tenant_id" not in manifest
                        or any(entry.name not in DEMO_ENTRIES or entry.is_symlink() for entry in entries)):
                    raise SystemExit("--demo refused: existing data directory is not a dedicated demonstration workspace")
        if args.reset:
            reset_demo_directory(data)
        os.environ.update(DEMO_MODE="false", APP_ENV="local", DATABASE_URL=f"sqlite:///{data / 'verdict.db'}",
                          ARTIFACT_DIR=str(data / "artifacts"), SYNTHETIC_DEMO_MANIFEST=str(data / "demo.json"))
        os.environ.setdefault("STATIC_DEMO_TOKENS", "false")
        partners = start_demo_partners(os.environ.get("PUBLIC_ORIGIN") or f"http://{args.host}:{args.port}")
    elif args.data is not None:
        data = args.data
        os.environ.setdefault("DATABASE_URL", f"sqlite:///{data / 'verdict.db'}")
        os.environ.setdefault("ARTIFACT_DIR", str(data / "artifacts"))
    settings = Settings.from_env()

    # A browser write is accepted only from this origin, so the origin must be known up front.
    origin = settings.public_origin or f"http://{args.host}:{args.port}"
    settings = replace(settings, public_origin=origin)

    settings.artifact_dir.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    env.update(DATABASE_URL=settings.database_url, ARTIFACT_DIR=str(settings.artifact_dir),
               DEMO_MODE="true" if settings.demo_mode else "false", PUBLIC_ORIGIN=origin,
               VIEW_URL_SECRET=settings.view_url_secret.decode() if settings.view_url_secret else "",
               SHOWCASE_MODE="true" if settings.showcase_mode else "false",
               SHOWCASE_SEED_BASE=settings.showcase_seed_base or origin,
               APP_ENV=settings.app_env, PYTHONPATH=str(ROOT / "src"))
    os.environ.update({k: env[k] for k in ("DATABASE_URL", "ARTIFACT_DIR", "DEMO_MODE", "PUBLIC_ORIGIN", "APP_ENV")})

    try:
        app = build_app(settings)
    except Exception as error:  # configuration errors are the operator's to read, not a traceback wall
        print(f"Verdict did not start: {error}", file=sys.stderr)
        raise SystemExit(2) from None

    worker = None
    if not args.no_worker:
        worker = subprocess.Popen([sys.executable, "-m", "mortgage.worker.main"], cwd=str(ROOT), env=env)
        print(f"worker: pid {worker.pid} (separate process, same database)")

    if settings.synthetic_demo_manifest is not None:
        start_demo_seeding(settings, args.port, worker_running=worker is not None)

    def stop(signum, frame):  # graceful shutdown: the server drains, then the worker is asked to stop
        raise KeyboardInterrupt

    for name in ("SIGTERM", "SIGINT", "SIGBREAK"):
        if hasattr(signal, name):
            try:
                signal.signal(getattr(signal, name), stop)
            except (ValueError, OSError):  # not the main thread
                pass

    print(f"verdict: {origin}  (frontend /, api /v1, health /healthz, readiness /readyz)")
    print(f"database: {settings.database_url}\nartifacts: {settings.artifact_dir}")
    try:
        uvicorn.run(app, host=args.host, port=args.port, log_level="warning")
    finally:
        if worker is not None:
            worker.terminate()
            try:
                worker.wait(timeout=15)
            except subprocess.TimeoutExpired:  # the worker is lease-based; a hard stop is safe, state is durable
                worker.kill()
        if partners is not None:
            partners.cleanup()


if __name__ == "__main__":
    main()
