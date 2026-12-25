import argparse
import json
import re
import socket
import sys
import time
from pathlib import Path
from tempfile import TemporaryDirectory

from mortgage.db import ROOT, Database, Settings

sys.path.insert(0, str(ROOT / "tools"))
from mortgage.organizations import initialize
from mortgage.services import accounts

from acceptance.journey import (CHROME, VIEWPORTS, Journey, Server, case_version, context, scenario_cd,
                                wait_version_after)


def run(browser, server: Server, org: str, codes: dict, out: Path, tmp: Path) -> dict:
    base = server.base
    report: dict = {"base": "loopback, disposable SQLite, workspace mode", "steps": {}}

    # 1-3 · administrator enrollment, empty workspace, staff invitations
    admin_ctx = context(browser)
    admin = Journey(admin_ctx.new_page(), base, out)
    admin.accept_invitation(codes["admin"])
    admin.page.wait_for_url(re.compile(r"#/team"), timeout=30000)
    admin.page.get_by_text("You are the administrator").wait_for()
    admin.shot("desktop-01-admin-onboarding")
    closer_code = admin.invite("closer@example.com", "Casey Closer", "closer")
    approver_code = admin.invite("approver@example.com", "Robin Approver", "approver")
    admin.page.get_by_text("Robin Approver").wait_for(timeout=30000)
    members = admin.page.locator("main table.data tbody tr").count()
    assert members == 3, members
    report["steps"]["admin_enrollment"] = {"members": members}
    admin_ctx.close()

    # 4-7 · closer creates the loan, enters the Loan Estimate, uploads the CD; the worker processes it
    closer_ctx = context(browser)
    closer = Journey(closer_ctx.new_page(), base, out)
    closer.accept_invitation(closer_code)
    closer.page.wait_for_url(re.compile(r"#/dashboard"), timeout=30000)
    closer.page.get_by_text("Create the first loan").first.wait_for()
    closer.shot("desktop-02-empty-workspace")
    closer.page.get_by_role("link", name="Create the first loan").click()
    closer.page.wait_for_url(re.compile(r"#/newloan"), timeout=30000)
    closer.page.get_by_label("Loan reference").fill("SYN-2026-0001")
    closer.page.get_by_label("Closing date").fill("2026-12-15")
    closer.page.get_by_label("Principal (USD)").fill("400000.00")
    closer.page.get_by_label("Note rate (%)").fill("7.000")
    closer.page.get_by_label("Monthly payment (USD)").fill("2661.21")
    closer.page.get_by_label("Term (months)").fill("360")
    closer.page.get_by_label("Issued on").fill("2026-10-20")
    closer.page.get_by_label("APR (%)").fill("7.1163")
    closer.page.get_by_label("Finance charge (USD)").fill("562686.28")
    closer.page.get_by_label("Amount financed (USD)").fill("395349.32")
    closer.shot("desktop-03-new-loan-form")
    closer.page.get_by_role("button", name="Create with Loan Estimate").click()
    closer.page.wait_for_url(re.compile(r"#/loans/loan[\w-]+"), timeout=30000)
    loan_id = closer.page.url.split("#/loans/")[1].split("/")[0]
    closer.page.locator(".case-status").first.wait_for(timeout=30000)
    report["steps"]["loan_created"] = {"loan_id": loan_id, "ref": "SYN-2026-0001"}

    closer.upload(loan_id, scenario_cd("cd-loan1", tmp, "SYN-2026-0001"))
    closer.page.get_by_text("Extracted fields").first.wait_for(timeout=60000)
    closer.goto(f"#/loans/{loan_id}")
    try:
        closer.page.wait_for_function("() => document.querySelector('.case-status')?.textContent.includes('Version 2')", timeout=90000)
    except Exception:
        print("CASE:", closer.page.locator('main').inner_text()[:2000])
        closer.shot("debug-after-upload")
        raise
    closer.shot("desktop-04-disclosure-processed")
    closer.run_checks(2)
    assert "TRID_CURE" in closer.page.locator(".findings").first.inner_text(), closer.page.locator(".findings").first.inner_text()
    report["steps"]["disclosure_processed"] = {"applied_version": 2, "evaluated_version": 2}

    # 8 · financial investigation and the LE/CD comparison
    closer.page.get_by_role("button", name=re.compile(r"^Finance charge")).first.click()
    closer.page.locator(".finding-inspector").wait_for()
    closer.shot("desktop-05-findings-and-le-cd")
    figures = closer.page.locator(".figures").first.inner_text()
    assert "$615.00" in figures, figures
    report["steps"]["investigation"] = {"cure": "$615.00", "explained": True}

    # 9 · counterparty request + one-use access code (the insured risk the checks flagged)
    closer.open_tab("Requests")
    closer.page.get_by_label("Evidence needed").select_option("INSURANCE_BINDER")
    closer.page.get_by_label("Counterparty name").fill("Beacon Insurance (simulated)")
    closer.page.get_by_role("button", name="Create request and access code").click()
    peer_code = closer.page.locator("input.invite-code").input_value()
    peer_subject = closer.page.locator("dialog[open] dd code").first.inner_text()
    closer.page.get_by_role("button", name="Done").click()
    closer.shot("desktop-06-request-created")
    report["steps"]["counterparty_request"] = {"kind": "INSURANCE_BINDER"}

    # 10-11 · the counterparty submits in its own scoped session; the receipt is the server record
    peer_ctx = context(browser)
    peer = Journey(peer_ctx.new_page(), base, out)
    peer.accept_invitation(peer_code)
    peer.page.wait_for_url(re.compile(r"#/counterparty"), timeout=30000)
    peer.page.get_by_role("link", name=re.compile("Insurance Binder", re.I)).first.click()
    peer.page.get_by_label("Binder Status").select_option("BOUND")
    peer.page.get_by_label("Coverage Amount (USD)").fill("420000.00")
    peer.page.get_by_label("Annual Premium (USD)").fill("4380.00")
    peer.page.get_by_label("Effective Date").fill("2026-12-10")
    peer.shot("desktop-07-counterparty-form")
    peer.page.get_by_role("button", name="Submit evidence").click()
    peer.page.get_by_text(re.compile("Submission validated", re.I)).first.wait_for(timeout=60000)
    peer.goto("#/counterparty")
    peer.page.get_by_role("link", name=re.compile("Insurance Binder", re.I)).first.click()
    peer.page.get_by_role("button", name="Receipt", exact=True).first.click()
    peer.page.locator("dialog[open]").wait_for()
    peer.page.get_by_text("SERVER_RECORD").first.wait_for(timeout=30000)
    peer.shot("desktop-08-server-receipt")
    peer.page.get_by_role("button", name="Close").click()
    peer_ctx.close()

    fresh_ctx = context(browser)
    fresh = Journey(fresh_ctx.new_page(), base, out)
    fresh.sign_in(org, peer_subject)
    fresh.page.wait_for_url(re.compile(r"#/counterparty"), timeout=30000)
    fresh.page.get_by_role("link", name=re.compile("Insurance Binder", re.I)).first.click()
    fresh.page.get_by_role("button", name="Receipt", exact=True).first.click()
    fresh.page.locator("dialog[open]").wait_for()
    fresh.page.get_by_text("SERVER_RECORD").first.wait_for(timeout=30000)
    fresh.shot("desktop-09-receipt-after-fresh-signin")
    fresh_ctx.close()
    report["steps"]["receipts"] = {"submitted": True, "fresh_browser": True, "source": "SERVER_RECORD"}

    # 12-13 · the closer proposes the server-calculated correction; a different person approves it
    closer.goto(f"#/loans/{loan_id}")
    time.sleep(2)   # the worker applies the validated evidence and re-evaluates
    closer.goto(f"#/loans/{loan_id}/compliance")
    check_button = closer.page.get_by_role("button", name=re.compile(r"^Run the checks"))
    if check_button.count():
        check_button.first.click()
        closer.page.wait_for_function("() => !document.querySelector('main .state-loading')", timeout=60000)
    closer.page.get_by_role("button", name="Propose the fix").click()
    closer.page.locator("dialog[open]").wait_for()
    closer.shot("desktop-10-correction-dialog")
    closer.page.get_by_role("button", name="Submit for approval").click()
    closer.page.get_by_text(re.compile("proposed|pending review", re.I)).first.wait_for(timeout=30000)
    closer.goto(f"#/loans/{loan_id}")
    before_approval = case_version(closer.page)

    approver_ctx = context(browser)
    approver = Journey(approver_ctx.new_page(), base, out)
    approver.accept_invitation(approver_code)
    approver.page.wait_for_url(re.compile(r"#/dashboard"), timeout=30000)
    approver.goto("#/approvals")
    approver.page.locator("article.proposal-pending_review").first.wait_for(timeout=30000)
    approver.shot("desktop-11-approval-inbox")
    approver.page.locator("article.proposal-pending_review").first.get_by_role("button", name="Approve").click()
    dialog = approver.page.locator("dialog[open]")
    dialog.get_by_role("checkbox").check()
    try:
        # The word "Approved" is on the page before the decision, so wait for the server's answer instead.
        with approver.page.expect_response(re.compile(r"/proposals/[^/]+/decision"), timeout=30000) as decided:
            dialog.get_by_role("button", name="Approve and commit").click()
        assert decided.value.ok, decided.value.status
    except Exception:
        print("BEFORE:", before_approval, "TOASTS:", approver.page.locator("#toasts").inner_text())
        print("API:", approver.page.evaluate("async (id) => { const l = await (await fetch('/v1/loans/' + id)).json(); const p = await (await fetch('/v1/loans/' + id + '/proposals')).json(); return { version: l.version, proposals: p.items.map(x => [x.state, x.decide_blocker]) }; }", loan_id))
        approver.shot("debug-approval")
        raise
    approver_ctx.close()

    closer.goto(f"#/loans/{loan_id}")
    committed = wait_version_after(closer.page, loan_id, before_approval)
    closer.page.reload()
    closer.page.wait_for_function("() => !!document.querySelector('.case-status')", timeout=30000)
    closer.shot("desktop-12-approved-version")

    # 14 · final readiness: re-check the cured version, ask to mark ready, second independent approval
    closer.goto(f"#/loans/{loan_id}/compliance")
    check_button = closer.page.get_by_role("button", name=re.compile(r"^Run the checks"))
    if check_button.count():
        check_button.first.click()
        closer.page.wait_for_function("() => !document.querySelector('main .state-loading')", timeout=60000)
    closer.page.locator(".figures, .findings").first.wait_for(timeout=60000)
    closer.open_tab("Fixes & approvals")
    closer.page.get_by_role("button", name="Ask to mark ready for external review").click()
    closer.page.get_by_role("button", name="Submit for approval").click()
    closer.page.get_by_text(re.compile("pending", re.I)).first.wait_for(timeout=30000)

    second_ctx = context(browser)
    second = Journey(second_ctx.new_page(), base, out)
    second.sign_in(org, "approver@example.com")
    second.goto("#/approvals")
    second.page.locator("article.proposal-pending_review").first.get_by_role("button", name="Approve").click()
    dialog = second.page.locator("dialog[open]")
    dialog.get_by_role("checkbox").check()
    with second.page.expect_response(re.compile(r"/proposals/[^/]+/decision"), timeout=30000) as decided:
        dialog.get_by_role("button", name="Approve and commit").click()
    assert decided.value.ok, decided.value.status
    second_ctx.close()

    closer.goto(f"#/loans/{loan_id}")
    closer.page.get_by_text("Ready For External Review").first.wait_for(timeout=60000)
    readiness = closer.page.locator(".case-status").inner_text()
    assert "Not available" in closer.page.locator(".facts").inner_text()
    closer.shot("desktop-13-ready-for-external-review")

    # 15 · audit integrity, verified in the browser
    closer.open_tab("History")
    closer.page.get_by_role("button", name=re.compile("Verify in this browser", re.I)).click()
    closer.page.get_by_text("Valid.").first.wait_for(timeout=30000)
    closer.shot("desktop-14-audit-verified")

    summary = closer.page.evaluate("""async () => {
      const r = await fetch('/v1/loans/' + location.hash.split('/')[2], { headers: { Accept: 'application/json' } });
      return r.json();
    }""")
    assert summary["release_allowed"] is False
    report["steps"]["approval_and_readiness"] = {
        "version": summary["version"], "readiness": summary["readiness"],
        "release_allowed": summary["release_allowed"], "browser_readiness": readiness.splitlines()[0],
    }

    # 16 · rejected-disclosure recovery, driven only through the upload control
    wrong = scenario_cd("wrong-loan", tmp, "SYN-SOMEBODY-ELSE")
    closer.upload(loan_id, wrong)
    closer.page.wait_for_function("() => !document.querySelector('.intake-result .state-loading')", timeout=60000)
    closer.goto(f"#/loans/{loan_id}")
    closer.page.get_by_text("The case is not blocked.").wait_for(timeout=30000)
    closer.shot("desktop-14-rejected-after-accepted-not-blocked")
    rejected_note = closer.page.locator(".authority").inner_text()
    assert "every upload was refused" not in rejected_note
    report["steps"]["rejected_after_accepted"] = {"blocked": False}

    # a loan with no accepted disclosure: the same refusal blocks it, with the server's reason
    closer.goto("#/portfolio")
    loan2 = closer.create_loan("SYN-2026-0002", "2026-12-20", "250000.00", "6.500", "1580.17", "360",
                               "2026-10-25", "6.6123", "313000.00", "246200.00")
    closer.upload(loan2, wrong)
    closer.goto(f"#/loans/{loan2}")
    closer.page.get_by_text("The case is blocked. No closing disclosure has been accepted").wait_for(timeout=30000)
    closer.shot("desktop-15-rejected-without-record-blocked")
    report["steps"]["rejected_without_record"] = {"blocked": True, "loan_id": loan2}

    # recovery by a correct upload of the same document kind
    correct = scenario_cd("correct-loan2", tmp, "SYN-2026-0002")
    closer.upload(loan2, correct)
    closer.page.wait_for_function("() => !document.querySelector('.intake-result .state-loading')", timeout=60000)
    for _ in range(40):
        state = closer.page.evaluate("async (id) => (await (await fetch('/v1/loans/' + id)).json()).workflow.disclosure_of_record_state", loan2)
        if state == "APPLIED":
            break
        closer.page.wait_for_timeout(1000)
    else:
        raise AssertionError("the corrected disclosure never became the document of record")
    closer.goto(f"#/loans/{loan2}")
    closer.page.reload()
    closer.page.wait_for_function("() => !document.querySelector('main .state-loading')", timeout=30000)
    panel = closer.page.locator(".authority").inner_text()
    assert "applied" in panel.lower(), panel
    closer.shot("desktop-16-recovered-by-correct-upload")
    report["steps"]["recovery"] = {"recovered": True, "blocked_before": True}

    # four viewports: real rendered screens plus the no-horizontal-overflow check
    layout: dict[str, list[str]] = {}
    for name, (w, h) in VIEWPORTS.items():
        ctx = context(browser, w, h, mobile=name == "phone")
        view = Journey(ctx.new_page(), base, out)
        view.sign_in(org, "closer@example.com")
        view.goto("#/dashboard")
        view.page.locator(".dash-head h1").wait_for(timeout=30000)
        view.shot(f"{name}-dashboard")
        view.goto(f"#/loans/{loan_id}")
        view.page.locator(".authority").wait_for(timeout=30000)
        view.shot(f"{name}-case-summary")
        view.goto(f"#/loans/{loan_id}/compliance")
        view.page.locator(".figures, .findings").first.wait_for(timeout=60000)
        view.shot(f"{name}-checks")
        inner, scroll = view.page.evaluate("[innerWidth, document.documentElement.scrollWidth]")
        assert inner <= w and scroll - w <= 1, f"{name}: layout {inner}px, content {scroll}px, device {w}px"
        header = view.page.locator(".topbar").bounding_box()["height"]
        assert header < (150 if name != "phone" else 190), f"{name}: header {header}px"
        layout[name] = view.shots
        ctx.close()
    report["layout"] = layout
    closer_ctx.close()
    return report


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", type=Path, default=Path("evidence/integration"))
    args = ap.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    from playwright.sync_api import sync_playwright

    with TemporaryDirectory(prefix="verdict-integration-", ignore_cleanup_errors=True) as directory:
        root = Path(directory)
        probe = socket.socket()
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
        probe.close()
        # A real worker (embedded here; the launcher runs it as its own process) processes every upload.
        settings = Settings(f"sqlite:///{root / 'workspace.db'}", root / "artifacts", False, b"integration-view-secret",
                            public_origin=f"http://127.0.0.1:{port}", frontend_home="/workspace/",
                            embed_worker=True)
        server = Server(settings, port).start()
        try:
            db = Database(settings.database_url)
            db.migrate()
            org = initialize(db, "Synthetic closing office")["tenant_id"]
            admin = accounts.bootstrap_admin(db, org, "admin", "Synthetic Administrator")
            db.engine.dispose()
            codes = {"admin": admin["invitation_code"]}
            with sync_playwright() as pw:
                browser = pw.chromium.launch(executable_path=CHROME)
                report = {"browser": browser.version, "organization": org}
                report["journey"] = run(browser, server, org, codes, args.out, root)
                browser.close()
        finally:
            server.stop()
        # 17 · persistence: a new process over the same database serves the same records
        restarted = Server(settings, port).start()
        try:
            with sync_playwright() as pw:
                browser = pw.chromium.launch(executable_path=CHROME)
                ctx = browser.new_context(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
                page = ctx.new_page()
                view = Journey(page, restarted.base, args.out)
                view.sign_in(org, "closer@example.com")
                view.goto("#/portfolio")
                page.get_by_text("SYN-2026-0001").first.wait_for(timeout=30000)
                page.get_by_role("link", name="SYN-2026-0001").first.click()
                page.wait_for_function("() => /Version \\d/.test(document.querySelector('.case-status')?.textContent || '')", timeout=30000)
                status = page.locator(".case-status").inner_text()
                view.shot("desktop-17-persistence-after-restart")
                report["persistence"] = {"status": status.splitlines()[0], "survived_restart": True}
                browser.close()
        finally:
            restarted.stop()
    (args.out / "workspace-integration.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({k: v for k, v in report.items() if k in ("browser", "persistence")}, indent=2))
    print(f"Integrated workspace acceptance passed. Screenshots in {args.out}")


if __name__ == "__main__":
    main()
