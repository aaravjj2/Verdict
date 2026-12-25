#!/usr/bin/env python3
"""Release acceptance: the shipped product frontend against the shipped backend.

This drives the frontend that ships in `frontend/` (the R18 workspace, the production landing page and
the dossier introduction) through one complete synthetic closing, using `tools/serve.py` — the same
launcher the operator uses — on its own loopback port with a disposable database and artifact store.

    uv run --with playwright python tools/verify_release.py [--out evidence/release] [--keep-open]

Covered, in order:
  1  the introduction: the production film plays, and /dossier/ serves the original dossier
  2  administrator onboarding: an invitation is accepted and the first account enters the workspace
  3  staff invitations issued from the People screen
  4  guided loan creation (terms + Loan Estimate = version 1)
  5  document intake: the Closing Disclosure is uploaded and processed to version 2
  6  financial examination: the server's tolerance findings and cure are on screen
  7  a scoped evidence request, with its single-use handoff code
  8  the counterparty accepts the code, submits only the permitted fields and reads a server receipt
  9  correction preparation by the closer, then independent approval by a different account
  10 audit history: the hash chain verifies on the server's answer
  11 task-scoped revocation: the request ends, the counterparty loses access, history is preserved
  12 restart recovery: the same database reopened, the case and its chain intact

Every assertion reads either a rendered screen or the same JSON that screen renders. Nothing here
opens an existing database: the run creates its own TemporaryDirectory.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import socket
import sys
import threading
import time
from pathlib import Path
from tempfile import TemporaryDirectory

import uvicorn

from mortgage.db import ROOT, Database, Settings
from mortgage.organizations import initialize
from mortgage.services import accounts

sys.path.insert(0, str(ROOT / "tools"))
from serve import build_app  # noqa: E402  (the release launcher, not a test double)

PASS = "synthetic-passphrase-2026"
CHROME = os.environ.get("MORTGAGE_CHROME") or None  # None: the browser `playwright install chromium` provides


class Server:
    """One launcher instance on its own port, restartable against the same database."""

    def __init__(self, settings: Settings, port: int = 0):
        self.settings = settings
        sock = socket.socket()
        # Linux frees the port for restart() only if this first listener allows reuse too.
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("127.0.0.1", port))
        self.port = sock.getsockname()[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.sock = sock
        self.db = Database(settings.database_url)
        self.server = uvicorn.Server(uvicorn.Config(build_app(settings, self.db), log_level="warning", access_log=False))
        self.thread = threading.Thread(target=self.server.run, kwargs={"sockets": [sock]}, daemon=True)
        self.stopped = False

    def start(self) -> "Server":
        self.thread.start()
        for _ in range(400):
            if self.server.started:
                return self
            time.sleep(0.05)
        raise RuntimeError("the release launcher did not start")

    def stop(self, keep_socket: bool = False) -> None:
        """Shut the application down. A restart reuses the same socket and the same database file."""
        if self.stopped:
            return
        self.stopped = True
        self.server.should_exit = True
        self.thread.join(timeout=30)
        if not keep_socket:
            self.sock.close()
        self.db.engine.dispose()

    def restart(self) -> "Server":
        """Stop and start again on the same origin, against the same database file.

        uvicorn closes the listener it was handed and a Server instance cannot run twice, so the
        socket is rebuilt on the same port; the origin (and therefore the same-origin cookie rules)
        stays exactly as it was.
        """
        self.stop()
        self.stopped = False
        for _ in range(100):
            sock = socket.socket()
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                sock.bind(("127.0.0.1", self.port))
                self.sock = sock
                break
            except OSError:
                sock.close()
                time.sleep(0.1)
        else:  # pragma: no cover - the port is ours and the previous listener is closed
            raise RuntimeError(f"could not rebind 127.0.0.1:{self.port}")
        self.db = Database(self.settings.database_url)
        self.server = uvicorn.Server(uvicorn.Config(build_app(self.settings, self.db), log_level="warning", access_log=False))
        self.thread = threading.Thread(target=self.server.run, kwargs={"sockets": [self.sock]}, daemon=True)
        return self.start()


def context(browser, width: int = 1440, height: int = 900):
    return browser.new_context(viewport={"width": width, "height": height}, reduced_motion="reduce")


def jget(page, path: str):
    return page.evaluate("async (path) => (await fetch(path, { headers: { Accept: 'application/json' } })).json()", path)


def jcall(page, path: str, method: str = "POST", body: dict | None = None, key: str | None = None):
    """Call the API with the browser's own session cookie; no test credential is injected."""
    return page.evaluate(
        """async ([path, method, body, key]) => {
             const headers = { 'Content-Type': 'application/json', 'X-Verdict-Request': '1' };
             if (key) headers['Idempotency-Key'] = key;
             const response = await fetch(path, { method, headers,
               body: body === null ? undefined : JSON.stringify(body) });
             const text = await response.text();
             let parsed = null; try { parsed = JSON.parse(text); } catch { parsed = text; }
             return { status: response.status, body: parsed };
           }""", [path, method, body, key])


