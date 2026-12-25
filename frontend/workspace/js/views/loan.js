import { h, mount, money, pct, pill, titleCase, announce, mono, shortHash, tech } from "../dom.js";
import { Freshness, errorState, loading } from "../states.js";

// Plain tab names; the URL keys stay the same so links and bookmarks keep working.
const TABS = [
  ["overview", "Summary"], ["evidence", "Documents"], ["compliance", "Checks"], ["proposals", "Fixes & approvals"],
  ["tasks", "Requests"], ["audit", "History"], ["agents", "AI agents", "tech"],
];

// "What happens next", worked out in the browser from data the server already returns
// (the loan, its latest check results and the work queue). No extra backend endpoint is needed.
const STATUS_TEXT = {
  COLLECTING: "Collecting documents. Upload the closing disclosure, then run the checks.",
  EVALUATING: "Running the checks.",
  HELD: "On hold. Something must be fixed before this loan can move forward.",
  REVIEW_READY: "All checks pass. It can be sent for external review once an approver agrees.",
  READY_FOR_EXTERNAL_REVIEW: "Ready for external review. This is the furthest a loan goes here; funding happens elsewhere.",
};
const PROBLEM_TEXT = {
  TRID_ZERO: "A fee that was not allowed to change went up.",
  TRID_TEN: "Fees in the 10% group went up by more than 10% in total.",
  TRID_CURE: "The borrower is owed a refund (a \"cure\") for fees that went up too much.",
  FINANCE_CHARGE: "The finance charge on the disclosure is understated by more than the $100 allowed.",
  APR_REGULAR: "The APR on the disclosure is off by more than 1/8 of a percentage point.",
  HAZARD_INSURANCE: "Homeowner's insurance is not verified yet.",
  DISCLOSURE_HOLD: "The newest closing disclosure is still being checked.",
  REQUIRED_DISCLOSURE_UNRESOLVED: "The newest closing disclosure is still being checked.",
  NO_EVALUATION_FOR_CURRENT_VERSION: "The checks have not been run on the newest version of the loan yet.",
};
// Most useful step first. Uploading leads only while documents are still missing.
const STEPS = [
  ["DECIDE_PROPOSAL", "proposals", "Review and decide", "Approve or reject the pending fix"],
  ["PROPOSE_CORRECTION", "compliance", "Propose the fix", "Propose the fix Verdict calculated (someone else must approve it)"],
  ["REQUEST_EVIDENCE", "tasks", "Request a document", "Ask the title company or insurer for a missing document"],
  ["RUN_EVALUATION", "compliance", "Run the checks", "Run the checks on the newest version"],
  ["PROPOSE_READY_FOR_EXTERNAL_REVIEW", "proposals", "Ask to mark ready", "Ask to mark the loan ready for external review"],
  ["UPLOAD_ARTIFACT", "evidence", "Upload a document", "Upload a closing disclosure (PDF or JSON)"],
];

const CHECKED = { TRID_ZERO: "The fees that may not rise", TRID_TEN: "The fees in the 10% group", TRID_CURE: "The borrower's refund",
  FINANCE_CHARGE: "The finance charge", APR_REGULAR: "The APR" };

