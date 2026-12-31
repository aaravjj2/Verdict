/* The flagship investigation workspace.
 *
 * Everything financial is read from the current evaluation: the server supplies
 * the per-fee baseline, disclosed amount, excess and cure. The browser joins
 * those lines to the loan's fee labels and renders them; it does not recompute
 * a cure, an APR or a tolerance.
 *
 * The case is live. The read carries `event_cursor`; the stream resumes from it,
 * and every event re-reads the case rather than patching the view from a
 * payload. A refresh that fails is retried and the live chip says so.
 *
 * Instrument composition: findings index | disclosure examination | evidence
 * inspector, three simultaneous panes.
 */
import {
  api, esc, loanBundle, plainMoney, titleCase, findingHeadline,
  bookmark, paint, loading, errorNotice,
  wireRetry, sheet, toast, notice, plural,
  busy, toBase64, focusHeading, setRoute, working,
} from "../core.js";
import { nextActionView, noCheckReason } from "../guidance.js";
import { actorName, changeLabel, changesTable, changeValue, fieldLabel, receiptReason, taskName } from "../presentation.js";
import { calcBlock, evidenceBlock, examine, ruleTitle, selectedFinding, setExamView } from "./investigation-exam.js";
import { frame, TABS } from "./investigation-frame.js";
import { evidenceAgent, fillEvidenceAgent } from "./evidence-agent.js";
import { openEvidenceInspector } from "../evidence-inspector.js";
import { correction, documents, fillAssist, fillCorrectionPreview, fillEvaluations, history, requests, setCaseReload, shownState, wireRecord } from "./investigation-record.js";
import { createLiveStream, pollUntil } from "../live.js";
import { wireRevisionComparison } from "./revision-comparison.js";
import { wireScenario, matchesCorrection, consequences } from "./scenario.js";
import { wireDisclosureStudio } from "./disclosure-studio.js";

/* A record action that changes the case asks this screen to re-read it, so the
 * record module never keeps a second copy of the case. */
setCaseReload((tab) => reload(tab));

const state = { loanId: null, tab: "examine", selected: null, data: null, fee: null };
const revisionSelection = {};
const documentSelection = {};
let stream = null;
let live = { state: "connecting", cursor: null };
let refreshContext = { inFlight: false, queued: false };
let refreshTimer = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const firstFail = (findings) => findings.find((finding) => finding.blocking)?.finding_id || findings.find((finding) => finding.status === "FAIL")?.finding_id || findings[0]?.finding_id || null;

/* Every action control derives from the same server workflow projection as the
 * next-step banner. An evaluation's allowed_actions describe what was possible
 * when it ran, not what is still available on the case. */
function caseActions(data) {
  const workflow = data.loan.workflow || {};
  const next = nextActionView(workflow);
  const actionable = next.actionable;
  const raw = actionable ? next.raw : "";
  /* The banner names one recommended step. The tabs offer every operation the
   * server says this principal may perform on this case: a closer can prepare
   * the correction while a counterparty request is still outstanding, and the
   * write is authorized again by the server. */
  const available = new Set([...(workflow.available_operations || []), ...(workflow.allowed_actions || [])]);
  const may = (operation) => available.has(operation) || raw === operation;
  return {
    next,
    raw,
    actionable,
    pending: data.proposals.some((proposal) => String(proposal.status || "").startsWith("PENDING")),
    prepare: may("PROPOSE_CORRECTION"),
    request: may("REQUEST_EVIDENCE"),
    ask: may("CREATE_TASK") && data.loan.readiness !== "READY_FOR_EXTERNAL_REVIEW",
    reconcile: may("RUN_EVALUATION"),
    ready: may("PROPOSE_READY_FOR_EXTERNAL_REVIEW"),
    decide: may("DECIDE_PROPOSAL"),
  };
}

export async function viewInvestigation(loanId, tab = "examine", selectedFindingId) {
  stopLive();
  const context = refreshContext;
  paint(loading("Reading the case and its evidence"));
  try {
    const data = await loanBundle(loanId);
    if (context !== refreshContext) return;
    state.loanId = loanId;
    state.data = data;
    state.tab = data.loan.readiness === "COMPARISON_ONLY" ? "documents" : TABS.some(([id]) => id === tab) ? tab : "examine";
    state.selected = data.findings.some((finding) => finding.finding_id === selectedFindingId)
      ? selectedFindingId : firstFail(data.findings);
    paint(frame(data, state.tab));
    renderBody();
    if (state.tab === "correction" && selectedFindingId) {
      const panel = document.querySelector(".sim");
      if (panel && (selectedFindingId === "scenario" || selectedFindingId === state.selected)) {
        panel.open = true;
        panel.querySelector("summary").focus();
        panel.scrollIntoView({block:"center"});
      }
    }
    startLive();
  } catch (error) {
    if (context !== refreshContext) return;
    console.error(error);
    paint(`<div class="page">${errorNotice(error, { retry: "Try again" })}</div>`);
    wireRetry(() => viewInvestigation(loanId, tab));
  }
}

/** Called before any other route is painted, so no screen listens off-screen. */
export function leaveInvestigation() {
  stopLive();
}

/* ── live case ─────────────────────────────────────────────────────────── */

function stopLive() {
  refreshContext = { inFlight: false, queued: false };
  clearTimeout(refreshTimer);
  refreshTimer = null;
  if (stream) stream.stop();
  stream = null;
  live = { state: "stopped", cursor: null };
}

/* What the reader can see, not the whole payload: a receipt append alone does
 * not need a repaint, but a version, readiness, finding, task, proposal or
 * intake change does. */
function signature(data) {
  return JSON.stringify({
    version: data.loan.version,
    readiness: data.loan.readiness,
    workflow: data.loan.workflow,
    evaluation: data.evaluation?.evaluation_id,
    findings: (data.findings || []).map((f) => [f.finding_id, f.status, f.amount_minor, f.blocking]),
    proposals: (data.proposals || []).map((p) => [p.proposal_id, p.status]),
    tasks: (data.tasks || []).map((t) => [t.task_id, t.state, t.access_revoked, (t.submissions || []).length]),
    artifacts: (data.artifacts || []).map((a) => [a.artifact_id, a.state, a.applied_to_version]),
    audit: (data.audit || []).length,
  });
}

function startLive() {
  const cursor = state.data?.loan?.event_cursor;
  live = { state: "connecting", cursor: cursor ?? null };
  paintLive();
  stream = createLiveStream(state.loanId, {
    cursor,
    onStatus: (next) => { live = next; paintLive(); },
    onEvent: () => queueRefresh(),
    onResume: () => queueRefresh(0),
  });
}

