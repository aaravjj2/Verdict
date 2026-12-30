"""A seeded synthetic workspace for `tools/serve.py --demo`.

The demonstration is an ordinary invite-only workspace, not demo mode: an operator-provisioned
organization whose people, cases, evidence request and correction were all created through the
product's own HTTP API, in the same order a closing office would create them. Nothing here writes
loan records directly, so every version, evaluation, receipt and audit entry is the real one.

Only synthetic data is used: the fixture loan terms, its Loan Estimate and the sample Closing
Disclosure that the documents screen also offers. Personas sign in with fixed, published
synthetic passphrases; `mortgage.config.validate` refuses the manifest outside APP_ENV=local.
"""
from __future__ import annotations

import base64
import json
import random
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, timedelta
from pathlib import Path
from typing import Any
from uuid import uuid4

from .db import ROOT, Database, clock

MANIFEST_VERSION = 1
ORGANIZATION = "Harbor & Pine Closing (synthetic)"

PERSONAS: list[dict[str, str]] = [
    {"key": "closer", "role": "closer", "subject": "casey.closer@example.com", "display_name": "Casey Closer",
     "passphrase": "synthetic-closer-passphrase", "lands_on": "#/overview",
     "purpose": "Prepares the file: terms, estimate, disclosure, evidence requests and corrections."},
    {"key": "approver", "role": "approver", "subject": "robin.approver@example.com", "display_name": "Robin Approver",
     "passphrase": "synthetic-approver-passphrase", "lands_on": "#/approvals",
     "purpose": "Decides corrections prepared by someone else. Cannot approve their own."},
    {"key": "admin", "role": "org_admin", "subject": "admin", "display_name": "Avery Administrator",
     "passphrase": "synthetic-admin-passphrase", "lands_on": "#/overview",
     "purpose": "Manages people and access. Holds no closing decision."},
]
COUNTERPARTY = {"key": "counterparty", "role": "insurance_peer", "display_name": "Harborline Insurance",
                "passphrase": "synthetic-insurer-passphrase",
                "purpose": "An outside insurer. Sees only the one binder request it was invited to answer."}

CASES: list[dict[str, str]] = [
    {"external_ref": "SYN-DEMO-0001", "stage": "examine", "persona": "closer",
     "title": "Held: the disclosure does not match the estimate",
     "story": "The Closing Disclosure is applied and examined. Read the findings, then request evidence or prepare a correction."},
    {"external_ref": "SYN-DEMO-0002", "stage": "evidence", "persona": "counterparty",
     "title": "Waiting on the insurer's binder",
     "story": "The bill matches the estimate; only proof of insurance is missing. Harborline Insurance was asked for the hazard-insurance binder. Sign in as the insurer to answer the scoped form."},
    {"external_ref": "SYN-DEMO-0003", "stage": "approval", "persona": "approver",
     "title": "Correction waiting for an independent approver",
     "story": "The binder is on file and the closer prepared the cure-credit correction. Sign in as the approver to decide it."},
    {"external_ref": "SYN-DEMO-0004", "stage": "intake", "persona": "closer",
     "title": "Disclosure not yet received",
     "story": "Terms and Loan Estimate are recorded. Use the sample disclosure on the documents screen to see intake run."},
]
BINDER = {"binder_status": "BOUND", "coverage_amount_minor": 45000000, "annual_premium_minor": 145000,
          "effective_date": "2026-12-01"}  # $450,000 bound before closing: covers the $400,000 principal


# ----------------------------------------------------------------------------- manifest


