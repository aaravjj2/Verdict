#!/usr/bin/env python3
"""Rehearse a running hosted showcase: two visitors, own workspaces, no cross-read.

    uv run python tools/rehearse_showcase.py --base http://127.0.0.1:8000

Used against the Docker/Compose stack (CI) and against a local loopback server. It checks the
deployment, not the product screens: container up, migrations applied, seeder reaching the API,
worker processing the disclosures, persona entry, tenant isolation and the generated-cookie refusal.
"""
from __future__ import annotations

import argparse
import json
import sys
import time

import httpx


def wait_ready(client: httpx.Client, timeout: float, label: str) -> dict:
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        response = client.get("/v1/demo/workspace")
        assert response.status_code == 200, f"{label}: {response.status_code} {response.text[:200]}"
        last = response.json()
        if last["status"] == "ready":
            return last
        assert last["status"] != "failed", f"{label}: seeding failed: {last.get('error')}"
        time.sleep(1)
    raise AssertionError(f"{label}: not ready after {timeout}s: {last}")


def enter(client: httpx.Client, base: str, persona: str) -> dict:
    response = client.post("/v1/showcase/enter", json={"persona": persona},
                           headers={"Origin": base, "X-Verdict-Request": "1"})
    assert response.status_code == 200, f"enter {persona}: {response.status_code} {response.text[:300]}"
    return response.json()


def main() -> None:
    ap = argparse.ArgumentParser(prog="rehearse_showcase")
    ap.add_argument("--base", default="http://127.0.0.1:8000")
    ap.add_argument("--timeout", type=float, default=240)
    args = ap.parse_args()
    base = args.base.rstrip("/")
    report: dict = {"base": base, "visitors": []}
    with httpx.Client(base_url=base, timeout=60) as first, httpx.Client(base_url=base, timeout=60) as second:
        a = wait_ready(first, args.timeout, "visitor A")
        b = wait_ready(second, args.timeout, "visitor B")
        assert a["hosted"] is True and b["hosted"] is True
        assert a["tenant_id"] != b["tenant_id"], "two visitors shared one tenant"
        assert len(a["cases"]) == 4 and len(a["personas"]) == 4, a
        assert all("passphrase" not in persona for persona in a["personas"]), "a passphrase was published"
        report["visitors"] = [{"tenant_id": a["tenant_id"], "cases": [c["external_ref"] for c in a["cases"]]},
                              {"tenant_id": b["tenant_id"], "cases": [c["external_ref"] for c in b["cases"]]}]

        # /agent/ reads one shared set of cases, prepared once when the server starts.
        deadline = time.monotonic() + args.timeout
        while not (shared := first.get("/v1/public/cases").json()["items"]) and time.monotonic() < deadline:
            time.sleep(1)
        assert [c["case_ref"] for c in shared] == [c["external_ref"] for c in a["cases"]], shared
        peers = first.get("/agent/agent-manifest.json").json()["allowed_peers"]
        assert not [p for p in peers if "localhost" in p or "[::1]" in p], f"local partner sites published: {peers}"
        report["public_cases"] = len(shared)

        enter(first, base, "closer")
        me = first.get("/v1/me").json()
        assert me["tenant_id"] == a["tenant_id"] and me["role"] == "closer", me
        mine = first.get("/v1/loans?limit=10").json()["items"]
        assert {loan["loan_id"] for loan in mine} == {case["loan_id"] for case in a["cases"]}, mine
        held = first.get(f"/v1/loans/{a['cases'][0]['loan_id']}").json()
        assert held["release_allowed"] is False and held["readiness"] == "HELD", held.get("readiness")
        report["first_visit"] = {"role": me["role"], "loans": len(mine), "held": held["readiness"],
                                 "release_allowed": held["release_allowed"]}

        cross = first.get(f"/v1/loans/{b['cases'][0]['loan_id']}")
        assert cross.status_code in (403, 404), f"cross-tenant read: {cross.status_code}"
        ordinary = first.get("/v1/loans?q=SYN-2026-0001")
        assert ordinary.status_code == 200 and ordinary.json()["items"] == [], "an ordinary loan leaked into a visit"
        report["isolation"] = {"cross_tenant_status": cross.status_code, "ordinary_loan_visible": False}

        # Persona switching stays inside the same tenant and changes role.
        approver = enter(first, base, "approver")
        current = first.get("/v1/me").json()
        assert current["tenant_id"] == a["tenant_id"] and current["role"] == "approver", current
        assert approver.get("lands_on") == "#/approvals", approver
        report["persona_switch"] = {"role": current["role"], "lands_on": approver.get("lands_on")}

        enter(second, base, "counterparty")
        peer = second.get("/v1/me").json()
        assert peer["tenant_id"] == b["tenant_id"] and peer["role"] == "insurance_peer", peer
        report["second_visit"] = {"role": peer["role"]}

        with httpx.Client(base_url=base, timeout=30) as forged:
            forged.cookies.set("verdict_visit", "visit_" + "A" * 43, domain=base.split("//")[1].split(":")[0])
            refused = forged.post("/v1/showcase/enter", json={"persona": "closer"},
                                  headers={"Origin": base, "X-Verdict-Request": "1"})
            assert refused.status_code == 404, f"forged visit accepted: {refused.status_code}"
        report["forged_visit"] = 404
    print(json.dumps(report, indent=2))
    print("Hosted showcase rehearsal passed.")


if __name__ == "__main__":
    main()