export function problemText(b, amounts, workflow, findings = []) {
  const key = b.rule_id || b.code;
  const finding = findings.find((f) => f.rule_id === key);
  if (finding?.status === "UNKNOWN" && CHECKED[key]) return `${CHECKED[key]} could not be checked: information is missing.`;
  if (key === "DISCLOSURE_HOLD" || key === "REQUIRED_DISCLOSURE_UNRESOLVED") {
    // The coarse code cannot tell a refused upload from one still in flight; the fine-grained states can.
    if (workflow?.disclosure_of_record_state === "QUARANTINED" && workflow.responsible_role !== "closer") return "The closing disclosure this loan is measured against is still being processed by the worker.";
    if (workflow?.disclosure_state === "REJECTED") return "The newest closing disclosure was refused, so nothing from it changed the loan.";
    if (workflow?.disclosure_state === "EVIDENCE_ONLY") return "The newest closing disclosure needs a person to review it before it can be used.";
  }
  if (key === "TRID_CURE" && amounts.trid_cure_shortfall_minor) {
    return `The borrower is owed a refund (a "cure") of ${money(amounts.trid_cure_shortfall_minor)} for fees that went up too much.`;
  }
  if (key === "FINANCE_CHARGE" && finding && !(finding.amount_minor > (finding.inputs?.threshold_minor ?? 0))) {
    return `The disclosure shows an amount financed of ${money(finding.inputs?.disclosed_amount_financed_minor)}; the loan's figures give ${money(finding.intermediates?.amount_financed_minor)}.`;
  }
  if (key === "FINANCE_CHARGE" && amounts.finance_charge_understatement_minor) {
    return `The finance charge on the disclosure is understated by ${money(amounts.finance_charge_understatement_minor)} (more than the $100 allowed).`;
  }
  return PROBLEM_TEXT[key] || b.message;
}

function nextStepsBanner(api, loan) {
  const box = h("section", { class: "next-banner", "aria-labelledby": "next-title", "aria-live": "polite" });
  const loanId = loan.loan_id;
  Promise.all([
    loan.latest_evaluation_id ? api.evaluation(loan.latest_evaluation_id).catch(() => null) : null,
    api.queue().catch(() => ({ items: [] })),
  ]).then(([ev, q]) => {
    const amounts = ev?.amounts || {};
    const problems = loan.blocking_reasons.map((b) => problemText(b, amounts, loan.workflow, ev?.findings));
    // The workflow names the next action and who owes it. available_operations is only a capability list: a ready
    // loan still permits another upload, so it must not decide what to recommend.
    const wf = loan.workflow || {};
    const allowed = new Set(loan.allowed_actions);
    const named = wf.next_action && STEPS.find(([action]) => action === wf.next_action);
    const order = loan.readiness === "COLLECTING" && !loan.latest_evaluation_id
      ? [STEPS[5], ...STEPS.slice(0, 5)] : STEPS;
    const step = loan.workflow
      ? (wf.actionable_by_me && wf.next_action ? named : null)
      : order.find(([action]) => allowed.has(action));
    const enterEstimate = wf.next_action === "ENTER_LOAN_ESTIMATE" && wf.actionable_by_me;
    const role = wf.responsible_role;
    const waiting = step ? null
      : role && role !== "none"
        ? `Waiting on the ${role.replace(/_/g, " ")}${wf.next_action_for_role ? `: ${wf.next_action_for_role.toLowerCase().replace(/_/g, " ")}` : ""}.`
        : role === "none" ? "Nothing further to do here. This is the furthest state a loan reaches in this system."
          : "Nothing for you to do on this loan right now.";
    mount(box,
      h("div", { class: "next-text" },
        h("p", { class: "kicker" }, h("span", { "aria-hidden": "true" }), "What happens next"),
        h("h2", { id: "next-title" }, enterEstimate ? "The loan is saved. Enter the Loan Estimate next." : STATUS_TEXT[loan.readiness] || titleCase(loan.readiness)),
        problems.length ? h("ul", { class: "next-problems" }, problems.map((p) => h("li", {}, p))) : null,
        h("p", { class: "hint" }, enterEstimate ? "Enter it manually from the original estimate." : step ? `Your next step: ${step[3]}.` : waiting || "Nothing for you to do on this loan right now.")),
      enterEstimate ? h("a", { class: "btn btn-primary btn-lg", href: "#/newloan/" + encodeURIComponent(loanId) }, "Enter Loan Estimate")
        : step ? h("a", { class: "btn btn-primary btn-lg", href: `#/loans/${loanId}/${step[1]}` }, `${step[2]} →`) : null);
  }).catch(() => box.remove());
  return box;
}
const TAB_MODULES = {
  overview: () => import("./case/overview.js"), evidence: () => import("./case/evidence.js"), compliance: () => import("./case/compliance.js"),
  proposals: () => import("./case/proposals.js"), tasks: () => import("./case/tasks.js"), audit: () => import("./case/audit.js"),
  agents: () => import("./case/agents.js"),
};

