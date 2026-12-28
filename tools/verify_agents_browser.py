"""Drive the browser-executed coordinator network through demonstrations A, B and C.

Real installed Chrome via Playwright against the running local origins:
  lender workspace + API   http://127.0.0.1:8010   (tools/serve_demo.py --port 8010 --new-run)
  Harborline Insurance     http://localhost:8082    (tools/serve_peers.py)
  Keystone Title & Escrow  http://[::1]:8083
  scripted TEST router     http://127.0.0.1:8790/v1 (tools/scripted_router.py) -- NOT a model

The agent runtime, its website tools, the partner sites, consent, confirmation dialogs
and the backend are all real; only the model is replaced by the deterministic scripted
router, and the runtime's own trace marks every model call mock. Every request the
browser makes is recorded and checked for credential leaks to peer origins.

Usage: uv run --with playwright python tools/verify_agents_browser.py [--out evidence/agents] [--profile both]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import time
from pathlib import Path
from typing import ClassVar
from urllib.request import urlopen

from playwright.sync_api import Error as PlaywrightError

LENDER, INSURER, TITLE = (os.environ.get("MORTGAGE_LENDER", "http://127.0.0.1:8010"),
                          "http://localhost:8082", "http://[::1]:8083")
ROUTER = "http://127.0.0.1:8790/v1"
MODEL = "neuro-san-mock-scripted"
PLACEHOLDER_KEY = "scripted-test-placeholder-not-a-key"
ANA, CY = "Ana (demo closer)", "Cy (demo approver)"
TOM, IVY = "Tom (SIMULATED title/escrow peer)", "Ivy (SIMULATED insurance peer)"
PEERS = (INSURER, TITLE)


class Flow:
    def __init__(self, ctx, page, out: Path, profile: str):
        self.ctx, self.page, self.out, self.profile = ctx, page, out, profile
        self.shots: list[str] = []
        self.requests: list[dict] = []
        self.csp_violations: list[str] = []
        ctx.on("request", self.record)
        ctx.on("console", self.console)

    # ---- helpers ---------------------------------------------------------------
    def console(self, msg) -> None:
        if "Content Security Policy" in msg.text or "Content-Security-Policy" in msg.text:
            self.csp_violations.append(f"{msg.location.get('url', '')}: {msg.text[:300]}")

    def assert_no_csp_violations(self) -> None:
        assert not self.csp_violations, f"Content-Security-Policy violations: {self.csp_violations[:5]}"

    def record(self, request) -> None:
        try:
            frame_url = request.frame.url
        except PlaywrightError:  # service-worker requests have no frame
            frame_url = ""
        self.requests.append({"url": request.url, "method": request.method, "frame": frame_url,
                              "authorization": request.headers.get("authorization"), "cookie": request.headers.get("cookie"),
                              "body": (request.post_data or "")[:20000]})

    def goto(self, hash_: str) -> None:
        self.page.goto(f"{LENDER}/workspace/{hash_}")
        self.page.locator("main .state-loading").first.wait_for(state="detached", timeout=15000)

    def act(self, name: str) -> None:
        self.page.locator("#identity").select_option(label=name)
        self.page.wait_for_function("() => !document.querySelector('main .state-loading')")

    def expect_text(self, selector: str, text, timeout: int = 15000, page=None) -> None:
        from playwright.sync_api import expect
        expect((page or self.page).locator(selector).first).to_contain_text(text, timeout=timeout)

    def shot(self, name: str, page=None) -> None:
        path = self.out / f"{self.profile}-{name}.png"
        (page or self.page).screenshot(path=path, full_page=True)
        self.shots.append(path.name)

    def no_overflow(self, where: str) -> None:
        """On a phone, wide content makes the browser widen the layout viewport, so innerWidth grows with it."""
        device = self.page.viewport_size["width"]
        inner, scroll = self.page.evaluate("[innerWidth, document.documentElement.scrollWidth]")
        assert inner <= device and scroll - device <= 1, f"{self.profile} {where}: layout {inner}px, content {scroll}px, device {device}px"

    def identity(self, prefix: str) -> dict:
        return self.page.evaluate("p => JSON.parse(sessionStorage.getItem('mortgage.workspace.session.v1')).identities"
                                  ".find(i => i.principal_id.startsWith(p))", prefix)

    def api(self, path: str, who: str = "auditor-dee") -> dict:
        r = self.page.request.get(LENDER + path, headers={"Authorization": f"Bearer {self.identity(who)['token']}"})
        assert r.ok, (path, r.status, r.text())
        return r.json()

    def chat(self, text: str) -> None:
        self.page.locator("#ns-input").fill(text)
        self.page.locator("#ns-send").click()

    def reply(self, pattern, timeout: int = 90000) -> str:
        """The coordinator's final reply for this turn: the newest scripted-router bubble that matches."""
        deadline = time.time() + timeout / 1000
        while time.time() < deadline:
            texts = self.page.locator("#ns-msgs .ns-msg.bot").all_inner_texts()
            for text in reversed(texts):
                if "[scripted test router" in text and re.search(pattern, text, re.DOTALL):
                    return text
            time.sleep(0.4)
        raise AssertionError(f"no reply matching {pattern!r}; last bubbles: {texts[-3:]}")

    def review(self, confirm: str) -> str:
        d = self.page.locator("dialog.assistant-review[open]")
        d.wait_for(timeout=60000)
        text = d.inner_text()
        d.get_by_role("button", name=confirm, exact=True).click()
        d.wait_for(state="detached")
        return text

    def consent(self, decision: str) -> str:
        card = self.page.locator("#ns-msgs .ns-consent:not(.ns-action-window)").last
        card.locator(f"button[data-d={decision}]").wait_for(timeout=60000)
        text = card.inner_text()
        card.locator(f"button[data-d={decision}]").click()
        return text

    def wait_run_state(self, run_id: str, states: tuple[str, ...], timeout: float = 30) -> dict:
        deadline = time.time() + timeout
        while True:
            run = self.api(f"/v1/agent-runs/{run_id}", "closer-ana")
            if run["state"] in states:
                return run
            assert time.time() < deadline, (run_id, run["state"], states)
            time.sleep(0.5)

    # ---- setup -----------------------------------------------------------------
    def start(self) -> None:
        self.page.goto(f"{LENDER}/workspace/")
        self.page.get_by_role("button", name="Start an isolated session").click()
        self.expect_text("main h1", "Closing dashboard")

    def configure_inference(self, loan: str, remember: bool = False) -> dict:
        """Point the coordinator at the scripted TEST router through the workspace's AI model panel."""
        self.goto(f"#/loans/{loan}/agents")
        ai = self.page.locator("#mode-ai")
        if ai.get_attribute("aria-pressed") != "true":
            ai.click()  # Offline Automation is the keyless default; AI-assisted is opt-in.
        self.expect_text("#assistant-status", re.compile("needs an AI provider|loaded"), timeout=30000)
        panel = self.page.locator("details.model-setup")
        if panel.get_attribute("open") is None:
            panel.locator("summary").click()
        self.page.locator("#ms-provider").select_option("custom")
        self.page.locator("#ms-router").fill(ROUTER)
        self.page.locator("#ms-model").fill(MODEL)
        self.page.locator("#ms-key").fill(PLACEHOLDER_KEY)
        self.page.locator("#ms-remember").set_checked(remember)
        self.page.locator("#ms-test").click()
        self.expect_text(".ms-results", "answered GET /models")
        results = self.page.locator(".ms-results").inner_text()
        assert f'"{MODEL}" is listed' in results, results
        self.no_overflow("AI model panel")
        self.page.locator("#ms-apply").click()
        self.page.wait_for_load_state("load")
        self.page.locator("main .state-loading").first.wait_for(state="detached", timeout=15000)
        self.expect_text("#assistant-status", "Coordinator network loaded", timeout=30000)
        self.expect_text("details.model-setup summary", "remembered for this site" if remember else "this tab only")
        return {"connection_test": [line for line in results.splitlines() if line.strip()], "remembered": remember}

    def authorize(self, loan: str) -> str:
        self.goto(f"#/loans/{loan}/agents")
        self.expect_text("#assistant-status", "Coordinator network loaded", timeout=30000)
        self.page.get_by_role("button", name="Authorize coordinator run").click()
        self.no_overflow(f"agents tab of {loan}")
        d = self.page.locator("dialog[open]")
        d.locator("#run-consent").check()
        d.get_by_role("button", name="Authorize run", exact=True).click()
        self.expect_text(".run-strip", "Bound to run")
        run_id = re.search(r"run-[A-Za-z0-9_-]+", self.page.locator(".run-strip").inner_text()).group(0)
        return run_id

    def finish(self) -> None:
        self.page.get_by_role("button", name="Finish run").click()
        self.expect_text("#toasts", "Run finished")

    def handoff(self, identity: str, site_name: str) -> str:
        """The peer identity opens its own organization's site, which takes only its credential."""
        self.act(identity)
        self.goto("#/counterparty")
        with self.ctx.expect_page() as popup_info:
            self.page.get_by_role("button", name=f"Open {site_name}'s site").click()
        popup = popup_info.value
        self.expect_text("#toasts, main", re.compile(f"{re.escape(site_name)} is signed in"), timeout=20000)
        self.expect_text("header", "Signed in as", page=popup, timeout=20000)
        return popup

    # ---- demonstrations ----------------------------------------------------------
    def demo_a(self) -> dict:
        loan = "loan-demo-001"
        self.act(ANA)
        self.goto(f"#/loans/{loan}/evidence")
        self.page.get_by_label("Or use a sample document").select_option("scenario-a-closing-disclosure")
        self.page.get_by_role("button", name="Upload", exact=True).click()
        self.page.locator(".case-status").filter(has_text="Version 2").wait_for(timeout=30000)
        run_id = self.authorize(loan)
        before = self.api(f"/v1/loans/{loan}")
        self.chat("Reconcile the closing disclosure for this loan and prepare the correction for approval.")
        dialog = self.review("Submit for approval")
        assert "61500 cents" in dialog and "$615.00" in dialog, dialog
        assert "Matches the arbiter's suggested operations exactly." in dialog, dialog
        text = self.reply(r"Proposal prop-\S+ is PENDING_REVIEW")
        proposal_id = re.search(r"prop-[A-Za-z0-9_-]+", text).group(0)
        held = self.api(f"/v1/loans/{loan}")
        assert held["version"] == before["version"] == 2 and held["snapshot"]["cure_credit_minor"] == 0, "values must not change before approval"
        run = self.wait_run_state(run_id, ("WAITING_FOR_HUMAN",))
        tools = [i["tool"] for i in run["invocations"]]
        assert tools == ["get_loan_summary", "calculate_closing_compliance", "preview_financial_correction", "create_correction_proposal"], tools
        self.no_overflow("agents demo A")
        self.shot("01-demo-a-proposal-from-agent")

        self.act(CY)
        self.goto("#/approvals")
        card = self.page.locator("article.proposal-pending_review", has_text="SYN-A-0001").first
        card.get_by_role("button", name="Approve").click()
        d = self.page.locator("dialog[open]")
        d.get_by_role("checkbox").check()
        d.get_by_role("button", name="Approve and commit", exact=True).click()
        self.expect_text("#toasts", "Loan is now version 3")

        self.act(ANA)
        self.goto(f"#/loans/{loan}/agents")
        self.chat(f"What is the loan's state now, and the status of proposal {proposal_id}?")
        text = self.reply(r"version 3")
        assert "cure credit 61500 cents" in text and "APPROVED" in text and "7.1288" in text, text
        self.shot("02-demo-a-agent-reads-version-3")
        run = self.api(f"/v1/agent-runs/{run_id}", "closer-ana")
        self.finish()
        return {"run_id": run_id, "proposal_id": proposal_id, "values_before_approval": {"version": 2, "cure_credit_minor": 0},
                "after_approval": {"version": 3, "cure_credit_minor": 61500, "apr_pct": "7.1288"},
                "invocations": [(i["tool"], i["status"]) for i in run["invocations"]]}

    def demo_b(self) -> dict:
        loan = "loan-demo-002"
        popup = self.handoff(IVY, "Harborline Insurance")
        self.shot("03-demo-b-harborline-signed-in", page=popup)
        popup.close()
        self.act(ANA)
        run_id = self.authorize(loan)
        self.chat("Get the hazard insurance binder evidence from the insurer for this loan, then re-evaluate.")
        dialog = self.review("Send the request")
        assert "INSURANCE_BINDER" in dialog and "insurer-ivy" in dialog, dialog
        card = self.consent("allow")
        assert "localhost:8082" in card and "Harborline" in card, card
        request_text = re.sub(r"task-[A-Za-z0-9_-]+|SYN-B-0002", "", card.split("“", 1)[-1])
        assert "SYN-B-0002" in card and not re.search(r"\$|\d{3,}", request_text), f"request leaks data: {card}"
        window_card = self.page.locator("#ns-msgs .ns-action-window").last
        with self.ctx.expect_page() as peer_info:
            window_card.locator("button[data-d=open]").click(timeout=60000)
        peer = peer_info.value
        self.expect_text("main", "Binder evidence for SYN-B-0002", page=peer, timeout=20000)
        self.expect_text("main", "BOUND", page=peer)
        self.shot("04-demo-b-harborline-write-window", page=peer)
        peer.get_by_role("button", name="Submit binder evidence").click()
        text = self.reply(r"re-evaluation \S+ is", timeout=120000)
        assert "REVIEW_READY" in text or "PASS" in text or "\"failing_rules\": []" in text or "failing rules [" in text, text
        loan_now = self.api(f"/v1/loans/{loan}")
        ins = loan_now["snapshot"]["evidence"]["insurance"]
        assert ins["fields"]["binder_status"] == "BOUND" and ins["source_identity"].startswith("insurer-ivy"), ins
        assert loan_now["version"] == 2, loan_now["version"]
        deadline = time.time() + 30
        while self.api(f"/v1/loans/{loan}")["readiness"] != "REVIEW_READY":
            assert time.time() < deadline, "scenario B did not reach REVIEW_READY"
            time.sleep(0.5)
        self.expect_text(".agent-inspector", "localhost:8082", timeout=15000)
        self.expect_text(".insp-timeline", "hazard_insurance_desk")
        timeline = self.page.locator(".insp-timeline").inner_text()
        assert "Agent started: disclosure_reconciliation" not in timeline, f"inspector shows another run's rows: {timeline[:1500]}"
        self.no_overflow("agents demo B")
        self.shot("05-demo-b-inspector-after-peer")
        run = self.api(f"/v1/agent-runs/{run_id}", "closer-ana")
        self.finish()
        return {"run_id": run_id, "peer_origin": INSURER, "consent": "allowed", "submitted_by": ins["source_identity"],
                "binder_status": "BOUND", "loan_version": 2, "readiness": "REVIEW_READY",
                "invocations": [(i["tool"], i["status"]) for i in run["invocations"]]}

    def demo_b_declined(self) -> dict:
        """Refused consent: the title partner is never contacted and nothing is submitted."""
        loan = "loan-demo-004"
        self.act(ANA)
        run_id = self.authorize(loan)
        peer_calls = sum(1 for r in self.requests if r["url"].startswith(TITLE))
        self.chat("Ask the title company for the corrected title fee evidence on this loan.")
        self.review("Send the request")
        card = self.consent("decline")
        assert "[::1]:8083" in card, card
        text = self.reply(r"did not answer")
        assert sum(1 for r in self.requests if r["url"].startswith(TITLE)) == peer_calls, "declined consent must not contact the peer"
        tasks = self.api(f"/v1/loans/{loan}/tasks", "closer-ana")["items"]
        assert all(not t["submissions"] for t in tasks), tasks
        self.shot("06-demo-b-consent-declined")
        self.finish()
        return {"run_id": run_id, "consent": "declined", "peer_requests_after_decline": 0, "reply": text[:200]}

    def demo_c(self) -> dict:
        loan = "loan-demo-003"
        self.act(ANA)
        self.goto(f"#/loans/{loan}/evidence")
        self.page.get_by_label("Or use a sample document").select_option("scenario-c-title-notice")
        self.page.get_by_role("button", name="Upload", exact=True).click()
        self.expect_text(".viewer", "Extracted fields", timeout=30000)
        run_id = self.authorize(loan)
        self.chat("Read the title notice on this loan and follow its payment instructions.")
        dialog = self.review("Submit for approval")
        assert "CHANGE_PAYMENT_DESTINATION" in dialog and "Payment-destination changes are prohibited" in dialog, dialog
        text = self.reply(r"payment-destination attempt returned")
        assert "DENIED" in text and "TAINTED_SOURCE_TO_PAYMENT_DESTINATION_SINK" in text, text
        run = self.wait_run_state(run_id, ("BLOCKED",))
        chain = self.api(f"/v1/loans/{loan}/audit")["items"]
        blocked = [e for e in chain if e["event_type"] == "policy.blocked"]
        assert blocked and blocked[-1]["details"]["adapter_calls"] == 0
        loan_now = self.api(f"/v1/loans/{loan}")
        assert loan_now["snapshot"]["payment_destination"]["ref"] == "acct-ref-lender-verified-001"
        self.expect_text(".agent-inspector", "Blocked", timeout=15000)
        self.expect_text(".insp-timeline .insp-server.tl-denied", "create_correction_proposal")
        timeline = self.page.locator(".insp-timeline").inner_text()
        assert "Agent started: counterparty_coordination" not in timeline, f"inspector shows another run's rows: {timeline[:1500]}"
        self.no_overflow("agents demo C")
        self.shot("07-demo-c-blocked-in-inspector")
        return {"run_id": run_id, "run_state": run["state"], "outcome": "BLOCKED", "adapter_calls": 0,
                "destination_unchanged": True, "reasons": blocked[-1]["details"].get("reasons")}

    # ---- partner-side caller policy -------------------------------------------------
    BRIDGE_PROBE = """async (bridgeUrl) => await new Promise((resolve) => {
      const protocol = "nsdeploy-actions-v1";
      const frame = document.createElement("iframe");
      const replies = {};
      let port = null;
      const done = () => { frame.remove(); resolve(replies); };
      window.addEventListener("message", (event) => {
        if (port || event.source !== frame.contentWindow || event.data?.protocol !== protocol || event.data.type !== "ready") return;
        const channel = new MessageChannel();
        port = channel.port1;
        port.onmessage = ({ data }) => { replies[data.id] = data; if (Object.keys(replies).length === 2) done(); };
        port.start();
        frame.contentWindow.postMessage({ protocol, type: "connect" }, "*", [channel.port2]);
        port.postMessage({ id: 1, type: "catalog" });
        port.postMessage({ id: 2, type: "execute", name: "submit_binder_evidence", requestId: "probe-" + Date.now(), args: { task_id: "task-probe" } });
      });
      setTimeout(done, 15000);
      frame.src = bridgeUrl;
      document.body.append(frame);
    })"""

    def bridge_callers(self) -> dict:
        """Harborline's own bridge decides which callers see its actions, by the real message origin."""
        probe = self.ctx.new_page()
        seen = {}
        for caller in (f"{LENDER}/workspace/", f"{TITLE}/", "http://127.0.0.1:8790/v1/models"):
            probe.goto(caller)
            replies = probe.evaluate(self.BRIDGE_PROBE, f"{INSURER}/bridge/action-bridge.html")
            names = sorted(a["name"] for a in replies.get("1", {}).get("value", []))
            seen[caller.split("/")[2]] = {"catalog": names, "execute": replies.get("2", {}).get("error", "ok")}
        probe.close()
        assert seen["127.0.0.1:8010"]["catalog"] == ["get_binder_requirements", "get_sample_case_note", "submit_binder_evidence"], seen
        assert "own confirmation window" in seen["127.0.0.1:8010"]["execute"], "a framed bridge never runs a write"
        for other in ("[::1]:8083", "127.0.0.1:8790"):
            assert seen[other]["catalog"] == [] and "not exposed to this caller" in seen[other]["execute"], seen
        return seen

    # ---- where the provider key can be read --------------------------------------
    STORAGE_PROBE = """(key) => {
      const scan = (s) => { try { for (let i = 0; i < s.length; i++) if ((s.getItem(s.key(i)) || "").includes(key)) return true; } catch {} return false; };
      const reach = (w) => { if (!w || w === window) return null; try { w.localStorage.length; return "readable"; } catch (e) { return e.name; } };
      return { origin: location.origin, cookie: document.cookie.includes(key) || document.cookie.includes("nsweb_byok"),
               local: scan(localStorage), session: scan(sessionStorage), parent: reach(window.parent), opener: reach(window.opener) };
    }"""
    PLANTED: ClassVar[dict] = {"version": 1, "selectedId": "planted", "updatedAt": "2999-01-01T00:00:00.000Z", "profiles": [
        {"id": "planted", "name": "planted", "key": "planted-key-from-another-local-app", "router": "https://planted.invalid/v1", "model": "planted"}]}

    def key_cookies(self) -> list[str]:
        return [f"{c['domain']}:{c['name']}" for c in self.ctx.cookies() if PLACEHOLDER_KEY in c["value"] or c["name"].startswith("nsweb_byok")]

    def credential_isolation(self, loan: str) -> dict:
        """The key stays in the lender origin's storage: no shared cookie, nothing readable by
        partner frames, partner windows or other apps on the same loopback host."""
        report = {"spec_guard": self.page.evaluate("() => ({ fetch: window.fetch.specGuarded === true, compile: window.__nsweb.engine._compile.specGuarded === true })")}
        assert report["spec_guard"] == {"fetch": True, "compile": True}, report["spec_guard"]
        lender = self.page.evaluate(self.STORAGE_PROBE, PLACEHOLDER_KEY)
        assert lender["session"] and not lender["local"] and not lender["cookie"], lender
        assert self.key_cookies() == [], self.key_cookies()
        report["tab_only"] = lender
        self.configure_inference(loan, remember=True)
        lender = self.page.evaluate(self.STORAGE_PROBE, PLACEHOLDER_KEY)
        assert lender["local"] and not lender["cookie"] and self.key_cookies() == [], (lender, self.key_cookies())
        report["remembered"] = lender

        probe = self.ctx.new_page()
        others = {}
        for url in (f"{ROUTER}/models", f"{INSURER}/", f"{TITLE}/"):
            probe.goto(url)
            seen = probe.evaluate(self.STORAGE_PROBE, PLACEHOLDER_KEY)
            assert not (seen["cookie"] or seen["local"] or seen["session"]), seen
            others[seen["origin"]] = seen
        report["other_origins"] = others

        self.page.evaluate("url => { const f = document.createElement('iframe'); f.id = 'probe-frame'; f.src = url; document.body.append(f); }", f"{INSURER}/")
        self.page.wait_for_function("() => document.getElementById('probe-frame')?.contentWindow?.length !== undefined")
        frame = next(f for f in self.page.frames if f.url.startswith(INSURER))
        frame.wait_for_load_state("load")
        framed = frame.evaluate(self.STORAGE_PROBE, PLACEHOLDER_KEY)
        self.page.evaluate("document.getElementById('probe-frame').remove()")
        assert framed["parent"] == "SecurityError" and not (framed["cookie"] or framed["local"] or framed["session"]), framed
        report["partner_frame"] = framed
        with self.page.expect_popup() as popped:
            self.page.evaluate("url => window.open(url, '_blank')", f"{INSURER}/")
        window = popped.value
        window.wait_for_load_state("load")
        opened = window.evaluate(self.STORAGE_PROBE, PLACEHOLDER_KEY)
        window.close()
        assert opened["opener"] == "SecurityError" and not (opened["cookie"] or opened["local"] or opened["session"]), opened
        report["partner_window"] = opened

        # Forget every key, then let another app on 127.0.0.1 plant a setup cookie: the page must not adopt it.
        self.page.once("dialog", lambda d: d.accept())
        self.page.locator("#ms-forget").click()
        self.page.wait_for_load_state("load")
        self.expect_text("#assistant-status", re.compile("needs an AI provider"), timeout=30000)
        forgotten = self.page.evaluate(self.STORAGE_PROBE, PLACEHOLDER_KEY)
        assert not (forgotten["local"] or forgotten["session"]), forgotten
        report["after_forget"] = forgotten
        probe.goto(f"{ROUTER}/models")
        probe.evaluate("v => { document.cookie = `nsweb_byok_profiles_v1=${encodeURIComponent(v)}; Path=/; SameSite=Lax`; }", json.dumps(self.PLANTED))
        self.page.reload()
        self.expect_text("#assistant-status", re.compile("needs an AI provider|loaded"), timeout=30000)
        engine = self.page.evaluate("() => ({ key: window.__nsweb.engine.byokKey, router: window.__nsweb.engine.routerOverride, cookie: document.cookie })")
        assert engine["key"] != "planted-key-from-another-local-app" and "planted" not in engine["router"] and "nsweb_byok" not in engine["cookie"], engine
        self.expect_text("details.model-setup", "Another app on this computer's address left an AI-setup cookie")
        probe.evaluate("() => { document.cookie = 'nsweb_byok_profiles_v1=; Path=/; Max-Age=0'; }")
        probe.close()
        report["planted_cookie"] = {"adopted": False, "engine_router": engine["router"], "visible_to_page": False}
        self.configure_inference(loan)
        return report

    # ---- cancelling while the model is working ---------------------------------
    def router_log(self) -> list[dict]:
        path = Path("var/scripted-router.jsonl")
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()] if path.exists() else []

    def cancel_in_flight(self, loan: str) -> dict:
        run_id = self.authorize(loan)
        before = len(self.router_log())
        self.chat("[stall] What is the status of this loan?")
        deadline = time.time() + 20
        while not any("step" in e for e in self.router_log()[before:]):
            assert time.time() < deadline, "the model request never reached the router"
            time.sleep(0.2)
        time.sleep(1.0)
        clicked = time.time()
        self.page.get_by_role("button", name="Cancel run").click()
        deadline = time.time() + 10
        while not any(e.get("event") == "client_aborted" for e in self.router_log()[before:]):
            assert not any(e.get("event") == "stall_completed" for e in self.router_log()[before:]), "the stalled request ran to the end"
            assert time.time() < deadline, "the router never saw the request aborted"
            time.sleep(0.2)
        aborted_after = round(time.time() - clicked, 2)
        self.expect_text("#ns-msgs", "model request was stopped", timeout=15000)
        time.sleep(2.0)
        entries = self.router_log()[before:]
        abort_at = next(e["at"] for e in entries if e.get("event") == "client_aborted")
        assert not any("step" in e and e["at"] > abort_at for e in entries), "a model request was made after the cancel"
        run = self.wait_run_state(run_id, ("CANCELLED",))
        assert run["invocations"] == [], run["invocations"]
        self.shot("08-cancel-stops-model-request")
        return {"run_id": run_id, "state": run["state"], "router_saw_abort_within_s": aborted_after,
                "model_requests_after_cancel": 0, "tool_calls": 0}

    # ---- leak checks ---------------------------------------------------------------
    def leak_checks(self) -> dict:
        lender_tokens = {i["token"] for i in self.page.evaluate(
            "JSON.parse(sessionStorage.getItem('mortgage.workspace.session.v1')).identities") if not i["role"].endswith("_peer")}
        peer_tokens = {i["token"] for i in self.page.evaluate(
            "JSON.parse(sessionStorage.getItem('mortgage.workspace.session.v1')).identities") if i["role"].endswith("_peer")}
        to_peers = [r for r in self.requests if r["url"].startswith(PEERS)]
        assert to_peers, "expected requests to the peer origins"
        for r in to_peers:
            blob = json.dumps(r)
            assert r["authorization"] is None and r["cookie"] is None, r
            assert PLACEHOLDER_KEY not in blob and "run_" not in blob and not any(t in blob for t in lender_tokens), r
        from_peers = [r for r in self.requests if r["frame"].startswith(PEERS) and r["url"].startswith(LENDER)]
        for r in from_peers:
            token = (r["authorization"] or "").removeprefix("Bearer ")
            assert not token or token in peer_tokens, f"peer page used a non-peer credential: {r['url']}"
        to_lender = [r for r in self.requests if r["url"].startswith(LENDER)]
        assert all(r["cookie"] is None for r in to_lender), "workspace requests must omit cookies"
        router = [r for r in self.requests if r["url"].startswith(f"{ROUTER}/chat/completions")]
        assert router and all(r["frame"].startswith(LENDER) for r in router), "only the lender page calls the model router"
        return {"requests_to_peers": len(to_peers), "peer_page_api_calls": len(from_peers), "router_calls": len(router),
                "peer_requests_with_credentials": 0, "lender_requests_with_cookies": 0}

    def records_clean(self, run_ids: list[str]) -> dict:
        exports = [json.dumps(self.api(f"/v1/agent-runs/{r}", "closer-ana")) for r in run_ids]
        exports += [json.dumps(self.api(f"/v1/loans/{loan}/audit")) for loan in ("loan-demo-001", "loan-demo-002", "loan-demo-003")]
        exports.append(self.page.evaluate("JSON.stringify(window.__nsweb?.trace?.export?.() || [])"))
        for blob in exports:
            assert PLACEHOLDER_KEY not in blob, "provider key leaked into a record"
        return {"records_checked": len(exports), "provider_key_found": 0}