function queueRefresh(delay = 380) {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => refreshCase(), delay);
}

/* A live refresh must never fight the reader: the tab, the selected finding and
 * an expanded journey disclosure survive the repaint. */
async function refreshCase(attempts = 4) {
  if (!state.data || !stream) return;
  const context = refreshContext;
  if (context.inFlight) { context.queued = true; return; }
  context.inFlight = true;
  const loanId = state.loanId;
  const shown = state.data;
  const before = signature(shown);
  let delay = 500;
  try {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const fresh = await loanBundle(loanId);
        if (context !== refreshContext) return;
        state.data = fresh;
        stream?.setCursor(fresh.loan.event_cursor);
        if (signature(fresh) !== before) repaint(fresh, shown);
        live = { state: stream?.state === "live" ? "live" : live.state, cursor: stream?.cursor ?? live.cursor };
        paintLive();
        return;
      } catch (error) {
        if (context !== refreshContext) return;
        if (attempt === attempts) {
          live = { state: "reconnecting", cursor: live.cursor, note: "Case refresh failed; retrying" };
          paintLive();
          queueRefresh(30000);
          return;
        }
        await sleep(delay);
        if (context !== refreshContext) return;
        delay *= 2;
      }
    }
  } finally {
    context.inFlight = false;
    if (context === refreshContext && context.queued) {
      context.queued = false;
      queueRefresh(200);
    }
  }
}

/* What the reader had typed, chosen, opened or focused, put back after a redraw. Some panels fill in a moment
 * later, so whatever is not there yet is looked for again for a few seconds. A ticked box (a consent) is not
 * carried over to a changed case, and neither is the cursor to a button that now acts on something else. */
function keepWork(data, shown) {
  const body = document.getElementById("inv-body");
  const upload = body.querySelector("[data-upload-form]");
  const sameCase = data.loan.version === shown.loan.version;
  const sim = sameCase && data.evaluation?.evaluation_id === shown.evaluation?.evaluation_id ? body.querySelector(".sim") : null;
  const left = [];
  const keep = (node, put) => left.push([bookmark(node), put]);
  for (const node of body.querySelectorAll("details")) if (node.open) keep(node, (now) => { now.open = true; });
  for (const node of body.querySelectorAll("input:not([type=file]), textarea, select")) {
    if (!sameCase && node.matches("[type=checkbox], [type=radio]")) continue;
    const changed = node.matches("select") ? [...node.options].some((option) => option.selected !== option.defaultSelected)
      : node.value !== node.defaultValue || node.checked !== node.defaultChecked;
    if (changed) keep(node, (now) => { now.checked = node.checked; if (!now.matches("select") || [...now.options].some((option) => option.value === node.value)) now.value = node.value; });
  }
  const active = document.activeElement;
  if (active && active !== document.body && document.getElementById("view")?.contains(active)) {
    const caret = active.matches("input, textarea") ? [active.selectionStart, active.selectionEnd] : null;
    keep(active, (now) => {
      if (document.activeElement !== document.body) return;
      if (now.matches("button") && JSON.stringify(now.dataset) !== JSON.stringify(active.dataset)) return;
      // A focused heading was made focusable by script; its redrawn copy is not yet.
      if (active.getAttribute("tabindex") === "-1") now.tabIndex = -1;
      now.focus({ preventScroll: true });
      if (caret?.[0] != null) now.setSelectionRange(...caret);
    });
  }
  return () => {
    const next = document.getElementById("inv-body");
    if (upload) next.querySelector("[data-upload-form]")?.replaceWith(upload);
    if (sim) next.querySelector(".sim")?.replaceWith(sim);
    const restore = () => {
      for (const item of [...left]) {
        const now = item[0]();
        if (now) { left.splice(left.indexOf(item), 1); item[1](now); }
      }
    };
    restore();
    if (!left.length) return;
    const watch = new MutationObserver(restore);
    watch.observe(next, { childList: true, subtree: true });
    setTimeout(() => watch.disconnect(), 3000);
  };
}

function repaint(data, shown) {
  const putBack = keepWork(data, shown);
  const flow = document.querySelector(".ops-flow");
  const open = flow?.open;
  const bodyScroll = document.querySelector(".exam")?.scrollTop;
  if (state.selected && !data.findings.some((finding) => finding.finding_id === state.selected)) {
    state.selected = firstFail(data.findings);
  }
  paint(frame(data, state.tab));
  renderBody();
  const fresh = document.querySelector(".ops-flow");
  if (fresh && open) fresh.open = true;
  putBack();
  if (bodyScroll && document.querySelector(".exam")) document.querySelector(".exam").scrollTop = bodyScroll;
}

const LIVE_COPY = {
  live: ["Live", "Server events"],
  connecting: ["Connecting", "Server events"],
  reconnecting: ["Reconnecting", "Server events"],
  offline: ["Retrying", "Server events"],
  stopped: ["Paused", "Server events"],
};

function paintLive() {
  const node = document.querySelector("[data-live]");
  if (!node) return;
  const [label, note] = LIVE_COPY[live.state] || LIVE_COPY.connecting;
  node.dataset.liveState = live.state;
  const strong = node.querySelector("b");
  const small = node.querySelector("small");
  if (strong) strong.textContent = label;
  if (small) small.textContent = live.note || (live.cursor != null ? `event ${live.cursor}` : note);
  node.setAttribute("title", live.note || (live.state === "live"
    ? "This case updates from the server's event stream."
    : `${note}. The page re-reads the case when the stream resumes.`));
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.loanId && location.hash.startsWith("#/loans/")) queueRefresh(0);
  });
}

/* ── body ───────────────────────────────────────────────────────────────── */

function renderBody() {
  const host = document.getElementById("inv-body");
  if (!host) return;
  const { findings } = state.data;
  if (state.tab === "examine" && findings.length && !findings.some((f) => f.finding_id === state.selected)) {
    state.selected = firstFail(findings);
  }
  const actions = caseActions(state.data);
  const held = host.contains(document.activeElement) ? document.activeElement : null;
  const again = held && sameControl(held);
  host.innerHTML = {
    examine: (data) => examine(data, state.selected, actions),
    agent: evidenceAgent,
    documents: documents,
    requests: (data) => requests(data, actions),
    correction: (data) => correction(data, actions),
    history: history,
  }[state.tab]?.(state.data) || examine(state.data, state.selected, actions);
  wireBody();
  wireScenario({...state.data, selected: state.selected}, actions.prepare && !actions.pending, prepareCorrection);
  focusFee();
  afterRender();
  if (held) {
    const now = again?.();
    if (now) {
      now.focus({ preventScroll: true });
      now.scrollIntoView?.({ block: "nearest" }); // a redrawn pane starts at its top again
    } else focusHeading(".exam h2");
  }
  requestAnimationFrame(markScrollable);
}

