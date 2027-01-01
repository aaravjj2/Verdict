// Boots the agent runtime on the public closing desk and fills the static case overview.
// The runtime runs in this browser on the visitor's own model key; it is copied unchanged from
// the pinned Cognizant agentify-website skill (see runtime/README.md and LICENSE.txt).

import { readinessLabel } from "../lib/format.js";
import { watchAnswers } from "../workspace/js/agent/answers.js";
import { guardKeyCookie } from "../workspace/js/agent/key-cookie.js";
import { isProviderUrl, SpecGuard } from "../workspace/js/agent/spec-guard.js";
import { initAskPartner } from "./ask-partner.js";
import { offerExamples } from "./examples.js";
import { watchFigures } from "./figures.js";
import { offerFreeChat } from "./free-chat.js";
import { initGuidedCheck } from "./guided.js";
import { limitPartners } from "./partners.js";
import { forgetBill, privateBill } from "./private-bill.js";

const siteBase = new URL("./", import.meta.url).href;

/** What each published lookup answers, for people. The tool name stays beside it for engineers. */
const LOOKUPS = Object.freeze({
  get_case_status: "Where a case stands",
  list_evidence_findings: "Which checks failed",
  list_outstanding_evidence_requirements: "What is still missing",
  explain_tolerance_findings: "How much is wrong, and who owes it",
  get_audit_summary: "Whether the history is intact",
  get_review_authorization_status: "Whether a person has to decide",
  check_closing_bill: "Whether your own fees went up too much",
  check_closing_date: "Whether your Closing Disclosure came in time",
  explain_closing_rule: "The rule for fees, the rate, an appraisal copy, a complaint, cancelling or what you can do after closing",
});

export class AssistantMount {
  static engine = null;

  /**
   * True when the chat needs the visitor's own key before it can answer. Same test as the
   * runtime's "API key required" badge.
   */
  static needsKey(engine) {
    return !engine.mockLLM && !engine.publisherFundedLLM && (!engine.byokKey || engine.byokKey === "demo");
  }

  /**
   * A link to #assistant or #guided is followed before the page has grown, and what loads above pushes it away.
   * Hold the target in place while the page grows, until the visitor does anything.
   */
  static holdAssistant() {
    const hash = location.hash;
    if (hash !== "#assistant" && hash !== "#guided") return;
    const target = document.querySelector(hash);
    const watch = new ResizeObserver(() => target.scrollIntoView({ behavior: "instant" }));
    // shortcut: dragging the scrollbar raises none of these, so the hold also ends after 10 seconds.
    const events = ["wheel", "touchstart", "pointerdown", "keydown", "input"];
    const release = () => {
      watch.disconnect();
      for (const type of events) removeEventListener(type, release, true);
    };
    for (const type of events) addEventListener(type, release, { capture: true, passive: true });
    setTimeout(release, 10000);
    watch.observe(document.querySelector("main"));
  }

  /** A bill from the check page goes into the chat's private context, which no model request carries. */
  static offerPrivateBill(engine) {
    const bill = privateBill();
    if (!bill) return;
    const hold = () => { engine.slyData.private_bill = bill; };
    const reset = engine.resetHistory.bind(engine);
    engine.resetHistory = () => { reset(); hold(); }; // a new chat keeps the bill
    hold();
    const note = document.createElement("div");
    note.className = "private-bill";
    const text = document.createElement("p");
    text.textContent = "Your bill came with you. Your fee names and figures go to Verdict's server to be checked and are "
      + "not saved there. The AI model is told only which limits were broken, by how much, and what is owed. The bill stays "
      + "in this tab until you forget it or close the tab.";
    const ask = document.createElement("button");
    ask.type = "button";
    ask.textContent = "Ask about my bill";
    ask.addEventListener("click", () => {
      const input = document.querySelector("#ns-input");
      input.value = "What did the check of my own bill find? My figures are already held on this page.";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      if (AssistantMount.needsKey(engine)) {
        document.querySelector("#assistant-status").textContent = "Choose the free chat first, then send your question.";
        input.focus();
      } else document.querySelector("#ns-send").click();
    });
    const forget = document.createElement("button");
    forget.type = "button";
    forget.className = "quiet";
    forget.textContent = "Forget my bill";
    forget.addEventListener("click", () => { forgetBill(); location.reload(); });
    note.append(text, ask, forget);
    document.querySelector("#agent-app").before(note);
  }