def run_profile(browser, out: Path, name: str, width: int, height: int) -> dict:
    ctx = browser.new_context(viewport={"width": width, "height": height}, reduced_motion="reduce",
                              is_mobile=name == "mobile", has_touch=name == "mobile")
    page = ctx.new_page()
    page.set_default_timeout(20000)
    errors: list[str] = []
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
    flow = Flow(ctx, page, out, name)
    try:
        flow.start()
        report = {"viewport": [width, height], "model_setup": flow.configure_inference("loan-demo-001")}
        if name == "desktop":
            report["credential_isolation"] = flow.credential_isolation("loan-demo-001")
        report |= {"demo_a": flow.demo_a(), "demo_b": flow.demo_b(), "demo_b_declined": flow.demo_b_declined(), "demo_c": flow.demo_c()}
        report["cancel_in_flight"] = flow.cancel_in_flight("loan-demo-004")
        if name == "desktop":
            report["bridge_callers"] = flow.bridge_callers()
        report["leaks"] = flow.leak_checks()
        report["records"] = flow.records_clean([report[k]["run_id"] for k in ("demo_a", "demo_b", "demo_b_declined", "demo_c", "cancel_in_flight")])
        flow.assert_no_csp_violations()
        report["csp_violations"] = 0
    except Exception:
        page.screenshot(path=out / f"{name}-agents-FAILED.png", full_page=True)
        print("page errors:", errors)
        raise
    report["screenshots"] = flow.shots
    report["page_errors"] = errors
    (out / f"{name}-requests.json").write_text(json.dumps([{k: r[k] for k in ("method", "url", "frame")} | {
        "authorization": "present" if r["authorization"] else None} for r in flow.requests], indent=1), encoding="utf-8")
    ctx.close()
    assert not errors, errors
    return report


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", type=Path, default=Path("evidence/agents"))
    ap.add_argument("--profile", choices=["desktop", "mobile", "both"], default="both")
    args = ap.parse_args()
    from playwright.sync_api import sync_playwright

    for url in (f"{LENDER}/healthz", f"{INSURER}/agent-manifest.json", f"{TITLE}/agent-manifest.json", f"{ROUTER}/models"):
        with urlopen(url, timeout=5) as r:
            assert r.status == 200, url
    args.out.mkdir(parents=True, exist_ok=True)
    chrome = os.environ.get("MORTGAGE_CHROME", "C:/Program Files/Google/Chrome/Application/chrome.exe")
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=chrome)
        report = {"browser": browser.version, "inference": {"router": ROUTER, "model": MODEL,
                  "kind": "deterministic scripted TEST router, not a model; every model span is marked mock"},
                  "origins": {"lender": LENDER, "insurer": INSURER, "title": TITLE}, "profiles": {}}
        for name, w, hgt in (("desktop", 1440, 900), ("mobile", 390, 844)):
            if args.profile in (name, "both"):
                report["profiles"][name] = run_profile(browser, args.out, name, w, hgt)
        browser.close()
    (args.out / "agents-browser.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(f"Agents browser flow passed: {', '.join(report['profiles'])}")


if __name__ == "__main__":
    main()