/* Finds the same control after a redraw by its data attributes (several may share them, so also by position). */
export function sameControl(node) {
  const marks = [...node.attributes].filter((item) => item.name.startsWith("data-"));
  if (!marks.length) return null;
  const selector = node.localName + marks.map((item) => `[${item.name}="${CSS.escape(item.value)}"]`).join("");
  const at = [...document.querySelectorAll(selector)].indexOf(node);
  return () => document.querySelectorAll(selector)[at] || null;
}

/* One region outside the redrawn screen, so a change to it is read. */
function announce(text) {
  let node = document.getElementById("ws-announce");
  if (!node) {
    node = document.createElement("p");
    node.id = "ws-announce";
    node.className = "sr-only";
    node.setAttribute("role", "status");
    document.body.appendChild(node);
  }
  node.textContent = "";
  setTimeout(() => { node.textContent = text; }, 100);
}

/* Linked selection: a fee chosen in any comparison is marked in every table and evidence entry
 * that names the same fee key. Selection only; nothing is derived from it. */
function focusFee() {
  document.querySelectorAll("#inv-body .is-focus").forEach((node) => node.classList.remove("is-focus"));
  if (!state.fee) return;
  document.querySelectorAll(`#inv-body [data-fee-key="${CSS.escape(state.fee)}"]`).forEach((node) => node.classList.add("is-focus"));
}

/* Tab reads that are not part of the case bundle are fetched after paint, into their own hosts. */
function afterRender() {
  if (state.tab === "agent") fillEvidenceAgent(state.data);
  if (state.tab === "requests") {
    // A closed loop from an Evidence Review observation: prefill the existing request sheet
    // for the cited finding. The human still confirms; the model never creates a task.
    const suggested = sessionStorage.getItem("verdict-request-finding");
    if (suggested) {
      sessionStorage.removeItem("verdict-request-finding");
      if (state.data.findings.some((finding) => finding.finding_id === suggested)) {
        state.selected = suggested;
        requestAnimationFrame(() => requestEvidence());
      } else {
        sessionStorage.removeItem("verdict-request-context");
      }
    }
  }
  if (state.tab === "correction") { fillCorrectionPreview(state.data); fillAssist(state.data); }
  if (state.tab === "history") fillEvaluations(state.data);
  if (state.tab === "documents") {
    const id = sessionStorage.getItem("verdict-focus-artifact");
    if (id) {
      sessionStorage.removeItem("verdict-focus-artifact");
      const row = document.getElementById(`art-${id}`);
      if (row) { row.classList.add("is-focus"); row.tabIndex = -1; row.focus({ preventScroll: true }); row.scrollIntoView({ block: "center" }); }
    }
  }
}

function markScrollable() {
  document.querySelectorAll("#inv-body > .exam, #inv-body > .finding-index, #inv-body > .inspect").forEach((pane) => {
    pane.classList.toggle("is-scrollable", pane.scrollHeight > pane.clientHeight + 1);
  });
}

/* ── interaction ────────────────────────────────────────────────────────── */

