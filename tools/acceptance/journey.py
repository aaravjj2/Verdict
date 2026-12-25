"""Reusable acceptance layer: one disposable workspace, one browser journey, presentation in one place.

`verify_workspace_integration.py` (the full closing journey) and `verify_edge_cases.py` (disclosure, approval,
credential and live-update edges) both import from here, so a change to a label or a screen is a change in
`SELECTORS`, not in every assertion. Assertions about money, workflow state and receipts read the server's own
JSON: the screenshots prove the screens, the fetched fields prove the behaviour.

Everything runs against a loopback instance with a TemporaryDirectory database and artifact store. No shared
or active acceptance database is ever opened.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import socket
import threading
import time
from pathlib import Path

import uvicorn

from mortgage.db import ROOT, Database, Settings

import sys

sys.path.insert(0, str(ROOT / "tools"))
from serve_workspace import build_app  # noqa: E402

PASS = "synthetic-passphrase-2026"
CHROME = os.environ.get("MORTGAGE_CHROME") or None  # None: the browser `playwright install chromium` provides
VIEWPORTS = {"desktop": (1440, 900), "laptop": (1280, 800), "tablet": (768, 1024), "phone": (390, 844)}

# Every presentation string the drivers depend on. A UI change is adapted here, once.
SELECTORS = {
    "invitation": {
        "summary": "First time here",
        "code": "details.panel form input",
        "passphrase": "#invite-passphrase",
        "submit": "Accept invitation and create my account",
    },
    "sign_in": {"panel": "section.panel form", "org": "Organization", "subject": "User ID", "passphrase": "Passphrase", "submit": "Sign in"},
    "team": {"subject": "User ID or email", "name": "Display name", "role": "Role", "create": "Create invitation",
             "code": "input.invite-code", "done": "Done", "members": "main table.data tbody tr"},
    "loan": {"new_link": "New loan", "ref": "Loan reference", "closing": "Closing date", "principal": "Principal (USD)",
             "rate": "Note rate (%)", "payment": "Monthly payment (USD)", "term": "Term (months)", "issued": "Issued on",
             "apr": "APR (%)", "finance": "Finance charge (USD)", "financed": "Amount financed (USD)", "create": "Create with Loan Estimate"},
    "evidence": {"file": "Choose a file from your computer (PDF or JSON)", "upload": "Upload", "kind": "#ev-kind",
                 "result": ".intake-result, .viewer"},
    "checks": {"run": r"^Run the checks", "panel": ".findings, .figures"},
    "approval": {"card": "article.proposal-pending_review", "approve": "Approve", "confirm": "Approve and commit",
                 "card_dialog": "dialog[open]"},
    "receipt": {"button": "Receipt", "dialog": "dialog[open]", "source": "SERVER_RECORD"},
    "authority": {"panel": ".authority", "not_blocked": "The case is not blocked.",
                  "blocked": "The case is blocked. No closing disclosure has been accepted."},
    "case": {"status": ".case-status", "facts": ".facts", "version": r"Version (\d+)"},
    "freshness": {"panel": ".freshness", "live": "Live · updated", "unavailable": "Live updates unavailable"},
    "counterparty": {"form": "Submit evidence", "validated": "Submission validated"},
}


class Server:
    """One API + frontend instance on its own port, restartable against the same database."""

    def __init__(self, settings: Settings, port: int = 0):
        self.settings = settings
        sock = socket.socket()
        # Linux frees the port for a restart only if the earlier listener allowed reuse too.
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
        raise RuntimeError("server did not start")

    def stop(self) -> None:
        """Idempotent: a driver may stop the instance it restarted and the one it started."""
        if self.stopped:
            return
        self.stopped = True
        self.server.should_exit = True
        self.thread.join(timeout=20)
        self.sock.close()
        self.db.engine.dispose()


def context(browser, width: int = 1440, height: int = 900, mobile: bool = False):
    return browser.new_context(viewport={"width": width, "height": height}, reduced_motion="reduce",
                               is_mobile=mobile, has_touch=mobile)


def wait_version_after(page, loan_id: str, previous: int, tries: int = 30) -> int:
    """The committed version, from the server, once the approval has landed."""
    for _ in range(tries):
        version = jget(page, f"/v1/loans/{loan_id}")["version"]
        if version > previous:
            return version
        page.wait_for_timeout(1000)
    raise AssertionError(f"the approved fix did not commit a version after v{previous}")


def case_version(page) -> int:
    text = page.locator(SELECTORS["case"]["status"]).inner_text()
    found = re.search(SELECTORS["case"]["version"], text)
    return int(found.group(1))


def jget(page, path: str) -> dict:
    """Server fact, read with the page's own session (the browser's cookie, not a test credential)."""
    return page.evaluate("async (path) => (await fetch(path, { headers: { Accept: 'application/json' } })).json()", path)


def jcall(page, path: str, method: str = "POST", body: dict | None = None, headers: dict | None = None) -> dict:
    """Call the API as the signed-in person; returns {status, body}. Used for operator actions with no UI."""
    return page.evaluate(
        """async ([path, method, body, extra]) => {
             const r = await fetch(path, { method, headers: { 'Content-Type': 'application/json', 'X-Verdict-Request': '1', ...extra },
                                           body: body === null ? undefined : JSON.stringify(body) });
             const text = await r.text();
             let parsed = null; try { parsed = JSON.parse(text); } catch { parsed = text; }
             return { status: r.status, body: parsed };
           }""", [path, method, body, headers or {}])


def wait_for(predicate, tries: int = 40, interval_ms: int = 500):
    last = None
    for _ in range(tries):
        last = predicate()
        if last:
            return last
        time.sleep(interval_ms / 1000)
    return last


def scenario_cd(root_name: str, tmp: Path, ref: str, **overrides) -> Path:
    data = json.loads((ROOT / "fixtures" / "synthetic" / "scenario_a" / "closing_disclosure.json").read_text(encoding="utf-8"))
    data["loan_external_ref"] = ref
    data.update(overrides)
    path = tmp / f"{root_name}.json"
    path.write_text(json.dumps(data), encoding="utf-8")
    return path


class Journey:
    """One signed-in person in one browser context, driven through the product's own screens."""

    def __init__(self, page, base: str, out: Path):
        self.page, self.base, self.out = page, base, out
        self.shots: list[str] = []
        self.sel = SELECTORS
        # Console errors are evidence: a screen that stopped updating usually said why in the browser.
        self.console: list[str] = []
        page.on("console", lambda message: self.console.append(f"{message.type}: {message.text}")
                if message.type in ("error", "warning") else None)
        page.on("pageerror", lambda error: self.console.append(f"pageerror: {error}"))

    def goto(self, path: str) -> None:
        self.page.goto(f"{self.base}/workspace/{path}")
        self.page.wait_for_function("() => !document.querySelector('main .state-loading')", timeout=30000)

    def accept_invitation(self, code: str) -> None:
        s = self.sel["invitation"]
        self.page.goto(f"{self.base}/workspace/")
        self.page.locator("summary", has_text=s["summary"]).click()
        self.page.locator(s["code"]).first.fill(code)
        self.page.locator(s["passphrase"]).fill(PASS)
        self.page.get_by_role("button", name=s["submit"]).click()
        self.page.wait_for_function("() => /#\\/(team|dashboard|counterparty)/.test(location.hash)", timeout=30000)

    def sign_in(self, org: str, subject: str) -> None:
        s = self.sel["sign_in"]
        self.page.goto(f"{self.base}/workspace/")
        form = self.page.locator(s["panel"]).first
        form.get_by_label(s["org"]).fill(org)
        form.get_by_label(s["subject"]).fill(subject)
        form.get_by_label(s["passphrase"]).fill(PASS)
        form.get_by_role("button", name=s["submit"], exact=True).click()
        self.page.wait_for_function("() => /#\\/(dashboard|team|counterparty)/.test(location.hash)", timeout=30000)

    def invite(self, subject: str, name: str, role: str) -> str:
        s = self.sel["team"]
        self.goto("#/team")
        self.page.get_by_label(s["subject"]).fill(subject)
        self.page.get_by_label(s["name"]).fill(name)
        self.page.get_by_label(s["role"]).select_option(role)
        self.page.get_by_role("button", name=s["create"]).click()
        code = self.page.locator(s["code"]).input_value()
        self.page.get_by_role("button", name=s["done"]).click()
        return code

    def shot(self, name: str) -> str:
        path = self.out / f"{name}.png"
        # The workspace scrolls inside #app, so a viewport screenshot would cut the page in half.
        self.page.add_style_tag(content="#app{height:auto!important;overflow:visible!important}")
        self.page.screenshot(path=str(path), full_page=True)
        self.shots.append(path.name)
        return path.name

    def open_tab(self, label: str) -> None:
        self.page.get_by_role("tab", name=label, exact=True).click()
        self.page.wait_for_function("() => !document.querySelector('main [role=tabpanel] .state-loading')", timeout=30000)

    def create_loan(self, ref: str, closing: str, principal: str, rate: str, payment: str, term: str,
                    issued: str, apr: str, finance: str, financed: str) -> str:
        s = self.sel["loan"]
        self.goto("#/newloan")
        self.page.get_by_label(s["ref"]).fill(ref)
        self.page.get_by_label(s["closing"]).fill(closing)
        self.page.get_by_label(s["principal"]).fill(principal)
        self.page.get_by_label(s["rate"]).fill(rate)
        self.page.get_by_label(s["payment"]).fill(payment)
        self.page.get_by_label(s["term"]).fill(term)
        self.page.get_by_label(s["issued"]).fill(issued)
        self.page.get_by_label(s["apr"]).fill(apr)
        self.page.get_by_label(s["finance"]).fill(finance)
        self.page.get_by_label(s["financed"]).fill(financed)
        self.page.get_by_role("button", name=s["create"]).click()
        self.page.wait_for_url(re.compile(r"#/loans/(?!new)loan[\w-]+"), timeout=30000)
        return self.page.url.split("#/loans/")[1].split("/")[0]

    def upload(self, loan_id: str, file: Path) -> dict:
        """Upload one document and wait for *that* document, then return its settled artifact.

        The evidence screen re-opens the artifact that was last opened, so waiting for "a result panel" can
        return while the new POST is still in flight; a read taken then describes the previous document (this
        is what once made one disclosure look refused in one run and applied in the next). Waiting for a new
        artifact id, and checking its digest against the file, turns a stale panel, a cached file selection or
        a silently failed submit into a loud failure instead of somebody else's verdict.
        """
        s = self.sel["evidence"]
        before = {item["artifact_id"] for item in jget(self.page, f"/v1/loans/{loan_id}/artifacts")["items"]}
        digest = hashlib.sha256(file.read_bytes()).hexdigest()
        kind = json.loads(file.read_text(encoding="utf-8")).get("artifact_kind") if file.suffix == ".json" else None
        self.goto(f"#/loans/{loan_id}/evidence")
        if kind in ("closing_disclosure", "title_notice"):
            # The screen detects the type from the file's own `artifact_kind`; wait for that detection, and only
            # choose it directly (the control is intentionally hidden) if the detection never arrives.
            try:
                self.page.wait_for_function("(kind) => document.querySelector('#ev-kind')?.value === kind",
                                            arg=kind, timeout=10000)
            except Exception:
                self.page.locator(s["kind"]).select_option(kind, force=True)
        self.page.get_by_label(s["file"]).set_input_files(str(file))
        self.page.get_by_role("button", name=s["upload"], exact=True).click()

        def listing() -> list[dict]:
            return jget(self.page, f"/v1/loans/{loan_id}/artifacts")["items"]

        fresh = wait_for(lambda: next((item for item in listing() if item["artifact_id"] not in before), None), tries=60)
        assert fresh, f"the upload of {file.name} never appeared on loan {loan_id}"
        assert fresh["sha256"] == digest, f"the browser submitted {fresh['sha256']}, not {file} ({digest})"
        settled = wait_for(lambda: next((item for item in listing()
                                         if item["artifact_id"] == fresh["artifact_id"]
                                         and item["state"] not in ("QUARANTINED", "RECEIVED")), None), tries=60)
        assert settled, f"artifact {fresh['artifact_id']} never settled: {listing()}"
        return settled

    def run_checks(self, version: int) -> None:
        """Evaluate this version, unless the worker already did (then the panel is simply shown)."""
        self.open_tab("Checks")
        button = self.page.get_by_role("button", name=re.compile(rf"{self.sel['checks']['run']}( again)? \\(version {version}\\)"))
        if button.count():
            button.first.click()
            self.page.wait_for_function("() => !document.querySelector('main .state-loading')", timeout=60000)
        self.page.locator(self.sel["checks"]["panel"]).first.wait_for(timeout=60000)

    def authority_text(self) -> str:
        return self.page.locator(self.sel["authority"]["panel"]).inner_text()

    def freshness_text(self) -> str:
        return self.page.locator(self.sel["freshness"]["panel"]).inner_text()

    def wait_record(self, loan_id: str, state: str, tries: int = 40) -> dict:
        """The server's disclosure verdict, polled; the screen is refreshed by the driver afterwards."""
        workflow = None
        for _ in range(tries):
            workflow = jget(self.page, f"/v1/loans/{loan_id}")["workflow"]
            if workflow.get("disclosure_of_record_state") == state:
                return workflow
            self.page.wait_for_timeout(1000)
        raise AssertionError(f"document of record never reached {state}: {workflow}")
