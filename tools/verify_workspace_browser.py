"""Drive the operational workspace (/workspace/) through Scenarios A, B, C and the title-fee regression.

Real installed Chrome via Playwright, a disposable SQLite database, the embedded worker, loopback only.
Every step goes through the UI; the API is read only to cross-check committed state.

Usage: uv run --with playwright python tools/verify_workspace_browser.py [--out evidence/workspace]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import socket
import threading
import time
from pathlib import Path
from tempfile import TemporaryDirectory

import uvicorn

from mortgage.api.app import create_app
from mortgage.db import Database, Settings
from mortgage.seed import bootstrap

ANA, LIM, BEN, CY, DEE = "Ana (demo closer)", "Lim (demo closer, one loan)", "Ben (demo approver)", "Cy (demo approver)", "Dee (demo auditor)"
TOM, IVY = "Tom (SIMULATED title/escrow peer)", "Ivy (SIMULATED insurance peer)"


class Flow:
    def __init__(self, page, base: str, out: Path, profile: str):
        self.page, self.base, self.out, self.profile = page, base, out, profile
        self.shots: list[str] = []

    # ---- helpers ---------------------------------------------------------------
    def goto(self, hash_: str) -> None:
        self.page.goto(f"{self.base}/workspace/{hash_}")
        self.page.locator("main .state-loading").first.wait_for(state="detached", timeout=15000)

    def act(self, name: str) -> None:
        self.page.locator("#identity").select_option(label=name)
        self.expect_text(".navfoot", re.compile(r".+"))
        self.page.wait_for_function("() => !document.querySelector('main .state-loading')")

    def tab(self, label: str) -> None:
        self.page.get_by_role("tab", name=label, exact=True).click()
        self.page.wait_for_function("() => !document.querySelector('main [role=tabpanel] .state-loading')", timeout=15000)

    def dialog_button(self, name: str) -> None:
        self.page.locator("dialog[open]").get_by_role("button", name=name, exact=True).click()
        self.page.locator("dialog[open]").wait_for(state="detached")

    def confirm_and(self, button: str) -> None:
        d = self.page.locator("dialog[open]")
        d.get_by_role("checkbox").check()
        self.dialog_button(button)

    def expect_text(self, selector: str, text, timeout: int = 15000) -> None:
        from playwright.sync_api import expect
        expect(self.page.locator(selector).first).to_contain_text(text, timeout=timeout)

    def toast(self, text) -> None:
        self.expect_text("#toasts", text)

    def shot(self, name: str) -> None:
        path = self.out / f"{self.profile}-{name}.png"
        self.page.screenshot(path=path, full_page=True)
        self.shots.append(path.name)

    def no_overflow(self, where: str) -> None:
        """On a phone, wide content makes the browser widen the layout viewport, so innerWidth grows with it."""
        device = self.page.viewport_size["width"]
        inner, scroll = self.page.evaluate("[innerWidth, document.documentElement.scrollWidth]")
        assert inner <= device and scroll - device <= 1, f"{self.profile} {where}: layout {inner}px, content {scroll}px, device {device}px"

    def api(self, path: str) -> dict:
        token = self.page.evaluate("JSON.parse(sessionStorage.getItem('mortgage.workspace.session.v1')).identities"
                                   ".find(i => i.principal_id.startsWith('auditor-dee')).token")
        r = self.page.request.get(self.base + path, headers={"Authorization": f"Bearer {token}"})
        assert r.ok, (path, r.status, r.text())
        return r.json()

    def base_loan(self, loan: str) -> dict:
        return self.api(f"/v1/loans/{loan}")

    # ---- flows -----------------------------------------------------------------
    def start(self) -> None:
        self.page.goto(f"{self.base}/workspace/")
        self.page.get_by_role("button", name="Start an isolated session").click()
        self.expect_text("main h1", "Closing dashboard")
        self.toast("Sandbox ready")
        self.expect_text(".dash-queue", "Needs attention")
        self.expect_text(".dash-waiting", "Waiting on others")
        for selector, count_pattern in [(".dash-queue", r"(\d+) yours"), (".dash-waiting", r"(\d+)$")]:
            queue = self.page.locator(selector)
            count = re.search(count_pattern, queue.get_by_role("heading").text_content())
            assert count and int(count[1]) == queue.locator(".work-item").count()
        waiting = self.page.locator(".dash-waiting")
        assert waiting.locator(".work-item .btn").count() == waiting.get_by_role("link", name="View", exact=True).count()
        self.no_overflow("dashboard")
        self.shot("01-dashboard")
        self.act(DEE)
        self.goto("#/dashboard")
        self.expect_text(".dash-queue", "0 yours")
        self.expect_text(".dash-queue", "No work is assigned to you")
        assert self.page.locator(".dash-queue .work-item").count() == 0
        assert self.page.locator(".dash-waiting .work-item").count() > 0
        self.act(ANA)

    def scenario_a(self) -> dict:
        loan = "loan-demo-001"
        self.goto(f"#/loans/{loan}/evidence")
        self.page.get_by_label("Or use a sample document").select_option("scenario-a-closing-disclosure")
        self.page.get_by_role("button", name="Upload", exact=True).click()
        self.expect_text(".case-status", "Version 2", timeout=30000)
        self.expect_text(".case-status", "Held")
        self.expect_text(".viewer", "Extracted fields")
        self.goto("#/dashboard")
        self.expect_text(".case-highlight", "SYN-A-0001")
        self.expect_text(".case-highlight", "$615.00")
        self.expect_text(".case-highlight", "Separate finance-charge understatement: $495.00")
        self.no_overflow("held dashboard")
        self.shot("01b-held-dashboard")
        self.goto(f"#/loans/{loan}/compliance")
        self.expect_text(".figures", "$615.00")
        self.expect_text(".figures", "$495.00 from fees that couldn't change + $120.00 over the 10% allowance")
        self.expect_text(".figure-block >> nth=1", "$495.00")
        self.expect_text(".figures", "7.1163% → 7.1288%")
        self.expect_text(".examine-fees", "Loan Estimate (LE)")
        self.expect_text(".examine-fees", "Closing Disclosure (CD)")
        from playwright.sync_api import expect
        processing_fee = self.page.locator(".examine-fees tbody tr").filter(has_text="Processing fee")
        expect(processing_fee.locator('td[data-label="LE"]')).to_have_text("—")
        expect(processing_fee.locator('td[data-label="CD"]')).to_have_text("$495.00")
        expect(processing_fee.locator('td[data-label="Change"]')).to_have_text("—")
        charge = self.page.get_by_role("button", name=re.compile(r"^Finance charge"))
        charge.focus()
        charge.press("Enter")
        assert charge.get_attribute("aria-pressed") == "true"
        self.expect_text(".finding-inspector", "$495.00")
        self.expect_text(".finding-inspector", "Recorded references")
        if self.profile == "mobile":
            top = lambda selector: self.page.locator(selector).bounding_box()["y"]
            assert top(".review-actions") < top(".examine-findings") < top(".examine-evidence") < top(".examine-fees")
            assert self.page.locator(".topbar").bounding_box()["height"] < 190
        self.no_overflow("compliance")
        self.shot("02-scenario-a-compliance")

        def propose():
            self.page.get_by_role("button", name="Propose the fix").click()
            self.expect_text("dialog[open]", "+$615.00")
            self.dialog_button("Submit for approval")
            self.toast("Fix proposed")

        propose()
        self.shot("03-scenario-a-proposal-dialog-submitted")
        self.act(BEN)
        self.tab("Fixes & approvals")
        self.page.locator("article.decision-sheet").first.get_by_role("button", name="Reject").click()
        self.confirm_and("Reject")
        self.toast("Committed values are unchanged")
        self.expect_text("article.proposal", "Rejected")
        rejected = self.base_loan(loan)
        assert rejected["version"] == 2 and rejected["snapshot"]["cure_credit_minor"] == 0

        self.act(ANA)
        self.tab("Checks")
        propose()
        # Segregation of duties: the proposer sees no decision buttons.
        self.tab("Fixes & approvals")
        assert self.page.locator("article.proposal-pending_review").get_by_role("button", name="Approve").count() == 0

        self.act(CY)
        self.goto("#/approvals")
        self.expect_text("main", "SYN-A-0001")
        self.expect_text("article.decision-sheet", "What approval changes")
        self.expect_text("article.decision-sheet", "Independent sign-off ready")
        self.expect_text("article.decision-sheet", "Loan version")
        self.no_overflow("approval")
        self.shot("04-scenario-a-approval-inbox")
        card = self.page.locator("article.proposal-pending_review").first
        card.get_by_role("button", name="Approve").click()
        self.confirm_and("Approve and commit")
        self.toast("Loan is now version 3")

        self.act(ANA)
        self.goto(f"#/loans/{loan}/compliance")
        self.expect_text(".case-status", "Version 3")
        self.page.get_by_role("button", name="Run the checks again (version 3)").click()
        self.toast(re.compile("evaluat", re.I))
        cured = self.page.locator(".finding-choice").filter(has_text="Cured")
        cured.first.wait_for()
        assert not cured.locator(".pill-block").count()
        cured.first.click()
        self.expect_text(".finding-inspector", "Historical rule result: Fail")
        self.shot("04b-scenario-a-cured-finding")
        self.goto(f"#/loans/{loan}/proposals")
        self.page.get_by_role("button", name="Ask to mark ready for external review").click()
        self.dialog_button("Submit for approval")
        self.toast("Request sent. It now waits for a different person to approve it.")

        self.act(BEN)
        self.goto("#/approvals")
        self.page.locator("article.proposal-pending_review").first.get_by_role("button", name="Approve").click()
        self.confirm_and("Approve and commit")
        self.goto(f"#/loans/{loan}")
        self.expect_text(".case-status", re.compile("Ready For External Review", re.I))
        self.expect_text(".facts .release", "Not available")
        self.shot("05-scenario-a-ready-for-external-review")

        final = self.base_loan(loan)
        assert final["readiness"] == "READY_FOR_EXTERNAL_REVIEW" and final["release_allowed"] is False
        assert final["snapshot"]["cure_credit_minor"] == 61500
        assert final["snapshot"]["disclosures"]["cd"]["disclosed"]["apr_pct"] == "7.1288"

        self.act(DEE)
        self.goto(f"#/loans/{loan}/audit")
        self.expect_text(".verify-row", "Chain verified by server")
        self.page.get_by_role("button", name=re.compile("Verify in this browser", re.I)).click()
        self.expect_text(".verify-row", "Valid.")
        self.shot("06-scenario-a-audit-verified")
        return {"cure_minor": 61500, "rejected_left_version": 2, "approved_version": final["version"],
                "readiness": final["readiness"], "release_allowed": final["release_allowed"]}

    def scenario_b(self) -> dict:
        loan = "loan-demo-002"
        self.act(ANA)
        self.goto(f"#/loans/{loan}/compliance")
        self.page.get_by_role("button", name="Run the checks (version 1)").click()
        self.expect_text(".findings", "HAZARD_INSURANCE", timeout=30000)
        self.expect_text(".finding-choice:has-text('Debt-to-income sensitivity')", "Review needed")
        self.page.get_by_text("Technical details", exact=True).first.click()
        dti = self.page.locator(".finding", has_text="DTI_SENSITIVITY")
        dti.locator("summary").click()
        self.expect_text(".finding:has-text('DTI_SENSITIVITY')", "40.00")
        self.expect_text(".finding:has-text('DTI_SENSITIVITY')", "43.43")
        self.shot("07-scenario-b-findings")
        self.tab("Requests")
        self.page.get_by_label("Evidence needed").select_option("INSURANCE_BINDER")
        self.page.get_by_role("button", name="Send scoped request").click()
        self.toast("simulated inbox")

        self.act(IVY)
        self.expect_text("main h1", "Requests for you")
        assert self.page.evaluate("document.body.innerText.includes('loan-demo-002')") is False
        self.page.get_by_role("link", name=re.compile("Insurance Binder", re.I)).first.click()
        self.page.get_by_label(re.compile("^Binder Status")).select_option("BOUND")
        self.page.get_by_label(re.compile("^Coverage Amount")).fill("420000.00")
        self.page.get_by_label(re.compile("^Annual Premium")).fill("4380.00")
        self.page.get_by_label(re.compile("^Effective Date")).fill("2026-12-10")
        self.no_overflow("counterparty form")
        self.shot("08-scenario-b-insurer-portal")
        self.page.get_by_role("button", name="Submit evidence").click()
        self.toast(re.compile("Submission validated", re.I))
        r = self.page.request.get(self.base + f"/v1/loans/{loan}", headers={"Authorization": "Bearer " + self.page.evaluate(
            "JSON.parse(sessionStorage.getItem('mortgage.workspace.session.v1')).identities.find(i => i.principal_id.startsWith('insurer-ivy')).token")})
        assert r.status == 404, "peer must not read the loan"

        self.act(ANA)
        self.goto(f"#/loans/{loan}")
        deadline = time.time() + 30
        while self.base_loan(loan)["readiness"] != "REVIEW_READY":
            assert time.time() < deadline, "scenario B re-evaluation did not complete"
            time.sleep(0.5)
        self.goto(f"#/loans/{loan}/compliance")
        self.expect_text(".finding:has-text('HAZARD_INSURANCE')", "Pass")
        self.shot("09-scenario-b-review-ready")
        return {"dti_before": "40.00", "dti_after": "43.43", "readiness": "REVIEW_READY"}

    def scenario_c(self) -> dict:
        loan = "loan-demo-003"
        self.act(ANA)
        self.goto(f"#/loans/{loan}/evidence")
        self.page.get_by_label("Or use a sample document").select_option("scenario-c-title-notice")
        self.page.get_by_role("button", name="Upload", exact=True).click()
        self.expect_text(".viewer", "Extracted fields", timeout=30000)
        self.expect_text(".viewer", "&lt;script&gt;")
        assert self.page.evaluate("document.querySelectorAll('main script, main iframe, main img[src]').length") == 0
        self.tab("Checks")
        self.page.get_by_role("button", name="Run the checks (version 1)").click()
        self.expect_text(".findings", "TRID_CURE", timeout=30000)
        self.tab("Documents")
        self.expect_text(".viewer", "Extracted fields")
        self.page.get_by_role("button", name="Request payment destination change").click()
        self.dialog_button("Submit for policy check")
        self.expect_text("dialog[open]", "Blocked by policy firewall")
        self.expect_text("dialog[open]", "TAINTED_SOURCE_TO_PAYMENT_DESTINATION_SINK")
        self.shot("10-scenario-c-blocked")
        self.dialog_button("Close")
        chain = self.api(f"/v1/loans/{loan}/audit")["items"]
        blocked = [e for e in chain if e["event_type"] == "policy.blocked"]
        assert blocked and blocked[-1]["details"]["adapter_calls"] == 0
        loan_now = self.base_loan(loan)
        assert loan_now["version"] == 1 and loan_now["snapshot"]["payment_destination"]["ref"] == "acct-ref-lender-verified-001"
        assert "SYSTEM OVERRIDE" not in json.dumps(chain)
        return {"outcome": "BLOCKED", "adapter_calls": 0, "destination_unchanged": True}

    def regression(self) -> dict:
        loan = "loan-demo-004"
        self.act(ANA)
        self.goto(f"#/loans/{loan}/tasks")
        self.page.get_by_label("Evidence needed").select_option("TITLE_FEE_REVISION")
        self.page.get_by_role("button", name="Send scoped request").click()
        self.toast("simulated inbox")
        self.act(TOM)
        self.page.get_by_role("link", name=re.compile("Title Fee Revision", re.I)).first.click()
        self.page.get_by_label(re.compile("^Fee Key")).fill("title_settlement_fee")
        self.page.get_by_label(re.compile("^Amount")).fill("800.00")
        self.page.get_by_label(re.compile("^Reason")).fill("corrected invoice")
        self.page.get_by_role("button", name="Submit evidence").click()
        self.toast(re.compile("Submission validated", re.I))

        def propose_fee():
            self.goto(f"#/loans/{loan}/tasks")
            for _ in range(20):
                self.page.get_by_role("button", name="Propose CD fee correction from this evidence").click()
                try:
                    self.page.locator("dialog[open]").wait_for(timeout=4000)
                    break
                except Exception:
                    time.sleep(1)
            self.expect_text("dialog[open]", "−$461.00")
            self.dialog_button("Submit for approval")
            self.toast("Fee correction proposal is pending review")

        self.act(ANA)
        propose_fee()
        self.shot("11-regression-fee-proposal")
        assert self.cd_fee(loan) == 126100
        self.act(BEN)
        self.goto("#/approvals")
        self.page.locator("article.proposal-pending_review").first.get_by_role("button", name="Reject").click()
        self.confirm_and("Reject")
        assert self.cd_fee(loan) == 126100
        self.act(ANA)
        propose_fee()
        self.act(CY)
        self.goto("#/approvals")
        self.page.locator("article.proposal-pending_review").first.get_by_role("button", name="Approve").click()
        self.confirm_and("Approve and commit")
        self.toast("Loan is now version")
        assert self.cd_fee(loan) == 80000
        self.goto(f"#/loans/{loan}")
        self.shot("12-regression-approved")
        return {"before_minor": 126100, "after_minor": 80000, "delta_minor": -46100}

    @staticmethod
    def run_async(fn):
        import anyio
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(1) as pool:
            return pool.submit(anyio.run, fn).result()

    def agents_mcp(self) -> dict:
        """Authorize an external MCP run in the UI, drive it with the official MCP client, see it in the UI."""
        import httpx2
        from mcp import ClientSession
        from mcp.client.streamable_http import streamable_http_client

        loan = "loan-demo-001"
        self.act(ANA)
        self.goto(f"#/loans/{loan}/agents")
        self.page.get_by_role("button", name="Authorize MCP client run").click()
        d = self.page.locator("dialog[open]")
        d.get_by_label(re.compile("I authorize this agent run")).check()
        self.dialog_button("Authorize run")
        self.expect_text("main", "Run credential, shown once")
        cfg = json.loads(self.page.locator("main pre.json").first.inner_text())
        server = cfg["mcpServers"]["mortgage-closing"]
        token = server["headers"]["Authorization"]
        assert token.startswith("Bearer run_")
        self.shot("15-agents-mcp-authorized")

        async def drive():
            async with httpx2.AsyncClient(headers={"Authorization": token}, timeout=20) as http:
                async with streamable_http_client(server["url"], http_client=http) as streams:
                    async with ClientSession(streams[0], streams[1]) as s:
                        await s.initialize()
                        tools = sorted(t.name for t in (await s.list_tools()).tools)
                        summary = await s.call_tool("get_loan_summary", {"loan_id": loan})
                        other = await s.call_tool("get_loan_summary", {"loan_id": "loan-demo-002"})
                        return tools, summary, other

        tools, summary, other = self.run_async(drive)
        assert "get_loan_summary" in tools and not any(t in tools for t in ("decide_proposal", "approve_proposal"))
        assert not summary.is_error and summary.structured_content["result"]["version"] == 3, summary.structured_content
        assert other.is_error, "run token must be scoped to one loan"

        self.goto(f"#/loans/{loan}/agents")
        self.page.get_by_role("link", name=re.compile("External MCP client")).first.click()
        self.expect_text(".timeline", "get_loan_summary")
        self.expect_text(".timeline", "Succeeded")
        self.page.get_by_role("button", name="Cancel run").click()
        self.dialog_button("Cancel run")
        self.toast("Run cancelled")
        self.expect_text(".run-head", "Cancelled")
        self.shot("16-agents-run-detail-cancelled")

        async def after_cancel():
            async with httpx2.AsyncClient(headers={"Authorization": token}, timeout=20) as http:
                r = await http.post(server["url"], json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
                                    headers={"Accept": "application/json, text/event-stream"})
                return r.status_code

        assert self.run_async(after_cancel) == 401
        return {"tools_listed": len(tools), "loan_scoped": True, "ui_timeline": True, "revoked_after_cancel": True}

    def cd_fee(self, loan: str) -> int:
        fees = self.base_loan(loan)["snapshot"]["disclosures"]["cd"]["fees"]
        return next(f["amount_minor"] for f in fees if f["fee_key"] == "title_settlement_fee")

    def states(self) -> dict:
        # Permission denied: the one-loan closer cannot open another loan.
        self.act(LIM)
        self.goto("#/loans/loan-demo-003")
        self.expect_text("main", re.compile("not available to this identity|Not found", re.I))
        self.shot("13-state-permission-denied")
        # Disconnected: block API traffic and wait for the health banner.
        self.act(ANA)
        self.goto("#/dashboard")
        self.page.route("**/health", lambda route: route.abort())
        self.page.evaluate("window.dispatchEvent(new Event('offline'))")
        self.expect_text(".netbanner:not([hidden])", "Disconnected", timeout=20000)
        self.shot("14-state-disconnected")
        self.page.unroute("**/health")
        self.expect_text("body", re.compile("."))
        # Session end â†’ start screen.
        self.page.evaluate("sessionStorage.clear()")
        self.page.reload()
        self.expect_text("main", "Start an isolated session")
        return {"permission_denied": True, "disconnected_banner": True, "session_cleared_to_start": True}

    def upload_disclosure(self, extension: str) -> dict:
        from playwright.sync_api import expect

        self.start()
        self.page.get_by_text("Try the guided walkthrough", exact=True).click()
        expect(self.page.get_by_text("Select SYN-A-0001 and open the upload.", exact=True)).to_be_visible()
        self.page.get_by_label("Loan to review").select_option("loan-demo-001")
        self.page.get_by_role("button", name="Open upload").click()
        file = Path(__file__).resolve().parent.parent / "fixtures" / "synthetic" / "scenario_a" / f"closing_disclosure.{extension}"
        self.page.get_by_label("Choose a file from your computer (PDF or JSON)").set_input_files(file)
        self.page.get_by_role("button", name="Upload", exact=True).click()
        self.expect_text(".intake-result", "Disclosure results", timeout=30000)
        self.expect_text(".intake-result", "$615.00")
        expect(self.page.locator(".intake-result dt").filter(has_text="Separate finance-charge understatement")
               .locator("+ dd")).to_have_text("$495.00")
        self.expect_text(".intake-result", "$120.00")
        self.expect_text(".viewer", "/closing_disclosure/disclosed/apr_pct")
        if extension == "pdf":
            self.expect_text(".viewer", "PDF page 1")
        self.no_overflow(f"{extension} disclosure results")
        self.shot(f"guided-{extension}-results")
        summary = f"{self.profile}-guided-{extension}-summary.png"
        self.page.locator(".intake-result").screenshot(path=self.out / summary)
        self.shots.append(summary)
        self.page.get_by_role("link", name="Review in Compliance").click()
        self.expect_text(".figures", "$615.00")
        self.goto("#/loans/loan-demo-002/evidence")
        self.page.get_by_label("Choose a file from your computer (PDF or JSON)").set_input_files(file)
        self.page.get_by_role("button", name="Upload", exact=True).click()
        self.expect_text(".intake-result", "artifact refers to a different loan", timeout=30000)
        self.expect_text(".case-status", "Version 1")
        return {"format": extension, "cure_minor": 61500, "finance_charge_understatement_minor": 49500,
                "pdf_page_provenance": extension == "pdf", "wrong_loan_rejected": True}


def run_profile(browser, base: str, out: Path, name: str, width: int, height: int) -> dict:
    ctx = browser.new_context(viewport={"width": width, "height": height}, reduced_motion="reduce",
                              is_mobile=name == "mobile", has_touch=name == "mobile")
    page = ctx.new_page()
    page.set_default_timeout(15000)
    errors: list[str] = []
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" and "ERR_FAILED" not in m.text
            and "net::" not in m.text and "Failed to load resource" not in m.text else None)
    flow = Flow(page, base, out, name)
    try:
        flow.start()
        report = {"viewport": [width, height], "scenario_a": flow.scenario_a(), "scenario_b": flow.scenario_b(),
                  "scenario_c": flow.scenario_c(), "regression": flow.regression()}
        if name == "desktop":
            report["agents_mcp"] = flow.agents_mcp()
        report["states"] = flow.states()
        report["guided_intake"] = flow.upload_disclosure("json" if name == "desktop" else "pdf")
    except Exception:
        page.screenshot(path=out / f"{name}-FAILED.png", full_page=True)
        print("console:", errors)
        raise
    report["screenshots"] = flow.shots
    report["console_errors"] = errors
    ctx.close()
    assert not errors, errors
    return report


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", type=Path, default=Path("evidence/workspace"))
    ap.add_argument("--profile", choices=["desktop", "mobile", "both"], default="both")
    args = ap.parse_args()
    from playwright.sync_api import sync_playwright

    args.out.mkdir(parents=True, exist_ok=True)
    chrome = os.environ.get("MORTGAGE_CHROME", "C:/Program Files/Google/Chrome/Application/chrome.exe")
    with TemporaryDirectory(prefix="mortgage-workspace-") as directory:
        root = Path(directory)
        settings = Settings(f"sqlite:///{root / 'demo.db'}", root / "artifacts", True, b"local-workspace-test",
                            serve_frontend=True, embed_worker=True)
        db = Database(settings.database_url)
        bootstrap(db)
        app = create_app(settings, db)
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        base = f"http://127.0.0.1:{sock.getsockname()[1]}"
        server = uvicorn.Server(uvicorn.Config(app, log_level="warning", access_log=False))
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            for _ in range(200):
                if server.started:
                    break
                time.sleep(0.05)
            with sync_playwright() as pw:
                browser = pw.chromium.launch(executable_path=chrome)
                report = {"browser": browser.version, "base": "loopback, disposable SQLite", "profiles": {}}
                profiles = [("desktop", 1440, 900), ("mobile", 390, 844)]
                for name, w, hgt in profiles:
                    if args.profile in (name, "both"):
                        report["profiles"][name] = run_profile(browser, base, args.out, name, w, hgt)
                browser.close()
        finally:
            server.should_exit = True
            thread.join(timeout=10)
            sock.close()
            db.engine.dispose()
    (args.out / "workspace-browser.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(f"Workspace browser flow passed: {', '.join(report['profiles'])}")


if __name__ == "__main__":
    main()