function wireBody() {
  const compareRevision = wireRevisionComparison(state.data, revisionSelection);
  wireDisclosureStudio(state.data, documentSelection);
  document.querySelectorAll("[data-txn-revision]").forEach((button) => {
    button.addEventListener("click", () => compareRevision?.(Number(button.dataset.txnRevision)));
  });
  const inspectSource = (event) => {
    const finding = selectedFinding(state.data, state.selected);
    openEvidenceInspector({
      artifactId: event.currentTarget.dataset.inspectSource, loanId: state.loanId,
      findingId: finding?.finding_id, ref: event.currentTarget.dataset.inspectRef, refs: finding?.evidence_refs,
    });
  };
  document.querySelectorAll("#inv-body [data-inspect-source]").forEach((button) => button.addEventListener("click", inspectSource));
  document.querySelectorAll("[data-exam-view]").forEach((button) => {
    button.addEventListener("click", () => { setExamView(button.dataset.examView); renderBody(); });
  });
  document.querySelectorAll("#inv-body tr[data-fee-key]").forEach((row) => {
    if (!row.dataset.finding) {
      row.addEventListener("click", () => { state.fee = state.fee === row.dataset.feeKey ? null : row.dataset.feeKey; focusFee(); });
    }
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); row.click(); }
    });
  });
  document.querySelectorAll("[data-doc-artifact]").forEach((link) => {
    link.addEventListener("click", () => sessionStorage.setItem("verdict-focus-artifact", link.dataset.docArtifact));
  });
  document.querySelectorAll("[data-inspect-artifact]").forEach((button) => {
    button.addEventListener("click", () => openEvidenceInspector({
      artifactId: button.dataset.inspectArtifact, loanId: state.loanId,
    }));
  });
  document.querySelector("[data-timeline-filter]")?.addEventListener("change", (event) => {
    const kind = event.currentTarget.value;
    document.querySelectorAll("[data-txn-kind]").forEach((item) => {
      item.hidden = kind !== "all" && item.dataset.txnKind !== kind;
    });
  });
  document.querySelectorAll("[data-txn-doc]").forEach((button) => {
    button.addEventListener("click", () => openEvidenceInspector({ artifactId: button.dataset.txnDoc, loanId: state.loanId }));
  });
  document.querySelectorAll("[data-txn-scroll]").forEach((button) => {
    button.addEventListener("click", () => document.querySelector("[data-evals]")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  });
  document.querySelectorAll("[data-finding]").forEach((button) => {
    button.addEventListener("click", (event) => {
      const changed = state.selected !== button.dataset.finding;
      state.selected = button.dataset.finding;
      if (button.dataset.feeKey) state.fee = button.dataset.feeKey;
      renderBody();
      // A finding button is read again with its own name; a fee row does not name the finding.
      if (changed && button.localName === "tr") announce(`Showing ${ruleTitle(selectedFinding(state.data, state.selected).rule_id)}`);
      // From the keyboard (no click count) the page stays put, so the focused control stays in sight.
      if (event.detail && window.matchMedia("(max-width: 900px)").matches) {
        requestAnimationFrame(() => document.querySelector(".exam")?.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" }));
      }
    });
  });
  document.querySelector("[data-evidence]")?.addEventListener("click", () => {
    const finding = selectedFinding(state.data, state.selected);
    sheet({
      title: ruleTitle(finding.rule_id),
      body: `<div class="evidence-sheet">${evidenceBlock(state.data, finding)}${calcBlock(finding, state.data.evaluation)}</div>`,
      cancel: "Close",
      closeOnly: true,
    });
    document.querySelectorAll(".evidence-sheet [data-inspect-source]").forEach((button) => button.addEventListener("click", inspectSource));
    document.querySelectorAll(".evidence-sheet [data-doc-artifact]").forEach((link) => {
      link.addEventListener("click", () => sessionStorage.setItem("verdict-focus-artifact", link.dataset.docArtifact));
    });
  });

  document.querySelectorAll("[data-action]").forEach((button) => {
    button.addEventListener("click", () => act(button.dataset.action, button));
  });

  document.querySelectorAll("[data-open-origin-claim]").forEach((button) => {
    button.addEventListener("click", () => {
      sessionStorage.setItem("verdict-claim-focus",
        `${button.dataset.originGroup}:${button.dataset.originIndex}|${button.dataset.originRun}`);
      sessionStorage.setItem("verdict-open-run", button.dataset.originRun);
      location.hash = `#/loans/${encodeURIComponent(state.loanId)}/agent`;
    });
  });

  document.querySelectorAll("[data-proposal]").forEach((button) => {
    button.addEventListener("click", async () => {
      const host = button.closest(".prop")?.querySelector(".prop__detail");
      if (!host) return;
      if (!host.hidden) { host.hidden = true; button.textContent = "Inspect intent →"; return; }
      const load = () => busy(button, async () => {
        try {
          const proposal = await api.proposal(button.dataset.proposal);
          host.innerHTML = `<pre class="tech__pre">${esc(JSON.stringify({ intent: proposal.intent, intent_hash: proposal.intent_hash, decision: proposal.decision }, null, 2))}</pre>`;
          host.hidden = false;
          return true;
        } catch (error) {
          host.innerHTML = errorNotice(error, { retry: "Try again" });
          host.hidden = false;
          wireRetry(async () => { if (await load()) button.textContent = "Hide intent"; });
        }
      });
      if (await load()) button.textContent = "Hide intent"; // busy() has just put the old label back
    });
  });

  wireUpload();
  wireRecord();
}

async function reload(tab = state.tab) {
  const data = await loanBundle(state.loanId);
  state.data = data;
  state.tab = tab;
  setRoute("loan", tab);
  paint(frame(data, state.tab));
  renderBody();
  stream?.setCursor(data.loan.event_cursor);
  paintLive();
}

async function act(action, button) {
  if ((action === "prepare" || action === "request") && document.querySelector(".sheet-backdrop")) return;
  if (action === "reconcile") return reconcile(button);
  if (action === "prepare") return prepareCorrection(button);
  if (action === "ready") return proposeReady(button);
  if (action === "request") return requestEvidence(button.dataset.reissue, button.closest(".ops-head") !== null);
  if (action === "package") return downloadReview(button);
  if (action === "verify") return verify(button);
}

async function reconcile(button) {
  const status = document.getElementById("action-status") || document.getElementById("corr-status") || document.getElementById("requests-status");
  await busy(button, async () => {
    if (status) status.innerHTML = loading("Running reconciliation on this version");
    try {
      const result = await api.evaluate(state.loanId, { expected_version: state.data.loan.version, rule_pack_id: null });
      if (status) status.innerHTML = notice("Reconciliation complete", `<p>The server returned ${esc(result.status || "an evaluation")} for version ${esc(state.data.loan.version)}. Findings below are the server's result.</p>`, "ok");
      toast("Reconciliation complete", "ok");
      await reload("examine");
    } catch (error) {
      if (status) status.innerHTML = errorNotice(error, { retry: "Reconcile again" });
      wireRetry(() => reconcile(button));
    }
  });
}

async function prepareCorrection(button, scenario) {
  const { loanId, data, selected, tab } = state;
  const origin = (scenario || button.closest(".inspect__actions")) ? selectedFinding(data, selected) : null;
  let preview;
  try {
    preview = await api.correctionPreview(loanId);
  } catch (error) {
    const status = document.getElementById("action-status") || document.getElementById("corr-status");
    if (status) {
      status.innerHTML = errorNotice(error, { retry: "Try again" });
      wireRetry(async () => {
        status.innerHTML = loading("Reading the correction preview");
        await prepareCorrection(button, scenario);
        if (status.innerHTML.includes("Reading the correction preview")) status.innerHTML = "";
      });
    }
    return;
  }
  if (document.querySelector(".sheet-backdrop")) return;
  if (state.loanId !== loanId || state.tab !== tab) return;
  if (state.data.loan.version !== data.loan.version || (preview.expected_version ?? data.loan.version) !== data.loan.version) {
    toast("The case revision changed. Reopen the correction from the current case.", "warn");
    return;
  }
  if (scenario && (!button.isConnected || !matchesCorrection(preview, scenario))) {
    toast("The correction changed. Preview the current terms again.", "warn");
    return;
  }
  const changes = preview.policy_preview?.changes || [];
  const ops = preview.suggested_ops || preview.ops || [];
  const changed = changes.filter((change) => String(change.before) !== String(change.after));
  if ((!ops.length && !changes.length) || (changes.length && !changed.length)) {
    const status = document.getElementById("action-status") || document.getElementById("corr-status");
    const target = status || document.querySelector(".corr__main");
    if (target) target.innerHTML = `<div class="notice notice--warn"><h3>No fee correction is available</h3>
      <p>The server's preview changes nothing on version ${esc(preview.expected_version ?? state.data.loan.version)}.${state.data.evaluation?.amounts?.trid_cure_shortfall_minor === 0 && state.data.evaluation?.amounts?.trid_cure_minor > 0 ? " The recorded cure credit already covers the required cure." : ""}</p>
      <p><a class="btn" href="#/loans/${esc(state.loanId)}/requests">Request the missing evidence</a></p></div>`;
    return;
  }
  const amounts = state.data.evaluation?.amounts || {};
  const blocking = state.data.findings.filter((finding) => finding.blocking);
  const receipts = (state.data.tasks || []).flatMap((task) => (task.submissions || []).map((submission) => ({ task, submission })));
  const evidence = receipts.length
    ? receipts.map(({ task, submission }) => `<span class="mono">${esc(taskName(task))} · ${esc(submission.submission_id || "receipt")} · ${esc(titleCase(submission.state))}</span>`).join("<br>")
    : "No counterparty submission is attached. The current evaluation and its document provenance are the evidence.";
  sheet({
    title: "Prepare a correction",
    width: "760px",
    body: `<p>The server computed ${esc(plural(ops.length, "operation"))} for version ${esc(preview.expected_version ?? state.data.loan.version)}.
      Nothing has been stored yet. This is a review of the exact proposal an independent approver will receive.</p>
      ${scenario ? `<div class="sim-result">${consequences(scenario)}</div>` : ""}
      <dl class="corr-review">
        ${origin ? `<div class="corr-review__row"><dt>Opened from finding</dt><dd>${esc(ruleTitle(origin.rule_id))} · <span class="mono">${esc(origin.finding_id)}</span></dd></div>` : ""}
        <div class="corr-review__row"><dt>Existing discrepancy</dt><dd>${blocking.length ? `${esc(plural(blocking.length, "blocking finding"))} on the current evaluation. Required cure <b class="num">${esc(plainMoney(amounts.trid_cure_minor))}</b>; recorded credit <b class="num">${esc(plainMoney(state.data.loan.snapshot?.cure_credit_minor))}</b>; outstanding shortfall <b class="num">${esc(plainMoney(amounts.trid_cure_shortfall_minor ?? 0))}</b>.` : "No blocking finding remains on this evaluation."}</dd></div>
        <div class="corr-review__row"><dt>Proposed correction</dt><dd>${changed.length ? "The server's operations change the following values. Nothing is applied until approval." : "No fee value changes in this proposal."}
          ${changed.length ? changesTable(changed, { after: "After approval" }) : ""}</dd></div>
        <div class="corr-review__row"><dt>Supporting evidence</dt><dd>${evidence}</dd></div>
        <div class="corr-review__row"><dt>Current version</dt><dd>v${esc(state.data.loan.version)} · evaluation <span class="mono">${esc(state.data.evaluation?.evaluation_id || "—")}</span> · calculation <span class="mono">${esc(state.data.evaluation?.calc_receipt_id || "—")}</span></dd></div>
        <div class="corr-review__row"><dt>Independent approval</dt><dd>You are preparing this proposal. A different authorized approver must decide it; the server also refuses a decision from the proposer.</dd></div>
        <div class="corr-review__row"><dt>Resulting state</dt><dd>The proposal enters <b>PENDING_REVIEW</b>. The case does not advance and no figure changes until an independent approval is recorded.</dd></div>
      </dl>
      <label class="field"><span>Reason for the correction</span>
        <input name="reason" value="${scenario && origin ? esc(`Scenario review · ${origin.rule_id} · ${origin.finding_id} · `) : ""}Server correction for v${esc(preview.expected_version ?? state.data.loan.version)}" maxlength="500"></label>
      <details class="tech"><summary>Server operations</summary><pre>${esc(JSON.stringify(ops, null, 2))}</pre></details>
      <p class="fine">${esc(preview.note || "Preview only; nothing was stored.")}</p>`,
    confirm: "Submit for independent approval",
    onConfirm: async ({ dialog }) => {
      const reason = dialog.querySelector('[name="reason"]').value.trim();
      if (reason.length < 4) throw new Error("Give the approver a reason of at least four characters.");
      const result = await api.createProposal(loanId, {
        action_type: "CORRECTION",
        expected_version: preview.expected_version ?? data.loan.version,
        evaluation_id: preview.evaluation_id ?? data.loan.latest_evaluation_id ?? null,
        ops,
        reason,
      });
      toast(`Proposal ${result.proposal_id || ""} submitted for independent approval`, "ok");
      if (state.loanId === loanId) await reload("correction");
    },
  });
}

async function proposeReady(button) {
  await busy(button, async () => {
    const status = () => document.getElementById("corr-status") || document.getElementById("action-status");
    let current;
    try {
      current = await api.loan(state.loanId);
    } catch (error) {
      const host = status();
      if (host) {
        host.innerHTML = errorNotice(error, { retry: "Try again" });
        wireRetry(() => proposeReady(button));
      } else toast(error.message, "bad");
      return;
    }
    try {
      const evaluationId = current.latest_evaluation_id;
      const result = await api.createProposal(state.loanId, {
        action_type: "READY_FOR_EXTERNAL_REVIEW",
        expected_version: current.version,
        evaluation_id: evaluationId || null,
        ops: [],
        reason: "All blocking findings are cleared; requesting independent confirmation of readiness.",
      });
      toast(`Readiness proposal ${result.proposal_id || ""} sent for confirmation`, "ok");
      await reload("correction");
    } catch (error) {
      const host = status();
      if (host) host.innerHTML = errorNotice(error);
      else toast(error.message, "bad");
    }
  });
}

function requestEvidence(reissue, recommended = false) {
  const { loanId, data, selected } = state;
  const { version } = data.loan;
  const previous = data.tasks.find(t => reissue && t.task_id === reissue && ["REJECTED", "EXPIRED"].includes(t.state));
  const binder = recommended && data.findings.find(f => f.rule_id === "HAZARD_INSURANCE" && f.blocking);
  const finding = previous ? data.findings.find(f => f.finding_id === previous.finding_id)
    : binder || selectedFinding(data, selected);
  const fees = data.loan.snapshot?.disclosures?.cd?.fees || [];
  const lineKeys = (finding?.intermediates?.lines || []).map((line) => line.fee_key);
  // A title agent answers for title fees, so the list starts on one: this finding's own if it has one.
  const titleKeys = fees.map((fee) => fee.fee_key).filter((key) => key.startsWith("title_"));
  const feeKey = previous?.requested_fee_key || titleKeys.find((key) => lineKeys.includes(key)) || titleKeys[0] || "";
  const titleFirst = previous ? previous.kind === "TITLE_FEE_REVISION" : lineKeys.length > 0;
  const context = previous ? previous.origin : (() => {
    try { return JSON.parse(sessionStorage.getItem("verdict-request-context") || "null"); } catch { return null; }
  })();
  // Consume the context once: a cancelled or failed sheet must not attach it to a later request.
  sessionStorage.removeItem("verdict-request-context");
  const carryContext = Boolean(context && (!context.finding_id || context.finding_id === finding?.finding_id));
  const contextNote = carryContext
    ? "<p class=\"fine\">The recipient sees the evidence request. Your investigation notes and source references stay with the closing team.</p>"
    : "";
  const { dialog: form } = sheet({
    title: "Request counterparty evidence",
    body: `<p>The counterparty receives one request and only the fields the server permits. The invitation code is shown once; Verdict does not deliver it.</p>
      <p class="fine">${esc(data.loan.external_ref || loanId)} · v${esc(version)}${finding ? ` · ${esc(ruleTitle(finding.rule_id))}` : ""}</p>
      ${contextNote}
      <label class="field"><span>Evidence kind</span>
        <select name="kind">
          <option value="INSURANCE_BINDER">Insurance binder</option>
          <option value="TITLE_FEE_REVISION"${titleFirst ? " selected" : ""}>Title fee revision</option>
        </select></label>
      <label class="field"><span>Counterparty display name</span>
        <input name="display" value="Synthetic Counterparty" maxlength="80"></label>
      <label class="field" data-fee-field${titleFirst ? "" : " hidden"}><span>Fee to revise</span>
        <select name="fee_key">${fees.map((fee) => `<option value="${esc(fee.fee_key)}"${fee.fee_key === feeKey ? " selected" : ""}>${esc(fee.label)} · ${esc(plainMoney(fee.amount_minor))}</option>`).join("")}</select>
        <span class="hint">From the current Closing Disclosure. The title agent can answer for this fee only.</span></label>`,
    confirm: "Create request",
    onConfirm: async ({ dialog }) => {
      if (state.loanId !== loanId || state.data.loan.version !== version || !dialog.isConnected) {
        throw new Error("The case changed. Close this request and reopen it on the current revision.");
      }
      const kind = dialog.querySelector('[name="kind"]').value;
      const display_name = dialog.querySelector('[name="display"]').value.trim();
      const key = dialog.querySelector('[name="fee_key"]').value;
      if (!display_name) throw new Error("Name the counterparty organization.");
      const body = { kind, display_name };
      if (finding?.finding_id && (kind === "TITLE_FEE_REVISION" || finding.rule_id === "HAZARD_INSURANCE")) {
        body.finding_id = finding.finding_id;
      }
      if (kind === "TITLE_FEE_REVISION") {
        if (!key) throw new Error("A title fee revision needs a Closing Disclosure with fees on this case.");
        body.fee_key = key;
      }
      if (carryContext) {
        if (context.run_id && context.report_hash && context.claim_group != null && context.claim_index != null) {
          body.origin = { run_id: context.run_id, report_hash: context.report_hash,
            claim_group: context.claim_group, claim_index: context.claim_index,
            field_ids: context.field_ids || [] };
        }
      }
      const result = await api.requestTask(loanId, body);
      sessionStorage.removeItem("verdict-request-context");
      sessionStorage.removeItem("verdict-request-finding");
      const redraw = async () => {
        if (state.loanId === loanId && location.hash.startsWith(`#/loans/${loanId}/`)) await reload("requests");
      };
      sheet({
        title: "Request created — record the code now",
        body: `<p>Give this single-use code to ${esc(display_name)} through a trusted channel. It is not delivered by the system and will not be shown again in this interface.</p>
          <p class="invite-code mono">${esc(result.invitation_code || "—")}</p>
          <dl class="corr__figs">
            <div><dt>Task</dt><dd class="mono">${esc(result.task_id || "—")}</dd></div>
          </dl>
          <p>To come back later, they sign in with these and the passphrase they choose when they accept the code.</p>
          <dl class="corr__figs">
            <div><dt>Organization ID</dt><dd class="mono">${esc(result.tenant_id || "—")}</dd></div>
            <div><dt>User ID</dt><dd class="mono">${esc(result.login_subject || "—")}</dd></div>
          </dl>
          <p class="fine">The request grants access to permitted submission fields for this case only.</p>`,
        confirm: "I have recorded the code",
        cancel: "Close",
        keep: true,
        onConfirm: redraw,
        onCancel: redraw,
      });
      /* The code sheet now sits above this one; closing this dialog releases
       * its listener and focus trap so it cannot be left covering the page. */
    },
  });
  form.querySelector('[name="kind"]').addEventListener("change", (event) => {
    form.querySelector("[data-fee-field]").hidden = event.target.value !== "TITLE_FEE_REVISION";
  });
}

async function downloadReview(button) {
  const {loanId, data:{loan}} = state;
  const output = document.getElementById("verify-output");
  await busy(button, async () => {
    try {
      const [evaluation, docs, tasks, proposals, audit] = await Promise.all([
        loan.latest_evaluation_id && api.evaluation(loan.latest_evaluation_id),
        api.artifacts(loanId), api.tasks(loanId), api.proposals(loanId), api.audit(loanId)
      ]);
      const chain = await api.verifyAudit(loanId);
      const current = await api.loan(loanId);
      if (!button.isConnected || state.loanId !== loanId) return;
      if (!current.latest_evaluation_id) {
        output.innerHTML = notice("No review to download", `<p>${esc(noCheckReason(current))}</p>`, "warn");
        return;
      }
      if (!evaluation?.is_current || evaluation.loan_version !== loan.version || current.version !== loan.version
          || current.latest_evaluation_id !== evaluation.evaluation_id || current.event_cursor !== loan.event_cursor
          || !chain.valid || !chain.head_hash || audit.items.length !== chain.checked
          || !audit.items.some(e => e.event_hash === chain.head_hash)) {
        throw new Error("The current evaluation and complete audit trail could not be verified together. Refresh the case and check for new evidence.");
      }
      const html = closingReview(current, evaluation, docs.items, tasks.items, proposals.items, audit.items, chain, audit.actor_names);
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([html], {type:"text/html;charset=utf-8"}));
      link.download = `Verdict-${loanId}-v${current.version}.html`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      output.innerHTML = notice("Review downloaded", `<p>${chain.checked} verified events. Open the saved file to print or save as PDF.</p>`, "ok");
    } catch (error) {
      if (output.isConnected) {
        output.innerHTML = errorNotice(error, { retry: "Try again" });
        wireRetry(() => downloadReview(button));
      }
    }
  });
}