class Run:
    """One browser session set, one evidence directory, one report."""

    def __init__(self, browser, server: Server, out: Path, tmp: Path):
        self.browser, self.server, self.out, self.tmp = browser, server, out, tmp
        self.report: dict = {"launcher": "tools/serve.py", "origin": "loopback, disposable SQLite", "steps": {}}
        self.console: list[str] = []
        self.shots: list[str] = []

    def page(self, width: int = 1440, height: int = 900):
        ctx = context(self.browser, width, height)
        page = ctx.new_page()
        page.on("pageerror", lambda error: self.console.append(f"pageerror: {error}"))
        page.on("console", lambda message: self.console.append(f"console.{message.type}: {message.text}")
                if message.type == "error" else None)
        self.last_page = page
        return ctx, page

    def shot(self, page, name: str) -> str:
        path = self.out / f"{name}.png"
        page.screenshot(path=str(path), full_page=False)
        self.shots.append(path.name)
        return path.name

    def step(self, name: str, **facts) -> None:
        self.report["steps"][name] = facts
        line = json.dumps(facts)[:220]
        # A console on a legacy code page must not turn a passing run into a crash.
        print(f"  {name}: {line.encode('ascii', 'backslashreplace').decode('ascii')}")

    # ── screens ────────────────────────────────────────────────────────────────────────────

    def accept_invitation(self, page, code: str, expect: str) -> None:
        page.goto(f"{self.server.base}/signin.html?code={code}")
        page.wait_for_selector("#invite-form:not([hidden])", timeout=30000)
        page.fill("#new_passphrase", PASS)
        page.click("#invite-form button[type=submit]")
        page.wait_for_url(re.compile(rf"app\.html(#/{expect})?"), timeout=30000)
        page.wait_for_function("() => document.documentElement.dataset.wsReady === '1'", timeout=30000)

    def go(self, page, route: str, ready: str | None = None) -> None:
        self.last_page = page
        page.goto(f"{self.server.base}/app.html#/{route}")
        page.wait_for_function("() => document.documentElement.dataset.wsReady === '1'", timeout=30000)
        page.wait_for_function("() => !document.querySelector('main .loading, main .state-loading')", timeout=30000)
        if ready:
            page.wait_for_selector(ready, timeout=30000)

    def invite(self, page, subject: str, name: str, role: str) -> str:
        self.go(page, "settings", "[data-invite]")
        page.click("[data-invite]")
        page.wait_for_selector(".sheet [name=subject]")
        page.fill(".sheet [name=subject]", subject)
        page.fill(".sheet [name=display_name]", name)
        page.select_option(".sheet [name=role]", role)
        page.click(".sheet [data-confirm]")
        page.wait_for_selector(".sheet .invite-code", timeout=30000)
        code = page.inner_text(".sheet .invite-code").strip()
        page.click(".sheet [data-confirm]")
        page.wait_for_selector("[data-invite]", timeout=30000)
        assert code.startswith("invite_"), code
        return code