def read_manifest(path: Path) -> dict[str, Any] | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def write_manifest(path: Path, manifest: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    temporary.replace(path)


def public_view(path: Path) -> dict[str, Any]:
    """What GET /v1/demo/workspace returns. Seeding invitation codes never leave the manifest file."""
    manifest = read_manifest(path)
    if not manifest:
        return {"synthetic": True, "status": "preparing", "personas": [], "cases": []}
    keys = ("key", "role", "subject", "display_name", "passphrase", "lands_on", "purpose")
    return {
        "synthetic": True,
        "status": manifest.get("status", "preparing"),
        "error": manifest.get("error"),
        "organization": manifest.get("organization"),
        "tenant_id": manifest.get("tenant_id"),
        "personas": [{k: p.get(k) for k in keys} for p in manifest.get("personas", [])],
        "cases": manifest.get("cases", []),
    }


def current_cases(db: Database, workspace: dict[str, Any]) -> dict[str, Any]:
    """Show the current stage of the four synthetic examples without publishing their financial records."""
    from .services.loans import DISCLOSURE_HELD, page_rows

    if workspace["status"] != "ready":
        return workspace
    tenant = workspace["tenant_id"]
    ids = [case["loan_id"] for case in workspace["cases"]]
    with db.read() as conn:
        rows = page_rows(conn, f"""SELECT l.loan_id, l.external_ref, l.current_version, l.readiness,
            {DISCLOSURE_HELD} AS intake_hold,
            (SELECT MAX(p.expires_at) FROM proposal p WHERE p.tenant_id = l.tenant_id AND p.loan_id = l.loan_id
             AND p.status = 'PENDING_REVIEW' AND p.expected_version = l.current_version
             AND p.evaluation_id = l.latest_evaluation_id) AS pending_until
            FROM loan l WHERE l.tenant_id = :t AND l.loan_id IN :ids""", tenant, ids)
        tasks = page_rows(conn, """SELECT task_id, loan_id, state, expires_at FROM task
            WHERE tenant_id = :t AND task_id IN :ids""", tenant, [c["task_id"] for c in workspace["cases"] if c.get("task_id")])
    now = clock.iso()
    labels = {"HELD": "Needs correction", "COLLECTING": "Collecting documents", "EVALUATING": "Under review",
              "REVIEW_READY": "Ready for independent confirmation", "READY_FOR_EXTERNAL_REVIEW": "Ready for external review"}
    for case in workspace["cases"]:
        case.pop("story", None)
        case["title"] = "Status unavailable"
        loan = next((l for l in rows if l["loan_id"] == case["loan_id"] and l["external_ref"] == case["external_ref"]), None)
        if not loan:
            continue
        title = labels.get(loan["readiness"], "Under review")
        if loan["intake_hold"]:
            title = "Disclosure under review"
        elif loan["pending_until"] and loan["pending_until"] > now:
            title = "Awaiting independent approval"
        for task in tasks:
            if task["task_id"] == case.get("task_id") and task["loan_id"] == case["loan_id"]:
                title = {"VALIDATED": "Binder recorded", "REJECTED": "Binder rejected"}.get(
                    task["state"], "Binder requested" if task["state"] == "INVITED" and task["expires_at"] > now else "Request closed")
        case["title"] = f"{title} · v{loan['current_version']}"
    return workspace


def provision(db: Database, path: Path) -> dict[str, Any]:
    """Create the organization and its administrator invitation once; later starts reuse them."""
    from .organizations import initialize
    from .services import accounts

    existing = read_manifest(path)
    if existing and existing.get("tenant_id"):
        return existing
    org = initialize(db, ORGANIZATION)
    admin = next(p for p in PERSONAS if p["key"] == "admin")
    invitation = accounts.bootstrap_admin(db, org["tenant_id"], admin["subject"], admin["display_name"])
    manifest = {"version": MANIFEST_VERSION, "status": "preparing", "organization": ORGANIZATION,
                "tenant_id": org["tenant_id"], "admin_invitation": invitation["invitation_code"],
                "personas": [], "cases": []}
    write_manifest(path, manifest)
    return manifest


# ----------------------------------------------------------------------------- HTTP client


BUSY_WAITS = (0.5, 1, 2, 4, 8, 15, 30)  # seconds; a login limit clears within a minute


class SeedError(RuntimeError):
    pass


class Browser:
    """One signed-in person, talking to the API exactly as the workspace frontend does: same-origin
    writes with the X-Verdict-Request marker and the HttpOnly session cookie the server issued."""

    def __init__(self, base: str, origin: str, cookie_name: str, seeder: str | None = None):
        self.base, self.origin, self.cookie_name = base.rstrip("/"), origin, cookie_name
        self.cookie: str | None = None
        self.seeder = seeder  # the hosted showcase's pass for its own sign-ins (showcase.seeder_pass)
        # A real client sends the origin's Host; the API answers 421 to any host outside TRUSTED_HOSTS.
        self.host = _host_of(origin)

    def call(self, method: str, path: str, body: Any = None, *, ok: tuple[int, ...] = (200, 201, 202)) -> Any:
        headers = {"Accept": "application/json", "Origin": self.origin, "X-Verdict-Request": "1"}
        if self.host:
            headers["Host"] = self.host
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        if method != "GET":
            headers["Idempotency-Key"] = f"demo-seed-{uuid4().hex}"
        if self.seeder:
            headers["X-Verdict-Seeder"] = self.seeder
        if self.cookie:
            headers["Cookie"] = f"{self.cookie_name}={self.cookie}"
        request = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        for wait in (*BUSY_WAITS, None):
            try:
                with urllib.request.urlopen(request, timeout=60) as response:
                    status, raw, cookies = response.status, response.read(), response.headers.get_all("Set-Cookie") or []
            except urllib.error.HTTPError as error:
                status, raw, cookies = error.code, error.read(), []
            if status != 429 or wait is None:
                break
            time.sleep(wait + random.random())  # refused before anything happened, so the same request may go again
        for line in cookies:
            name, _, rest = line.partition("=")
            if name.strip() == self.cookie_name:
                self.cookie = rest.split(";", 1)[0] or None
        payload = json.loads(raw) if raw else None
        if status not in ok:
            code = payload.get("code") if isinstance(payload, dict) else None
            raise SeedError(f"{method} {path} returned {status} {code or ''}".strip())
        return payload


def _host_of(origin: str) -> str:
    """The Host header a real client sends for this origin, so the API's trusted-host gate accepts it."""
    return (urllib.parse.urlsplit(origin).netloc or origin).split("//")[-1].strip("/")


def wait_until_healthy(base: str, timeout: float = 60.0, host: str | None = None) -> None:
    # The API answers 421 to any host outside TRUSTED_HOSTS, so a probe without the configured Host
    # would never read as ready and every hosted visit would die at the deadline.
    request_host = (host or "").strip()
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            request = urllib.request.Request(
                base.rstrip("/") + "/readyz", headers={"Host": request_host} if request_host else {}
            )
            with urllib.request.urlopen(request, timeout=5) as response:
                if response.status == 200:
                    return
        except (OSError, urllib.error.URLError):
            pass
        time.sleep(0.25)
    raise SeedError("the API did not become ready")


# ----------------------------------------------------------------------------- seeding


def _fixtures() -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    baseline = json.loads((ROOT / "fixtures" / "synthetic" / "scenario_a" / "loan.json").read_text(encoding="utf-8"))
    terms = {k: baseline["loan"][k] for k in ("closing_date", "principal_minor", "note_rate_pct", "payment_minor", "term_months")}
    # A fixed date goes stale and every demo file then reads "Date passed".
    terms["closing_date"] = max(terms["closing_date"], (date.today() + timedelta(days=10)).isoformat())
    sample = json.loads((ROOT / "frontend" / "samples" / "closing_disclosure.json").read_text(encoding="utf-8"))
    return terms, baseline["disclosures"]["le"], sample


def _matching(sample: dict[str, Any], estimate: dict[str, Any]) -> dict[str, Any]:
    """The sample disclosure charging what was estimated: nothing is owed, so only the insurance is missing."""
    return {**sample, "closing_disclosure": {**sample["closing_disclosure"],
                                             "fees": estimate["fees"], "disclosed": estimate["disclosed"]}}


def _upload(closer: Browser, loan: dict[str, Any], *, kind: str, mime: str, filename: str, data: bytes) -> dict[str, Any]:
    return closer.call("POST", f"/v1/loans/{loan['loan_id']}/artifacts", {
        "kind": kind, "mime": mime, "filename": filename,
        "content_base64": base64.b64encode(data).decode()})


def _wait_processed(closer: Browser, artifact_id: str, expected: str, *, min_fields: int = 0) -> None:
    deadline = time.monotonic() + 90
    while True:
        evidence = closer.call("GET", f"/v1/artifacts/{artifact_id}/evidence")
        state = (evidence.get("processing") or {}).get("state")
        if state == expected and len(evidence.get("fields") or []) >= min_fields:
            return
        if state in ("REJECTED", "FAILED") or time.monotonic() > deadline:
            raise SeedError(f"artifact {artifact_id} ended in {state}; is the worker running?")
        time.sleep(0.2)


def _upload_disclosure(closer: Browser, loan: dict[str, Any], sample: dict[str, Any]) -> list[tuple[str, str]]:
    """Upload the documents screen's own sample disclosure. Returns the artifact and the state to wait for."""
    disclosure = {**sample, "loan_external_ref": loan["external_ref"]}
    receipt = _upload(closer, loan, kind="closing_disclosure", mime="application/json",
                      filename="sample-closing-disclosure.json", data=json.dumps(disclosure, indent=2).encode())
    return [(receipt["artifact_id"], "APPLIED")]


def _upload_disclosure_pdfs(closer: Browser, loan: dict[str, Any]) -> list[tuple[str, str]]:
    """Seed the examine case with its committed Loan Estimate and Closing Disclosure PDFs.

    The estimate lands as evidence only; the disclosure applies as version 2. Both go through the
    ordinary upload endpoint and worker, so every field, receipt and evaluation is the real one.
    """
    directory = ROOT / "fixtures" / "synthetic" / "demonstration"
    return [(_upload(closer, loan, kind=kind, mime="application/pdf", filename=f"{kind}.pdf",
                     data=(directory / f"{kind}.pdf").read_bytes())["artifact_id"], state)
            for kind, state in (("loan_estimate", "EVIDENCE_ONLY"), ("closing_disclosure", "APPLIED"))]


def _examine(closer: Browser, loan: dict[str, Any]) -> None:
    # The intake worker may already have evaluated this version.
    if not loan["latest_evaluation_id"]:
        closer.call("POST", f"/v1/loans/{loan['loan_id']}/evaluations", {"expected_version": loan["version"]})


def _propose_correction(closer: Browser, loan_id: str) -> dict[str, Any]:
    preview = closer.call("GET", f"/v1/loans/{loan_id}/correction-preview")
    if not preview.get("suggested_ops"):
        raise SeedError("the examination did not suggest a correction for the approval case")
    return closer.call("POST", f"/v1/loans/{loan_id}/proposals", {
        "action_type": "CORRECTION", "expected_version": preview["expected_version"],
        "evaluation_id": preview["evaluation_id"], "ops": preview["suggested_ops"],
        "reason": "Zero-tolerance cure credit per reconciliation"})


def renew_lapsed_correction(base: str, origin: str, manifest: dict[str, Any],
                            cookie_name: str = "verdict_workspace") -> str | None:
    """Submit the approval case's correction again, as the closer, once its approval window has passed.

    Returns when the waiting correction lapses, or None when a person has decided it or changed the case:
    from then on the demonstration leaves that case alone.
    """
    loan_id = next(c["loan_id"] for c in manifest["cases"] if c["stage"] == "approval")
    person = next(p for p in manifest["personas"] if p["key"] == "closer")
    closer = Browser(base, origin, cookie_name, manifest.get("seeder"))
    closer.call("POST", "/v1/session/login", {"tenant_id": manifest["tenant_id"], "subject": person["subject"],
                                              "passphrase": person["passphrase"]})
    try:
        latest = closer.call("GET", f"/v1/loans/{loan_id}/proposals")["items"][-1]
        if latest["status"] == "PENDING_REVIEW":
            return latest["expires_at"]
        version = closer.call("GET", f"/v1/loans/{loan_id}")["version"]
        if latest["status"] != "EXPIRED" or latest["expected_version"] != version:
            return None
        return _propose_correction(closer, loan_id)["expires_at"]
    finally:
        closer.call("POST", "/v1/session/logout", ok=(204,))


def seed_over_http(base: str, origin: str, path: Path, cookie_name: str = "verdict_workspace", log=print) -> dict[str, Any]:
    """Run the closing office's first afternoon through the API and record what it produced."""
    manifest = read_manifest(path)
    if not manifest or not manifest.get("tenant_id"):
        raise SeedError("provision() must run first")
    ready = seed_workspace_http(base, origin, manifest, cookie_name=cookie_name, log=log)
    write_manifest(path, ready)
    return ready


def seed_workspace_http(base: str, origin: str, manifest: dict[str, Any], *,
                        cookie_name: str = "verdict_workspace", log=print) -> dict[str, Any]:
    """Seed one already-provisioned tenant (a manifest dict, not a file) through the ordinary API.

    The hosted showcase calls this with its visitor's own tenant and its own derived passphrases; the
    local demonstration calls it with the manifest file. Nothing writes loan records directly.
    """
    if manifest.get("status") == "ready":
        return manifest
    if manifest.get("personas"):
        raise SeedError("an earlier seeding run stopped part-way; start again with --demo --reset")
    tenant = manifest["tenant_id"]
    wait_until_healthy(base, host=_host_of(origin))
    terms, estimate, sample = _fixtures()
    people = {p["key"]: dict(p) for p in (manifest.get("people") or PERSONAS)}
    counterparty = people.get("counterparty") or COUNTERPARTY

    def browser() -> Browser:
        return Browser(base, origin, cookie_name, manifest.get("seeder"))

    admin = browser()
    admin.call("POST", "/v1/invitations/accept", {"invitation_code": manifest["admin_invitation"],
                                                   "passphrase": people["admin"]["passphrase"]})

    def enroll(key: str) -> Browser:
        person = people[key]
        code = admin.call("POST", "/v1/organization/invitations", {
            "subject": person["subject"], "display_name": person["display_name"], "role": person["role"]})["invitation_code"]
        member = browser()
        member.call("POST", "/v1/invitations/accept", {"invitation_code": code, "passphrase": person["passphrase"]})
        return member

    closer = enroll("closer")
    cases: list[dict[str, Any]] = []
    loans: dict[str, dict[str, Any]] = {}
    for case in CASES:
        loans[case["stage"]] = closer.call("POST", "/v1/loans", {
            "external_ref": case["external_ref"], "terms": terms, "loan_estimate": estimate})
    # Let the worker read the documents while the approver enrolls.
    disclosed = ("examine", "evidence", "approval")
    uploads = {"examine": _upload_disclosure_pdfs(closer, loans["examine"]),
               "evidence": _upload_disclosure(closer, loans["evidence"], _matching(sample, estimate)),
               "approval": _upload_disclosure(closer, loans["approval"], sample)}
    approver = enroll("approver")
    log("demo: people enrolled (administrator, closer, approver)")
    for stage in disclosed:
        for artifact_id, state in uploads[stage]:
            _wait_processed(closer, artifact_id, state, min_fields=1)
    current = {loan["loan_id"]: loan for loan in closer.call("GET", "/v1/loans")["items"]}
    for stage in disclosed:
        _examine(closer, current[loans[stage]["loan_id"]])
    log("demo: disclosures applied and examined")

    # The insurer is invited to one task; the persona's subject is the server-issued task login.
    invited = closer.call("POST", f"/v1/loans/{loans['evidence']['loan_id']}/counterparty-invitations",
                          {"display_name": counterparty["display_name"], "kind": "INSURANCE_BINDER"})
    insurer = browser()
    insurer.call("POST", "/v1/invitations/accept", {"invitation_code": invited["invitation_code"],
                                                     "passphrase": counterparty["passphrase"]})
    people["counterparty"] = {**counterparty, "subject": invited["login_subject"],
                              "lands_on": f"#/task/{invited['task_id']}"}

    # On the approval case a second insurer answers, and the closer prepares the correction.
    answered = closer.call("POST", f"/v1/loans/{loans['approval']['loan_id']}/counterparty-invitations",
                           {"display_name": "Harborline Insurance (binder desk)", "kind": "INSURANCE_BINDER"})
    responder = browser()
    responder.call("POST", "/v1/invitations/accept", {"invitation_code": answered["invitation_code"],
                                                       "passphrase": people.get("responder", {}).get("passphrase")
                                                       or "synthetic-binder-desk-passphrase"})
    responder.call("POST", f"/v1/tasks/{answered['task_id']}/submissions", {"fields": BINDER})
    responder.call("POST", "/v1/session/logout", ok=(204,))
    approval_id = loans["approval"]["loan_id"]
    # Examine again on the current version, so the correction answers the record that now holds the binder.
    _examine(closer, closer.call("GET", f"/v1/loans/{approval_id}"))
    proposal = _propose_correction(closer, approval_id)
    log("demo: evidence requested, binder received, correction waiting for approval")

    extra = {"evidence": {"task_id": invited["task_id"]}, "approval": {"proposal_id": proposal["proposal_id"]}}
    for case in CASES:
        loan = loans[case["stage"]]
        cases.append({**case, "loan_id": loan["loan_id"], **extra.get(case["stage"], {})})
    for session in (admin, closer, approver, insurer):
        session.call("POST", "/v1/session/logout", ok=(204,))
    order = ("closer", "approver", "counterparty", "admin")
    manifest.update(status="ready", personas=[people[k] for k in order if k in people], cases=cases)
    manifest.pop("admin_invitation", None)
    log(f"demo: ready · organization {tenant}")
    return manifest
