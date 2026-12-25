#!/usr/bin/env python3
"""Render the browser files for a deployment's origins.

The checked-in frontend and peer sites name the local origins (lender http://127.0.0.1:8010,
insurer http://localhost:8082, title http://[::1]:8083), which the JS interop tests pin. This
writes copies with the deployment's exact origins instead:

  <out>/lender/     overlay for the API server: FRONTEND_OVERLAY_DIR=<out>/lender
  <out>/insurance/  the complete Harborline site, for the INSURANCE_ORIGIN static host
  <out>/title/      the complete Keystone site, for the TITLE_ORIGIN static host

Origins are validated exactly as the API validates them at startup. The render fails if any
local origin remains or a JSON file no longer parses. Nothing is uploaded anywhere.

Usage:
  uv run python tools/render_deployment.py --public https://lender.example --title https://title.example.net \
      --insurance https://insurer.example.org [--out var/deploy/production]
  (or set PUBLIC_ORIGIN, TITLE_ORIGIN and INSURANCE_ORIGIN and omit the flags)
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
from pathlib import Path

from mortgage.config import ConfigError, check_origin, site_separation
from mortgage.db import ROOT

LOCAL = {"public": "http://127.0.0.1:8010", "insurance": "http://localhost:8082", "title": "http://[::1]:8083"}
LENDER_FILES = ("workspace/agent-manifest.json", "workspace/closing_coordinator.network.json",
                "workspace/closing_coordinator.hocon", "workspace/js/peers.js",
                "agent/agent-manifest.json", "agent/verdict_closing_desk.network.json", "agent/verdict_closing_desk.hocon")
PEER_SITES = {"insurance": ROOT / "peers" / "hazard_insurance", "title": ROOT / "peers" / "title_escrow"}
TEXT_SUFFIXES = {".js", ".json", ".hocon", ".html", ".css", ".txt", ".webmanifest", ".mjs"}


def substitute(text: str, origins: dict[str, str]) -> str:
    for key, local in LOCAL.items():
        text = text.replace(local, origins[key])
    return text


def render(origins: dict[str, str], out: Path) -> dict[str, list[str]]:
    if out.exists():
        shutil.rmtree(out)
    written: dict[str, list[str]] = {"lender": [], "insurance": [], "title": []}
    for rel in LENDER_FILES:
        src, dst = ROOT / "frontend" / rel, out / "lender" / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_text(substitute(src.read_text(encoding="utf-8"), origins), encoding="utf-8", newline="\n")
        written["lender"].append(rel)
    for key, site in PEER_SITES.items():
        shutil.copytree(site, out / key)
        for path in (out / key).rglob("*"):
            if path.is_file() and path.suffix in TEXT_SUFFIXES:
                before = path.read_text(encoding="utf-8")
                after = substitute(before, origins)
                if after != before:
                    path.write_text(after, encoding="utf-8", newline="\n")
                    written[key].append(path.relative_to(out / key).as_posix())
    return written


def verify(out: Path) -> None:
    problems = []
    for path in out.rglob("*"):
        if not path.is_file() or path.suffix not in TEXT_SUFFIXES:
            continue
        text = path.read_text(encoding="utf-8")
        for local in LOCAL.values():
            if local in text:
                problems.append(f"{path.relative_to(out)} still names {local}")
        if path.suffix == ".json":
            try:
                json.loads(text)
            except ValueError as exc:
                problems.append(f"{path.relative_to(out)} is not valid JSON: {exc}")
    if problems:
        sys.exit("render failed:\n  " + "\n  ".join(problems))


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--public", default=os.environ.get("PUBLIC_ORIGIN"))
    ap.add_argument("--title", default=os.environ.get("TITLE_ORIGIN"))
    ap.add_argument("--insurance", default=os.environ.get("INSURANCE_ORIGIN"))
    ap.add_argument("--out", type=Path, default=ROOT / "var" / "deploy" / "production")
    ap.add_argument("--allow-http", action="store_true", help="permit loopback http origins (a local rehearsal)")
    args = ap.parse_args()
    errors: list[str] = []
    origins = {}
    for key, value in (("public", args.public), ("title", args.title), ("insurance", args.insurance)):
        if not value:
            errors.append(f"--{key} (or its environment variable) is required")
            continue
        origin = check_origin(value, key, errors, https_only=not args.allow_http)
        if origin:
            origins[key] = origin
    warnings: list[str] = []
    site_separation(origins, errors, warnings)
    if errors:
        raise SystemExit(str(ConfigError(errors)))
    for w in warnings:
        print(f"warning: {w}", file=sys.stderr)
    written = render(origins, args.out)
    verify(args.out)
    print(json.dumps({"out": str(args.out), "origins": origins, "rewritten": written}, indent=2))


if __name__ == "__main__":
    main()