def run(r: Run, org: str, admin_code: str) -> dict:
    browser, server, out, tmp = r.browser, r.server, r.out, r.tmp
    base = server.base

    # ── 1 · the introduction ──────────────────────────────────────────────────────────────
    ctx, page = r.page()
    page.emulate_media(reduced_motion="no-preference")
    page.goto(f"{base}/")
    page.wait_for_selector("#film")
    page.locator("#hero-title").wait_for(state="hidden")
    page.wait_for_function("() => { const v = document.getElementById('film'); return v && v.readyState >= 2; }", timeout=30000)
    film = page.evaluate("""() => { const v = document.getElementById('film');
        return { duration: v.duration, readyState: v.readyState, sources: [...v.querySelectorAll('source')].map(s => s.getAttribute('src')),
                 poster: v.getAttribute('poster') }; }""")
    assert film["duration"] > 8, film
    assert film["sources"] and all(s.startswith("media/film/") for s in film["sources"]), film
    assert page.locator("#film").evaluate("v => !v.loop && getComputedStyle(v).objectFit === 'contain'")
    r.shot(page, "01-landing-introduction")
    page.locator("#hero-title").wait_for(state="visible", timeout=20000)
    assert page.locator("#film").evaluate("v => v.ended && v.currentTime >= v.duration - .05")
    page.click('[data-film="replay"]')
    page.locator("#hero-title").wait_for(state="hidden")
    page.click('[data-film="skip"]')
    page.locator("#hero-title").wait_for(state="visible")
    r.shot(page, "01b-landing-revealed")
    dossier = page.evaluate("async () => { const response = await fetch('dossier/'); return { status: response.status, text: (await response.text()).length }; }")
    assert dossier["status"] == 200 and dossier["text"] > 20000, dossier
    r.step("introduction", copy_waited_for_film=True, replay_and_skip=True, film_seconds=round(float(film["duration"]), 2), sources=film["sources"], dossier_bytes=dossier["text"])
    page.goto(f"{base}/dossier/")
    page.wait_for_selector("#hero-stage", timeout=30000)
    r.shot(page, "02-production-dossier")
    ctx.close()

    # ── 2 · administrator onboarding ─────────────────────────────────────────────────────
    admin_ctx, admin = r.page()
    r.accept_invitation(admin, admin_code, "overview")
    admin.wait_for_selector(".page", timeout=30000)
    identity = jget(admin, "/v1/me")
    assert identity["role"] == "org_admin", identity
    assert identity["tenant_id"] == org, identity
    r.shot(admin, "03-admin-workspace")
    r.step("admin_onboarding", role=identity["role"], tenant_id=identity["tenant_id"], display_name=identity.get("display_name"))

    # ── 3 · staff invitations from the People screen ─────────────────────────────────────
    closer_code = r.invite(admin, "closer@example.com", "Casey Closer", "closer")
    approver_code = r.invite(admin, "approver@example.com", "Robin Approver", "approver")
    members = jget(admin, "/v1/organization/members")["items"]
    assert len(members) == 3, members
    r.shot(admin, "04-people-register")
    r.step("staff_invited", members=[(m["role"], m["active"]) for m in members])

    # ── 4 · guided loan creation ─────────────────────────────────────────────────────────
    closer_ctx, closer = r.page()
    r.accept_invitation(closer, closer_code, "overview")
    r.go(closer, "loans/new", "[data-loan-form]")
    closer.fill("#reference", "SYN-NO-UPLOAD-001")
    closer.fill("#issued", "")
    assert closer.locator('input[type="file"]').count() == 0
    closer.click("[data-save-draft]")
    closer.wait_for_url("**/documents", timeout=30000)
    draft = jget(closer, "/v1/loans?q=SYN-NO-UPLOAD-001")["items"][0]
    draft_path = f"/v1/loans/{draft['loan_id']}"
    before = jget(closer, draft_path)
    assert before["version"] == 1 and before["snapshot"]["disclosures"] == {"le": None, "cd": None}
    assert not before["release_allowed"]
    assert jget(closer, draft_path + "/artifacts")["items"] == []
    closer.wait_for_selector(".docs", timeout=30000)
    assert closer.locator("[data-upload-form]").count() == 0
    r.shot(closer, "05a-terms-only")
    closer.locator(".docs").get_by_role("link", name="Enter Loan Estimate").click()
    closer.wait_for_selector("[data-loan-form]", timeout=30000)
    assert closer.locator('input[type="file"]').count() == 0
    closer.click("[data-create]")
    closer.wait_for_url("**/documents", timeout=30000)
    closer.wait_for_selector("[data-upload-form]", timeout=30000)
    after = jget(closer, draft_path)
    assert after["version"] == 2 and after["snapshot"]["disclosures"]["le"]
    assert after["snapshot"]["disclosures"]["cd"] is None and not after["release_allowed"]
    assert jget(closer, draft_path + "/artifacts")["items"] == []
    r.step("terms_only_then_manual_estimate", created_version=1, estimate_version=2, artifacts=0, release_allowed=False)
    r.go(closer, "loans/new", "[data-loan-form]")
    closer.fill("#reference", "SYN-2026-0001")
    closer.fill("#closing", "2026-12-15")
    closer.fill("#principal", "400000.00")
    closer.fill("#rate", "7.000")
    closer.fill("#payment", "2661.21")
    closer.fill("#term", "360")
    closer.fill("#issued", "2026-10-20")
    closer.fill("#apr", "7.1163")
    closer.fill("#financeCharge", "562686.28")
    closer.fill("#amountFinanced", "395349.32")
    r.shot(closer, "05-guided-loan-entry")
    closer.click("[data-create]")
    closer.wait_for_selector(".sheet [data-confirm]", timeout=60000)
    created = closer.inner_text(".sheet__body")
    assert "version 1" in created.lower(), created
    loan = jget(closer, "/v1/loans?q=SYN-2026-0001")["items"][0]
    loan_id = loan["loan_id"]
    assert loan["version"] == 1 and loan["external_ref"] == "SYN-2026-0001", loan
    r.step("loan_created", loan_id=loan_id, version=loan["version"], external_ref=loan["external_ref"])

    # ── 5 · document intake ──────────────────────────────────────────────────────────────
    closer.click(".sheet [data-confirm]")  # "Upload the disclosure" continues to the case documents
    closer.wait_for_url(re.compile(rf"#/loans/{loan_id}/documents"), timeout=30000)
    closer.wait_for_selector("[data-sample]", timeout=30000)
    closer.click("[data-sample]")
    closer.wait_for_function("() => !document.querySelector('[data-upload-submit]').disabled", timeout=30000)
    r.shot(closer, "06-document-intake")
    closer.click("[data-upload-submit]")
    closer.wait_for_function(
        "() => /Disclosure applied|Disclosure processed|processing not finished|not accepted/.test(document.querySelector('#upload-status')?.textContent || '')",
        timeout=90000)
    status = closer.inner_text("#upload-status")
    assert "Disclosure applied" in status or "Disclosure processed" in status, status
    assert "state APPLIED" in status, status
    processed = jget(closer, f"/v1/loans/{loan_id}")
    assert processed["version"] == 2, processed["version"]
    assert processed["snapshot"]["disclosures"]["cd"]["revision"] == 1, processed["snapshot"]["disclosures"]
    r.step("disclosure_processed", version=processed["version"], cd_revision=processed["snapshot"]["disclosures"]["cd"]["revision"])

    # ── 6 · financial examination ────────────────────────────────────────────────────────
    r.go(closer, f"loans/{loan_id}/examine")
    if closer.locator("[data-finding]").count() == 0 and closer.locator('[data-action="reconcile"]').count():
        closer.click('[data-action="reconcile"]')
        closer.wait_for_function("() => !document.querySelector('main .loading')", timeout=60000)
    closer.wait_for_selector("[data-finding]", timeout=60000)
    findings = closer.evaluate("() => ({ count: document.querySelectorAll('[data-finding]').length, text: document.querySelector('#inv-body')?.innerText || '' })")
    assert findings["count"] >= 1, findings
    assert "cure" in findings["text"].lower(), findings["text"][:400]
    current = jget(closer, f"/v1/loans/{loan_id}")
    assert current["latest_evaluation_id"], current
    evaluation = jget(closer, f"/v1/evaluations/{current['latest_evaluation_id']}")
    amounts = evaluation["amounts"]
    assert amounts["trid_cure_minor"] > 0, amounts
    release = current["release_allowed"]
    assert release is False, release
    r.shot(closer, "07-financial-examination")
    r.step("examination", findings=findings["count"], trid_cure_minor=amounts["trid_cure_minor"],
           finance_charge_understatement_minor=amounts.get("finance_charge_understatement_minor"),
           apr=f"{(evaluation.get('apr') or {}).get('original_pct')} -> {(evaluation.get('apr') or {}).get('computed_pct')}",
           release_allowed=release)

    # ── 7 · scoped evidence request ──────────────────────────────────────────────────────
    # The closer's control appears only when the server's evaluation recommends REQUEST_EVIDENCE.
    # A correctable TRID cure recommends PROPOSE_CORRECTION first, so the request is issued through
    # the same documented endpoint the sheet calls, with this browser's own session.
    r.go(closer, f"loans/{loan_id}/requests")
    via = "ui"
    if closer.locator('[data-action="request"]').count():
        closer.click('[data-action="request"]')
        closer.wait_for_selector(".sheet [name=kind]")
        closer.select_option(".sheet [name=kind]", "INSURANCE_BINDER")
        closer.fill(".sheet [name=display]", "Harborline Mutual")
        closer.click(".sheet [data-confirm]")
        # The request sheet stays open behind the handoff-code sheet; the code sheet is on top.
        closer.wait_for_selector(".sheet .invite-code", timeout=30000)
        peer_code = closer.locator(".sheet").last.locator(".invite-code").inner_text().strip()
        closer.locator(".sheet").last.locator("[data-confirm]").click()
        closer.wait_for_timeout(500)  # the confirmed sheet is still closing
        for _ in range(3):
            if closer.locator(".sheet [data-close]").count():
                closer.locator(".sheet [data-close]").last.click()
                closer.wait_for_timeout(300)
            else:
                break
    else:
        via = "POST /v1/loans/{id}/counterparty-invitations (server did not recommend REQUEST_EVIDENCE for this state)"
        created = jcall(closer, f"/v1/loans/{loan_id}/counterparty-invitations", "POST",
                        {"display_name": "Harborline Mutual", "kind": "INSURANCE_BINDER"}, key="peer-invite-1")
        assert created["status"] == 201, created
        peer_code = created["body"]["invitation_code"]
    r.go(closer, f"loans/{loan_id}/requests", ".req")
    task = jget(closer, f"/v1/loans/{loan_id}/tasks")["items"][0]
    assert task["state"] in ("INVITED", "OPEN"), task
    assert task["task_id"] == (created["body"]["task_id"] if via != "ui" else task["task_id"])
    r.shot(closer, "08-evidence-request")
    r.step("evidence_requested", task_id=task["task_id"], kind=task["kind"], state=task["state"],
           permitted_fields=task.get("permitted_fields"), created_via=via,
           handoff_code_issued=bool(peer_code and peer_code.startswith("invite_")))

    # ── 8 · counterparty submission and server receipt ──────────────────────────────────
    peer_ctx, peer = r.page()
    r.accept_invitation(peer, peer_code, "task")
    peer.wait_for_selector("[data-task-form]", timeout=30000)
    assert "/task" in peer.url, peer.url
    peer.select_option("#tf-binder_status", "BOUND")
    peer.fill("#tf-coverage_amount_minor", "12500.00")
    peer.fill("#tf-annual_premium_minor", "1450.00")
    peer.fill("#tf-effective_date", "2026-12-01")
    r.shot(peer, "09-counterparty-scoped-form")
    peer.click("[data-task-form] button[type=submit]")
    peer.wait_for_selector(".peer__receipt", timeout=60000)
    receipt_text = peer.inner_text(".peer__receipt")
    assert "Evidence accepted by the server" in receipt_text, receipt_text
    peer.wait_for_selector(".receipt--server", timeout=30000)
    receipt = peer.inner_text(".receipt--server")
    validated = jget(peer, f"/v1/tasks/{task['task_id']}")
    assert validated["state"] == "VALIDATED", validated["state"]
    submission = validated["submissions"][0]
    assert submission["state"] == "VALIDATED", submission
    assert submission["submission_id"] in receipt, receipt
    receipt_record = jget(peer, f"/v1/tasks/{task['task_id']}/submissions/{submission['submission_id']}")
    assert receipt_record["receipt_source"] == "SERVER_RECORD", receipt_record
    assert receipt_record["fields"]["coverage_amount_minor"] == 1250000, receipt_record["fields"]
    assert "coverage amount" in receipt.lower(), receipt  # the stylesheet may upper-case the label
    r.shot(peer, "10-counterparty-receipt")
    r.step("counterparty_receipt", task_state=validated["state"], submission=submission["submission_id"],
           receipt_source=receipt_record["receipt_source"], fields=sorted(receipt_record["fields"]))

    # the closer sees the same server record on the case
    r.go(closer, f"loans/{loan_id}/requests", ".receipt--server")
    closer_text = closer.inner_text(".reqs")
    assert submission["submission_id"] in closer_text, closer_text[:400]
    r.step("receipt_shared_with_lender", submission=submission["submission_id"], visible_on_case=True)

    # ── 9 · correction, then independent approval ───────────────────────────────────────
    r.go(closer, f"loans/{loan_id}/examine", ".inspect")
    finding_heading = closer.locator(".inspect__head h2").inner_text()
    closer.click('.inspect [data-action="prepare"]')
    closer.wait_for_selector(".sheet [name=reason]")
    assert finding_heading in closer.inner_text(".sheet .corr-review")
    closer.fill(".sheet [name=reason]", "Zero-tolerance cure credit per reconciliation")
    r.shot(closer, "11-correction-preparation")
    closer.click(".sheet [data-confirm]")
    closer.wait_for_selector(".prop", timeout=60000)
    proposal = jget(closer, f"/v1/loans/{loan_id}/proposals")["items"][0]
    assert proposal["status"].startswith("PENDING"), proposal
    r.step("correction_proposed", proposal_id=proposal["proposal_id"], status=proposal["status"],
           expected_version=proposal["expected_version"], prepared_via="finding UI",
           operations=len(proposal.get("intent", {}).get("ops", [])))

    # the proposer cannot decide their own proposal; the server refuses it
    refused = jcall(closer, f"/v1/proposals/{proposal['proposal_id']}/decisions", "POST",
                    {"decision": "APPROVE", "expected_version": proposal["expected_version"],
                     "intent_hash": proposal["intent_hash"], "reason_code": "VERIFIED_CORRECTION"},
                    key="self-approval-attempt-1")
    assert refused["status"] in (403, 409), refused
    r.step("segregation_of_duties", status=refused["status"], code=(refused["body"] or {}).get("code"))

    version_before = jget(closer, f"/v1/loans/{loan_id}")["version"]
    approver_ctx, approver = r.page()
    r.accept_invitation(approver, approver_code, "overview")
    r.go(approver, "approvals", ".appr-item")
    approver.click(".appr-item")
    approver.wait_for_selector("[data-approve]", timeout=30000)
    r.shot(approver, "12-independent-approval")
    approver.click("[data-approve]")
    approver.wait_for_selector(".sheet [data-confirm]", timeout=30000)
    with approver.expect_response(lambda res: res.url.endswith(f"/v1/proposals/{proposal['proposal_id']}/decisions")
                                  and res.request.method == "POST") as response:
        approver.click(".sheet [data-confirm]")
    assert response.value.ok
    receipt = response.value.json()["audit_receipt"]
    approver.wait_for_selector("[data-decision-receipt]", timeout=60000)
    assert approver.inner_text("[data-decision-receipt]") == receipt["event_id"]
    assert approver.inner_text("[data-decision-hash]") == receipt["event_hash"]
    approved = jget(closer, f"/v1/loans/{loan_id}")
    assert approved["version"] == version_before + 1, (version_before, approved["version"])
    decision = jget(approver, f"/v1/proposals/{proposal['proposal_id']}")
    assert decision["status"] == "APPROVED", decision["status"]
    assert decision["decision"]["audit_event_id"] == receipt["event_id"]
    assert approved["release_allowed"] is False
    r.shot(approver, "13-approval-recorded")
    r.step("independent_approval", resulting_version=approved["version"], proposal_status=decision["status"],
           decided_by=decision["decision"].get("actor_principal_id"), audit_event_id=receipt["event_id"])

    # ── 10 · audit history ──────────────────────────────────────────────────────────────
    r.go(closer, f"loans/{loan_id}/history", "[data-action='verify']")
    # The receipt id sits inside the "Decision identifiers" disclosure, so open it first.
    closer.evaluate("() => document.querySelectorAll('details').forEach((node) => "
                    "{ if (node.querySelector('[data-recorded-receipt]')) node.open = true; })")
    assert receipt["event_id"] in closer.locator("[data-recorded-receipt]").all_inner_texts()
    recorded = jget(closer, f"/v1/loans/{loan_id}/audit")["items"]
    assert any(event["event_id"] == receipt["event_id"] and event["event_hash"] == receipt["event_hash"] for event in recorded)
    closer.click('[data-action="verify"]')
    closer.wait_for_function("() => /Chain verified|does not verify/.test(document.querySelector('#verify-output')?.textContent || '')", timeout=60000)
    verify_text = closer.inner_text("#verify-output")
    assert "Chain verified" in verify_text, verify_text
    chain = jget(closer, f"/v1/loans/{loan_id}/audit/verify")
    assert chain["valid"] is True, chain
    r.shot(closer, "14-audit-chain")
    r.step("audit_verified", valid=chain["valid"], events=chain.get("checked"), head_hash=(chain.get("head_hash") or "")[:16])

    # ── 11 · task-scoped revocation ─────────────────────────────────────────────────────
    before = jget(closer, f"/v1/loans/{loan_id}/tasks")["items"][0]
    revoked = jcall(closer, f"/v1/tasks/{task['task_id']}/access/revoke", "POST", {"reason": "Evidence recorded; request closed"})
    assert revoked["status"] == 200, revoked
    assert revoked["body"]["revoked"] is True and revoked["body"]["state"] == "EXPIRED", revoked["body"]
    assert revoked["body"]["access_revoked_at"], revoked["body"]
    again = jcall(closer, f"/v1/tasks/{task['task_id']}/access/revoke", "POST", {"reason": "repeat"})
    assert again["status"] == 200 and again["body"]["already_revoked"] is True, again
    after = jget(closer, f"/v1/loans/{loan_id}/tasks")["items"][0]
    assert after["access_revoked"] is True and after["state"] == "EXPIRED", after
    as_agent = jget(closer, f"/v1/tasks/{task['task_id']}")
    assert as_agent["submissions"], as_agent["submissions"]
    r.step("revocation", membership_deactivated=revoked["body"]["membership_deactivated"],
           sessions_revoked=revoked["body"]["sessions_revoked"], invitations_revoked=revoked["body"]["invitations_revoked"],
           submissions_preserved=revoked["body"]["submissions_preserved"],
           repeat={"already_revoked": again["body"]["already_revoked"]},
           submission_history_intact=len(as_agent["submissions"]))

    # The guest arrived by invitation, so its membership was created for this one request: the
    # revocation ends that membership and its session, and the browser cannot reach the case.
    denied = jcall(peer, f"/v1/tasks/{task['task_id']}", "GET")
    assert denied["status"] in (401, 403, 404), denied
    # A real reload, so the check is the server's answer to a fresh boot rather than a live DOM.
    peer.goto(f"{server.base}/app.html#/task/{task['task_id']}")
    peer.reload(wait_until="load")
    peer.wait_for_timeout(2000)
    signed_out = "signin.html" in peer.url
    peer_text = "" if signed_out else peer.inner_text("body")
    assert signed_out or ".receipt--server" not in peer_text, peer_text[:300]
    if not signed_out:
        assert peer.locator("[data-task-form] .btn--primary").count() == 0, peer_text[:300]
    r.shot(peer, "15-revoked-counterparty")
    r.step("revoked_task_denied", status=denied["status"], code=(denied["body"] or {}).get("code"),
           browser=("returned to the sign-in page" if signed_out else "denied on the case screen"))

    # ── 12 · restart recovery ───────────────────────────────────────────────────────────
    before_restart = jget(closer, f"/v1/loans/{loan_id}")
    chain_before_restart = jget(closer, f"/v1/loans/{loan_id}/audit/verify")
    server.restart()
    closer.goto(f"{server.base}/app.html#/loans/{loan_id}/examine")
    closer.wait_for_function("() => document.documentElement.dataset.wsReady === '1'", timeout=30000)
    closer.wait_for_selector("[data-finding]", timeout=60000)
    after_restart = jget(closer, f"/v1/loans/{loan_id}")
    assert after_restart["version"] == before_restart["version"] == approved["version"], after_restart["version"]
    assert after_restart["state_digest"] == before_restart["state_digest"], "the case digest moved across the restart"
    chain_after = jget(closer, f"/v1/loans/{loan_id}/audit/verify")
    assert chain_after["valid"] is True, chain_after
    assert chain_after["head_hash"] == chain_before_restart["head_hash"], (chain_before_restart, chain_after)
    assert chain_after["checked"] == chain_before_restart["checked"], (chain_before_restart, chain_after)
    r.shot(closer, "16-restart-recovery")
    r.step("restart_recovery", version=after_restart["version"], state_digest=(after_restart["state_digest"] or "")[:16],
           chain_head_unchanged=True, events=chain_after["checked"])

    for ctx_ in (admin_ctx, closer_ctx, peer_ctx, approver_ctx):
        ctx_.close()

    r.report["console"] = r.console
    r.report["screenshots"] = r.shots
    return r.report