export function closingReview(loan, evaluation, docs, tasks, proposals, events, chain, names = {}) {
  const table = (title, columns, rows) => `<h2>${title}</h2>${rows.length ? `<table><thead><tr>
    ${columns.map(c=>`<th>${c}</th>`).join("")}</tr></thead><tbody>
    ${rows.map(row=>`<tr>${row.map((v,i)=>`<td${/\S{40}/.test(v ?? "") ? ' class="long"' : ""} data-label="${columns[i]}">${esc(String(v ?? "—"))}</td>`).join("")}</tr>`).join("")}
    </tbody></table>` : "<p>None recorded.</p>"}`;
  const {amounts, apr, findings} = evaluation;
  const label = key => titleCase(String(key).replace(/[._]/g," "));
  const time = (value) => String(value || "").slice(0, 19).replace("T", " ");
  const money = n => Number.isSafeInteger(n) ? plainMoney(n) : "Unavailable";
  // What a reader without the app needs: the values, the answer and the reason, not only that something happened.
  const because = (state, reason) => reason ? `${label(state)}: ${reason}` : label(state);
  const changed = p => (p.preview?.changes || []).map(c => `${changeLabel(c.path)}: ${changeValue(c.path, c.before)} to ${changeValue(c.path, c.after)}`).join("; ") || "No figures";
  const answer = s => Object.entries(s.fields || {}).filter(([, value]) => value != null && value !== "")
    .map(([key, value]) => `${fieldLabel(key)} ${changeValue(key, value)}`).concat((s.reasons || []).map(receiptReason)).join("; ");
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <title>Closing review · ${esc(loan.external_ref)}</title><style>
    body{max-width:940px;margin:auto;padding:4%;font:15px/1.5 system-ui;color:#202820;overflow-wrap:break-word}.long,code{overflow-wrap:anywhere}
    h1,h2{font:normal 2.4em Georgia;margin:1em 0 .35em;break-after:avoid}h2{font-size:1.6em}
    b,th{color:#77501d}table{width:100%;border-collapse:collapse;text-align:left;font-variant-numeric:tabular-nums}
    td,th{padding:.48em;border-bottom:1px solid #ccc;vertical-align:top}tr{break-inside:avoid}
    code{font-size:12px}@media print{body{font-size:10pt;padding:0}}@media(max-width:600px){body{font-size:14px}thead{position:absolute;width:1px;overflow:hidden;clip-path:inset(100%)}tr,td,tbody{display:block}tr{margin-bottom:12px}
    td{display:grid;grid-template-columns:35% minmax(0,1fr);gap:10px}td::before{content:attr(data-label);color:#75552b}}
    </style><body><b>VERDICT &nbsp; / &nbsp; CLOSING REVIEW &nbsp; / &nbsp; INTERNAL</b>
    <h1>${esc(loan.external_ref)} · Revision ${esc(loan.version)}</h1>
    <p>${esc(label(loan.readiness))} · ${findings.filter(f=>f.blocking).length} blocking findings. Funding is disabled.</p>
    <p>Reviewed snapshot saved ${time(new Date().toISOString())} UTC. Later changes require a new review.</p>
    ${table("Current figures",["Measure","Recorded value"],[
      ["Required cure",money(amounts.trid_cure_minor)],["Credit recorded",money(loan.snapshot.cure_credit_minor)],
      ["Finance charge disclosed",money(loan.snapshot.disclosures?.cd?.disclosed?.finance_charge_minor)],
      ["Amount financed",money(loan.snapshot.disclosures?.cd?.disclosed?.amount_financed_minor)],
      ["Credit still due",money(amounts.trid_cure_shortfall_minor)],["Finance charge understated",money(amounts.finance_charge_understatement_minor)],
      ["Disclosed APR",apr?.original_pct == null ? null : apr.original_pct+"%"],["Computed APR",apr?.computed_pct == null ? null : apr.computed_pct+"%"]])}
    <p>Fee differences can affect multiple checks. Do not add these amounts together.</p>
    ${table("Current findings",["Check","Result","Blocks closing","Explanation"],findings.map(f=>[ruleTitle(f.rule_id),label(f.status),f.blocking?"Yes":"No",
      f.status === "UNKNOWN" ? "Needs supporting evidence"
        : findingHeadline(f,loan) + (f.status === "FAIL" && !f.blocking && /^TRID_/.test(f.rule_id) ? ". Covered by the recorded credit" : "")]))}
    ${table("Document record",["Document","State","Applied version","Fields","SHA-256"],docs.map(d=>[label(d.kind),because(d.state,d.state === "REJECTED" && d.reason),d.applied_to_version,d.field_count,d.sha256]))}
    ${table("Evidence requests",["Request","State","Answer","Receipts"],tasks.map(t=>[label(t.kind),label(t.state),(t.submissions||[]).map(answer).join(" / ")||"None",(t.submissions||[]).map(s=>s.submission_id).join(", ")||"None"]))}
    ${table("Proposal history",["Action","Based on","Changes","Proposed by","Decision","Reviewed by","Record"],proposals.map(p=>[label(p.action_type),p.expected_version,changed(p),
      actorName(p.intent?.proposed_by || p.created_by,names),because(p.status,p.status === "REJECTED" && p.status_reason && label(p.status_reason)),p.decision ? actorName(p.decision.actor_principal_id,names) : null,p.proposal_id]))}
    <h2>Verification</h2><p>${chain.checked} events verified. The audit chain covers recorded events. This copy is not a signed certificate.</p>
    <code>Evaluation ${esc(evaluation.evaluation_id)}<br>Result ${esc(evaluation.result_hash)}<br>Audit head ${esc(chain.head_hash)}</code>
    ${table("Recorded events",["Sequence","Time (UTC)","Event","Actor","Receipt"],events.map(e=>[e.seq,time(e.occurred_at_utc),label(e.event_type),actorName(e.actor_ref,names),e.event_id]))}
    </body></html>`;
}

async function verify(button) {
  const output = document.getElementById("verify-output");
  await busy(button, async () => {
    if (output) output.innerHTML = loading("Asking the server to verify the chain");
    try {
      const result = await api.verifyAudit(state.loanId);
      if (output) output.innerHTML = notice(
        result.valid ? "Chain verified" : "Chain does not verify",
        `<p>${esc(result.integrity_note || (result.valid ? "Every receipt links to its predecessor." : "A receipt is missing or altered."))}</p>
         <p class="fine">${esc(result.checked ?? 0)} events checked · head ${esc(String(result.head_hash || "").slice(0, 16))}…</p>`,
        result.valid ? "ok" : "bad");
    } catch (error) {
      if (output) output.innerHTML = errorNotice(error, { retry: "Verify again" });
      wireRetry(() => verify(button));
    }
  });
}

/* ── upload ─────────────────────────────────────────────────────────────── */

const INTAKE_RESULT = {
  APPLIED: ["Disclosure applied", "ok"],
  EVIDENCE_ONLY: ["Recorded as evidence only", "warn"],
  QUARANTINED: ["Queued for processing", "info"],
  REJECTED: ["Upload refused", "bad"],
  FAILED: ["Intake did not complete", "bad"],
};

function wireUpload() {
  const form = document.querySelector("[data-upload-form]");
  if (!form) return;
  const input = form.querySelector('input[type="file"]');
  const submit = form.querySelector("[data-upload-submit]");
  const status = document.getElementById("upload-status");
  let payload = null;

  input?.addEventListener("change", async () => {
    const file = input.files?.[0];
    if (!file) return;
    if (file.size > 1_000_000) {
      status.innerHTML = notice("That file is too large", "<p>The server accepts up to 1 MB of base64 content. Choose a smaller disclosure.</p>", "bad");
      submit.disabled = true;
      return;
    }
    payload = {
      filename: file.name,
      mime: file.type || (file.name.endsWith(".json") ? "application/json" : "application/pdf"),
      content_base64: toBase64(await file.arrayBuffer()),
    };
    submit.disabled = false;
    status.innerHTML = `<p class="fine">${esc(file.name)} ready · ${Math.round(file.size / 1024)} KB</p>`;
  });

  const loadSample = async () => {
    status.innerHTML = loading("Loading the synthetic disclosure");
    try {
      const response = await fetch("samples/closing_disclosure.json", { cache: "no-store" });
      if (!response.ok) throw new Error("The sample disclosure is not available from this route.");
      const sample = await response.json();
      sample.loan_external_ref = state.data.loan.external_ref;
      const text = JSON.stringify(sample, null, 2);
      payload = { filename: "sample-closing-disclosure.json", mime: "application/json", content_base64: btoa(unescape(encodeURIComponent(text))) };
      submit.disabled = false;
      status.innerHTML = `<p class="fine">Sample loaded for ${esc(state.data.loan.external_ref)} · ${Math.round(text.length / 1024)} KB</p>`;
    } catch (error) {
      status.innerHTML = errorNotice(error, { retry: "Try again" });
      wireRetry(() => loadSample());
    }
  };
  form.querySelector("[data-sample]")?.addEventListener("click", loadSample);

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!payload) return;
    const release = working(submit);
    if (!release) return;
    status.innerHTML = loading("Uploading the disclosure");
    let receipt;
    try {
      receipt = await api.uploadArtifact(state.loanId, { kind: "closing_disclosure", ...payload });
    } catch (error) {
      status.innerHTML = errorNotice(error, { retry: "Re-read the case" });
      release();
      wireRetry(() => reload("documents"));
      return;
    }

    status.innerHTML = notice("Upload accepted", `<p>The server received the file and is processing it. Intake state below is the server's, not an estimate.</p>
      <p class="fine">No percentage is invented. This waits on the artifact's own state.</p>`, "info");

    // Wait on the artifact's processing state, not on a version bump: a refused
    // upload never changes the version, and the refusal is the outcome.
    const terminal = new Set(Object.keys(INTAKE_RESULT).filter((key) => key !== "QUARANTINED"));
    const artifactId = receipt?.artifact_id;
    const outcome = artifactId
      ? await pollUntil(
        async () => {
          const page = await api.artifacts(state.loanId).catch(() => ({ items: [] }));
          return (page.items || []).find((item) => item.artifact_id === artifactId);
        },
        (item) => terminal.has(String(shownState(item) || "").toUpperCase()),
      )
      : { value: undefined };

    await reload("documents");
    const host = document.getElementById("upload-status");
    if (!host) return;
    // The form was drawn again around the pressed button: the outcome takes the focus.
    host.tabIndex = -1;
    if (document.activeElement === document.body) host.focus();
    const item = outcome.value;
    if (!item) {
      host.innerHTML = notice("Received, still processing", `<p>The upload was accepted, but the server has not reported a final intake state within 18 seconds. This page will not claim completion.</p>
        <p class="fine">The case stream keeps listening; the intake register above updates when the server finishes.</p>`, "warn",
        `<button class="btn" type="button" data-action="reread">Re-read the case</button>`);
      document.querySelector('[data-action="reread"]')?.addEventListener("click", () => reload("documents"), { once: true });
      release();
      return;
    }
    const [label, tone] = INTAKE_RESULT[String(shownState(item) || "").toUpperCase()] || ["Intake recorded", "info"];
    const current = state.data.loan;
    const record = current.workflow?.disclosure_of_record_state;
    const intakeHeld = current.readiness === "HELD" && String(current.readiness_reason || "") === "REQUIRED_DISCLOSURE_UNRESOLVED";
    const heldOnFindings = current.readiness === "HELD" && !intakeHeld;
    host.innerHTML = notice(
      label,
      `<p>${receipt.set_aside ? `This is the accepted Closing Disclosure. ${receipt.set_aside.length === 1 ? "The newer upload was" : "The newer uploads were"} set aside, and the case can be checked again.` : outcomeMessage(item, current, record, intakeHeld)}</p>
       <p class="fine">Artifact <span class="mono">${esc(item.artifact_id)}</span> · state <span class="mono">${esc(item.state)}</span>${item.applied_to_version != null ? ` · applied to v${esc(item.applied_to_version)}` : ""}${intakeHeld ? " · the case is held on disclosure intake" : heldOnFindings ? " · the case is held on its findings, not on intake" : " · the case is not held"}</p>`,
      tone,
      intakeHeld ? `<a class="btn" href="#/loans/${esc(state.loanId)}/documents">Read the held case</a>` : "",
    );
    release();
  });
}

function outcomeMessage(item, loan, record, held) {
  const reasons = loan.workflow?.disclosure_reasons || [];
  const reason = reasons.length ? `<span class="mono">${esc(reasons.join("; "))}</span>` : "";
  const state = String(item.state || "").toUpperCase();
  if (state === "APPLIED") {
    return `The server applied this disclosure and recorded version ${esc(item.applied_to_version ?? loan.version)}. ${held ? "The case is still held on another intake reason." : "Reconcile it against the Loan Estimate when ready."}`;
  }
  if (state === "EVIDENCE_ONLY") {
    return `The file is on the record as evidence, but it did not govern the loan; no version changed.${reason ? ` Reason: ${reason}` : ""}`;
  }
  if (state === "REJECTED") {
    return `The server refused this upload. ${record === "APPLIED" ? "The closing disclosure already on record remains in force." : "No disclosure of record exists yet, so the case remains unresolved."}${reason ? ` Reason: ${reason}` : ""}`;
  }
  if (shownState(item) === "FAILED") return esc(item.reason);
  return `The server reports ${esc(state || "an intake state")} for this upload.${reason ? ` Reason: ${reason}` : ""}`;
}