export async function render(ctx) {
  const { api, outlet, params, onCleanup, go } = ctx;
  const loanId = params[0];
  const tab = TABS.some(([k]) => k === params[1]) ? params[1] : "overview";
  if (!loanId) return go("#/portfolio");

  mount(outlet, loading("Loading case"));
  let loan;
  try { loan = await api.loan(loanId); } catch (err) { mount(outlet, errorState(err, () => render(ctx))); return; }

  const state = { loan, busy: false, pendingStale: null };
  const head = h("div", { class: "case-head" });
  const panel = h("div", { id: "tabpanel", role: "tabpanel", class: "tabpanel", tabindex: "-1", "aria-labelledby": `tab-${tab}` });
  const fresh = new Freshness({ maxAgeSec: 120, onRefresh: () => reload() });
  const staleBar = h("div", { class: "notice notice-warn stale-bar", role: "alert", hidden: true });
  onCleanup(() => fresh.destroy());

  const tablist = h("div", { class: "tabs", role: "tablist", "aria-label": "Case sections", onkeydown: onTabKey },
    TABS.map(([k, label, kind]) => h("a", { role: "tab", id: `tab-${k}`, href: `#/loans/${loanId}/${k}`, "aria-selected": String(k === tab),
      "aria-controls": "tabpanel", tabindex: k === tab ? "0" : "-1", class: `tab${kind === "tech" ? " tech" : ""}` }, label)));
  const banner = h("div", { class: "next-slot" });

  function onTabKey(e) {
    const tabs = [...tablist.querySelectorAll('[role="tab"]')];
    const i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    const next = e.key === "ArrowRight" ? (i + 1) % tabs.length : e.key === "ArrowLeft" ? (i - 1 + tabs.length) % tabs.length
      : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : null;
    if (next === null) return;
    e.preventDefault();
    tabs[next].focus();
    tabs[next].click();
  }

  const checking = tab === "compliance";
  mount(outlet, h("div", { class: checking ? "page loan-case-checks" : "page" }, h("nav", { class: "crumbs", "aria-label": "Breadcrumb" },
    h("a", { href: "#/portfolio" }, "Loans"), h("span", { "aria-hidden": "true" }, " / "), h("span", { "aria-current": "page" }, loan.external_ref)),
  head, checking ? null : banner, staleBar, tablist, panel, checking ? banner : null));
  function paintBanner() { mount(banner, nextStepsBanner(api, state.loan)); }
  paintBanner();

  function paintHead() {
    const l = state.loan;
    const terms = l.snapshot?.loan || {};
    mount(head,
      h("div", { class: "case-title" },
        h("div", {}, h("p", { class: "eyebrow" }, titleCase(l.product_type), " · closes ", l.closing_date),
          h("h1", {}, l.external_ref, tech(h("span", { class: "sub" }, l.loan_id)))),
        h("div", { class: "case-status" },
          pill(l.readiness),
          h("span", { class: "version", title: "Every approved change creates a new version; old versions are kept." }, `Version ${l.version}`),
          tech(h("a", { class: "btn btn-ghost btn-sm", href: `#/ledger/${encodeURIComponent(l.loan_id)}` }, "Calibrated Ledger")),
          fresh.el)),
      h("ul", { class: "facts" },
        h("li", {}, h("span", {}, "Principal"), h("strong", {}, money(terms.principal_minor))),
        h("li", {}, h("span", {}, "Note rate"), h("strong", {}, pct(terms.note_rate_pct))),
        h("li", {}, h("span", {}, "Term"), h("strong", {}, `${terms.term_months} months`)),
        h("li", {}, h("span", {}, "Payment"), h("strong", {}, money(terms.payment_minor))),
        h("li", { title: "Refund credited to the borrower for fees that went up too much" }, h("span", {}, "Refund credited"), h("strong", {}, money(l.snapshot?.cure_credit_minor))),
        tech(h("li", {}, h("span", {}, "Snapshot"), mono(shortHash(l.snapshot_hash, 12), l.snapshot_hash))),
        h("li", { class: "release" }, h("span", {}, "Release to funding"), h("strong", { class: "t-block" }, "Not available"))));
  }
  paintHead();

  async function reload({ quiet = false, silent = false, attempts = 3 } = {}) {
    // A refresh that races an API restart used to leave "Could not refresh this case." on screen with nothing
    // that would ever retry it, so the case stayed on a stale version until the user pressed Refresh. A
    // transport failure is retried briefly here; a refusal or a conflict is not (those are answers, not noise).
    for (let attempt = 0; ; attempt += 1) {
      try {
        state.loan = await api.loan(loanId);
        state.pendingStale = null;
        staleBar.hidden = true;
        fresh.touch();
        paintHead();
        paintBanner();
        await paintTab();
        if (!quiet) announce("Case refreshed.");
        return true;
      } catch (err) {
        if (err.kind === "network" && attempt + 1 < attempts) {
          await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
          continue;
        }
        if (!silent) fresh.markStale("Could not refresh this case.");
        if (err.permissionDenied) mount(panel, errorState(err));
        else if (err.kind === "conflict") mount(panel, errorState(err, () => reload()));
        return false;
      }
    }
  }

  const tabCtx = {
    ...ctx, loanId, get loan() { return state.loan; }, reload, panel,
    /** While a decision dialog is open we must not swap data underneath the user. */
    setBusy(b) { state.busy = b; if (!b && state.pendingStale) reload(); },
  };

  let tabCleanup = [];
  let painted = null; // a tab that returned {refresh} keeps its DOM when the case changes
  async function paintTab() {
    if (painted?.refresh) { await painted.refresh(state.loan); return; }
    for (const fn of tabCleanup.splice(0)) fn();
    mount(panel, loading());
    const mod = await TAB_MODULES[tab]();
    painted = (await mod.render({ ...tabCtx, onCleanup: (fn) => tabCleanup.push(fn) })) || null;
  }
  onCleanup(() => tabCleanup.forEach((fn) => fn()));
  await paintTab();

  // Live updates: per-loan event stream. New versions or decisions elsewhere refresh the case, or mark it stale while busy.
  const ctrl = new AbortController();
  onCleanup(() => ctrl.abort());
  (async () => {
    let cursor = state.loan.event_cursor ?? null;
    let backoff = 1000;
    while (!ctrl.signal.aborted) {
      try {
        cursor = await api.stream(loanId, { cursor, signal: ctrl.signal, onEvent: (ev) => {
          fresh.touch();
          if (state.busy) {
            state.pendingStale = ev;
            staleBar.hidden = false;
            mount(staleBar,
              h("span", {}, h("strong", {}, "This case changed while you were working. "),
                `${ev.type} at version ${ev.loan_version}. Your open action will be checked against the current version by the server; refresh before deciding.`),
              h("button", { type: "button", class: "btn btn-sm", onclick: () => reload() }, "Refresh now"));
          } else {
            scheduleReload(ev);
          }
        } });
        fresh.markLive();   // the stream ended its window without an error: the connection is healthy again
        backoff = 1000;
      } catch (err) {
        if (ctrl.signal.aborted) return;
        fresh.markStale(err.kind === "network" ? "Live updates disconnected. Retrying…" : "Live updates unavailable.");
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 15000);
        // A reconnect is also a resync. Events committed while the link was down must not be silently lost:
        // the next stream window resumes from the same cursor, so a refresh here reconciles the screen without
        // depending on that replay, and a refresh that raced a restart gets its retry.
        if (!state.busy) await reload({ quiet: true, silent: true });
      }
    }
  })();

  let pending = null;
  function scheduleReload(ev) {
    clearTimeout(pending);
    pending = setTimeout(() => { reload({ quiet: true }); announce(`Case updated: ${ev.type.replace(/\./g, " ")}.`); }, 350);
  }
  onCleanup(() => clearTimeout(pending));
}