def main() -> None:
    ap = argparse.ArgumentParser(prog="verify_release")
    ap.add_argument("--out", type=Path, default=ROOT / "evidence" / "release")
    ap.add_argument("--keep-open", action="store_true", help="leave the server running after the run")
    args = ap.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)

    from playwright.sync_api import sync_playwright

    with TemporaryDirectory(prefix="verdict-release-") as tmpdir:
        tmp = Path(tmpdir)
        (tmp / "artifacts").mkdir()
        # Choose the port first: the same-origin browser guard compares Origin with the request host,
        # so the configured origin must be the one the server actually listens on.
        probe = socket.socket()
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
        probe.close()
        settings = Settings(database_url=f"sqlite:///{tmp / 'release.db'}", artifact_dir=tmp / "artifacts",
                            demo_mode=False, view_url_secret=b"release-acceptance-view-secret",
                            serve_frontend=False, embed_worker=True, frontend_home="/",
                            public_origin=f"http://127.0.0.1:{port}", static_demo_tokens=False)
        server = Server(settings, port=port).start()
        db = Database(settings.database_url)
        org = initialize(db, "Synthetic closing office")
        admin = accounts.bootstrap_admin(db, org["tenant_id"], "admin", "Synthetic Administrator")
        db.engine.dispose()
        print(f"release acceptance: {server.base} on a disposable database ({tmp})")

        r: Run | None = None

        def keep_failure() -> None:  # a failure is evidence too: keep what the screen showed and said
            if r is None:
                return
            page = getattr(r, "last_page", None)
            detail = {"steps": r.report["steps"], "console": r.console, "url": getattr(page, "url", "")}
            try:
                detail["body"] = page.inner_text("body")[:6000]
                page.screenshot(path=str(args.out / "failure.png"), full_page=True)
            except Exception:  # the page may already be gone
                pass
            (args.out / "failure.json").write_text(json.dumps(detail, indent=2), encoding="utf-8")

        try:
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(executable_path=CHROME, headless=True)
                try:
                    r = Run(browser, server, args.out, tmp)
                    report = run(r, org["tenant_id"], admin["invitation_code"])
                except Exception:
                    keep_failure()
                    raise
                finally:
                    browser.close()
        finally:
            if not args.keep_open:
                server.stop()

        (args.out / "release-acceptance.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
        print("\nRelease acceptance passed.")
        print(f"report: {args.out / 'release-acceptance.json'}")
        print(f"screenshots: {len(report['screenshots'])} in {args.out}")
        if report["console"]:
            print(f"browser console errors: {len(report['console'])}")
            for line in report["console"][:10]:
                print(f"  {line}")


if __name__ == "__main__":
    main()