  static async start() {
    const status = document.querySelector("#assistant-status");
    AssistantMount.holdAssistant();
    document.querySelector("#guided-link a")?.addEventListener("click", () => setTimeout(AssistantMount.holdAssistant));
    void AssistantMount.loadOverview();
    void initGuidedCheck();
    void initAskPartner();
    try {
      guardKeyCookie();
      // Load the runtime here, so a missing or broken runtime is reported too.
      const { boot, Engine } = await import("./runtime/index.js");
      SpecGuard.guardFetch(window, location.origin,
        (url) => isProviderUrl(url, AssistantMount.engine?.userRouter?.baseUrl));
      SpecGuard.guardCompile(Engine);
      const booted = await boot("#agent-app", {
        originUrl: siteBase,
        sandboxWorkerUrl: new URL("runtime/sandbox-worker.js", siteBase).href,
      });
      AssistantMount.engine = booted.engine;
      limitPartners(booted.engine, location.origin, document.querySelector("#agent-app"));
      watchAnswers(booted.engine);
      watchFigures(booted.engine, location.origin, document.querySelector("#ns-msgs"));
      document.querySelector("#ns-input").setAttribute("aria-label", "Ask the closing desk");
      // The free chat first: the examples point to it.
      offerFreeChat(() => AssistantMount.needsKey(booted.engine));
      offerExamples(booted.engine, () => AssistantMount.needsKey(booted.engine));
      AssistantMount.offerPrivateBill(booted.engine);
      status.textContent = AssistantMount.needsKey(booted.engine)
        ? "Choose the free chat or use AI model settings."
        : "Assistant connected. It reads synthetic cases from this server and cannot change anything.";
      return booted.engine;
    } catch (error) {
      // The page must keep working without the assistant.
      status.textContent = "The assistant could not load. You can still read the synthetic case overview above.";
      console.error("Assistant startup failed", error);
      return null;
    }
  }

  /** Fills the case list and capability list from the public read-only endpoints. */
  static async loadOverview() {
    if (AssistantMount.overviewRun) return AssistantMount.overviewRun;
    AssistantMount.overviewRun = AssistantMount.runOverview().finally(() => { AssistantMount.overviewRun = null; });
    return AssistantMount.overviewRun;
  }

  static async runOverview() {
    const casesList = document.querySelector("#public-cases");
    const capsList = document.querySelector("#public-capabilities");
    // Plain loading text replaces the static page copy immediately, before any request.
    AssistantMount.setOverviewNote(casesList, capsList, "Loading cases…", "Loading tools…");
    const waits = [2000, 4000, 8000, 15000];
    for (let attempt = 0; ; attempt += 1) {
      try {
        const [casesRes, capsRes] = await Promise.all([
          fetch(new URL("../v1/public/cases", siteBase), { cache: "no-store", credentials: "omit" }),
          fetch(new URL("../v1/public/capabilities", siteBase), { cache: "no-store", credentials: "omit" }),
        ]);
        if (!casesRes.ok || !capsRes.ok) throw new Error("Overview request failed");
        const [cases, caps] = await Promise.all([casesRes.json(), capsRes.json()]);
        AssistantMount.fillCases(casesList, cases.items || []);
        AssistantMount.fillCapabilities(capsList, caps.items || []);
        return;
      } catch (error) {
        if (attempt >= waits.length) {
          AssistantMount.fillOverviewError(casesList, capsList);
          console.error("Public case overview failed", error);
          return;
        }
        AssistantMount.setOverviewNote(casesList, capsList, "Still loading cases…", "Still loading tools…");
        await new Promise((resolve) => setTimeout(resolve, waits[attempt]));
      }
    }
  }

  static setOverviewNote(casesList, capsList, casesText, capsText) {
    if (casesList) AssistantMount.replaceChildren(casesList, [AssistantMount.note(casesText)]);
    if (capsList) AssistantMount.replaceChildren(capsList, [AssistantMount.note(capsText)]);
  }

  static fillOverviewError(casesList, capsList) {
    if (casesList) AssistantMount.replaceChildren(casesList, [AssistantMount.errorItem("The case list could not be loaded.")]);
    if (capsList) AssistantMount.replaceChildren(capsList, [AssistantMount.errorItem("The tool list could not be loaded.")]);
  }

  static errorItem(text) {
    const li = AssistantMount.note(text);
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute?.("type", "button");
    button.textContent = "Try again";
    button.addEventListener?.("click", () => { void AssistantMount.loadOverview(); });
    li.append(button);
    return li;
  }

  static fillCases(list, items) {
    if (!list) return;
    if (!items.length) {
      AssistantMount.replaceChildren(list, [AssistantMount.note("No sample cases are available right now.")]);
      return;
    }
    AssistantMount.replaceChildren(list, items.map((item) => {
      const li = document.createElement("li");
      const code = document.createElement("code");
      code.textContent = item.case_ref;
      const meta = document.createElement("span");
      meta.textContent = `${readinessLabel(item.readiness)} · v${item.version}`;
      li.append(code, meta);
      return li;
    }));
  }

  static fillCapabilities(list, items) {
    if (!list) return;
    if (!items.length) {
      AssistantMount.replaceChildren(list, [AssistantMount.note("No tools are available right now.")]);
      return;
    }
    AssistantMount.replaceChildren(list, items.map((item) => {
      const li = document.createElement("li");
      const code = document.createElement("code");
      code.textContent = item.name;
      if (LOOKUPS[item.name]) li.append(LOOKUPS[item.name]);
      li.append(code);
      return li;
    }));
  }

  static note(text) {
    const li = document.createElement("li");
    li.className = "note-item";
    li.textContent = text;
    return li;
  }

  static replaceChildren(node, children) {
    if (node) node.replaceChildren(...children);
  }
}

window.AssistantMount = AssistantMount;
await AssistantMount.start();
