// Guided read-only check for the public closing desk.
// Runs Verdict's six public read capabilities sequentially with no AI model and no API key.

import { READ_CAPABILITIES, SiteActions } from "./site-actions.js";

const DEFAULT_CASE = "SYN-DEMO-0001";

const RULE_LABELS = Object.freeze({
  TRID_ZERO: "fees that may not rise",
  TRID_TEN: "fees limited to a 10% rise",
  TRID_CURE: "credit owed to the borrower",
  APR_REGULAR: "disclosed APR",
  FINANCE_CHARGE: "disclosed finance charge",
  HAZARD_INSURANCE: "proof of hazard insurance",
  DTI_SENSITIVITY: "debt-to-income sensitivity",
});

const REQUIREMENT_LABELS = Object.freeze({
  INSURANCE_BINDER: "proof of hazard insurance",
  TITLE_FEE_REVISION: "title fee revision",
});

const AUDIT_REASON_LABELS = Object.freeze({
  SEQUENCE_GAP: "a sequence number is missing",
  PREV_HASH_MISMATCH: "a link to the previous entry does not match",
  EVENT_HASH_MISMATCH: "an entry does not match its recorded hash",
  CHECKPOINT_MISMATCH: "the chain does not match its trusted checkpoint",
  HEAD_MISMATCH: "the chain head does not match the checked entries",
});

const STEP_QUESTIONS = Object.freeze({
  get_case_status: "Where does this closing case stand right now?",
  list_evidence_findings: "Which automated checks failed or could not be confirmed?",
  list_outstanding_evidence_requirements: "What documents or updates are still missing?",
  explain_tolerance_findings: "How much is wrong, and who owes it?",
  get_audit_summary: "Does the audit history show any sign of tampering?",
  get_review_authorization_status: "Is anything waiting for a human approver to decide?",
});

const STATE_LABELS = Object.freeze({
  pending: "Pending",
  running: "Running…",
  done: "Done",
  error: "Error",
});

/** Format integer cents as USD without floating-point drift. */
export function formatUsd(cents) {
  if (typeof cents !== "number" || !Number.isFinite(cents)) return null;
  const neg = cents < 0;
  const abs = Math.round(Math.abs(cents));
  const dollars = Math.floor(abs / 100).toLocaleString("en-US");
  const rem = String(abs % 100).padStart(2, "0");
  return `${neg ? "-" : ""}$${dollars}.${rem}`;
}

export function describeRule(ruleId) {
  const key = String(ruleId || "UNKNOWN_RULE");
  return RULE_LABELS[key] || key.replace(/_/g, " ").toLowerCase();
}

export function describeRequirement(kind) {
  const key = String(kind || "UNKNOWN_REQUIREMENT");
  return REQUIREMENT_LABELS[key] || key.replace(/_/g, " ").toLowerCase();
}

function plural(count, one, many) {
  return count === 1 ? one : many;
}

function isNum(value) {
  return typeof value === "number" && Number.isFinite(value);
}

/** Format an audit error reason code into plain words. */
function describeAuditReason(reason) {
  if (!reason) return "reason not provided";
  const key = String(reason);
  return AUDIT_REASON_LABELS[key] ? `${AUDIT_REASON_LABELS[key]} (${key})` : key.replace(/_/g, " ").toLowerCase();
}

/**
 * Build a plain-English answer object from one capability's response data.
 * Uses only structured response fields — never prints server summaries that may say "minor units".
 *
 * Returns { lead, metrics: [{ label, value, emphasis? }], items: string[], note }.
 */
export function buildAnswer(capability, data) {
  if (!data || typeof data !== "object") {
    return { lead: "The server returned no structured data for this step.", metrics: [], items: [], note: "" };
  }

  switch (capability) {
    case "get_case_status": {
      const readiness = data.readiness || "UNKNOWN";
      const version = isNum(data.version) ? `v${data.version}` : "unknown";
      const blockers = Array.isArray(data.blocking_reasons) ? data.blocking_reasons : [];
      const count = blockers.length;
      const blockerText = count === 0
        ? "No blocking reasons."
        : `${count} blocking ${plural(count, "reason remains", "reasons remain")}.`;
      return {
        lead: `Readiness is ${readiness} at version ${version}. ${blockerText}`,
        metrics: [],
        items: [],
        note: data.release_allowed === false ? "Read-only check: no closing can be released from this page." : "",
      };
    }

    case "list_evidence_findings": {
      const findings = Array.isArray(data.findings) ? data.findings : [];
      if (data.evaluation_id === null && findings.length === 0) {
        return {
          lead: "No evaluation is recorded for this case yet. No checks have been run.",
          metrics: [],
          items: [],
          note: "",
        };
      }
      const checked = findings.length;
      const problems = findings.filter((f) => f && (f.status === "FAIL" || f.status === "UNKNOWN"));
      const failedCount = problems.filter((f) => f.status === "FAIL").length;
      const unknownCount = problems.filter((f) => f.status === "UNKNOWN").length;
      const problemCount = failedCount + unknownCount;
      const blocking = findings.filter((f) => f && Boolean(f.blocking));
      const formatFinding = (f) => {
        const id = f.rule_id ? String(f.rule_id) : "UNKNOWN_RULE";
        const statusWord = f.status === "UNKNOWN" ? "could not be confirmed" : "failed";
        return `${describeRule(id)} (${id}) — ${statusWord}`;
      };
      const lead = `${problemCount} of ${checked} ${plural(checked, "check", "checks")} failed or are unknown (${failedCount} failed, ${unknownCount} unknown).`;
      if (blocking.length > 0) {
        return {
          lead,
          metrics: [],
          items: blocking.map(formatFinding),
          note: `${blocking.length} blocking ${plural(blocking.length, "finding", "findings")}:`,
        };
      }
      if (problemCount === 0) {
        return { lead, metrics: [], items: [], note: "No blocking findings." };
      }
      const isCovered = (f) => f.status === "FAIL" && !f.blocking && /^TRID_/.test(String(f.rule_id || ""));
      const coveredCount = problems.filter(isCovered).length;
      const uncovered = problems.filter((f) => !isCovered(f));
      const note = uncovered.length === 0
        ? `The recorded credit covers ${plural(coveredCount, "it", "them")}. Nothing holds the case.`
        : coveredCount > 0
          ? `The recorded credit covers ${coveredCount} of them. Nothing holds the case. Not covered by the credit:`
          : "Nothing holds the case. Not covered by the credit:";
      return {
        lead,
        metrics: [],
        items: uncovered.map(formatFinding),
        note,
      };
    }

    case "list_outstanding_evidence_requirements": {
      const outstanding = Array.isArray(data.outstanding) ? data.outstanding : [];
      if (outstanding.length === 0) {
        return {
          lead: "Nothing is outstanding for this case.",
          metrics: [],
          items: [],
          note: "",
        };
      }
      const items = outstanding.map((entry) => {
        const label = describeRequirement(entry?.kind);
        const sourceTag = entry?.source === "task" ? "open request" : entry?.source === "finding" ? "flagged by checks" : "outstanding";
        return `${label} (${sourceTag})`;
      });
      return {
        lead: `${outstanding.length} ${plural(outstanding.length, "item is", "items are")} still missing or open.`,
        metrics: [],
        items,
        note: "",
      };
    }

    case "explain_tolerance_findings": {
      if (data.evaluation_id === null || data.evaluation_id === undefined) {
        return {
          lead: "No evaluation is recorded for this case yet.",
          metrics: [],
          items: [],
          note: "",
        };
      }
      const amounts = data.amounts && typeof data.amounts === "object" ? data.amounts : {};
      const findings = Array.isArray(data.findings) ? data.findings : [];
      const findAmount = (ruleId) => {
        const match = findings.find((f) => f && f.rule_id === ruleId);
        return match && isNum(match.amount_minor) && match.amount_minor !== 0 ? formatUsd(match.amount_minor) : null;
      };
      const cure = isNum(amounts.trid_cure_minor) ? formatUsd(amounts.trid_cure_minor) : null;
      const shortfall = amounts.trid_cure_shortfall_minor;
      const partial = Number.isInteger(shortfall) && Number.isInteger(amounts.trid_cure_minor)
        && shortfall > 0 && shortfall < amounts.trid_cure_minor;
      const shortfallText = partial ? formatUsd(shortfall) : null;
      const zero = findAmount("TRID_ZERO");
      const ten = findAmount("TRID_TEN");
      const understated = amounts.finance_charge_understatement_minor;
      const fc = isNum(understated) && understated !== 0 ? formatUsd(understated) : null;

      const metrics = [];
      if (cure !== null) metrics.push({
        label: partial ? "Credit still owed to borrower" : amounts.trid_cure_shortfall_minor === 0 ? "Credit to borrower" : "Credit owed to borrower",
        value: partial ? shortfallText : cure,
        emphasis: "primary",
      });
      if (zero !== null) metrics.push({ label: "Fees that may not rise", value: zero });
      if (ten !== null) metrics.push({ label: "Over the 10% limit", value: ten });
      if (fc !== null) metrics.push({ label: "Finance charge too low by (separate)", value: fc, emphasis: "separate" });

      const parts = [];
      if (cure !== null) {
        if (amounts.trid_cure_minor === 0) parts.push("The lender owes the borrower no fee credit.");
        else if (amounts.trid_cure_shortfall_minor === 0) parts.push(`The required ${cure} credit to the borrower is recorded.`);
        else if (partial) parts.push(`Part of the ${cure} required credit to the borrower is already recorded; the lender must credit the borrower ${shortfallText} more before closing.`);
        else parts.push(`The lender must credit the borrower ${cure} before closing.`);
      }
      if (zero !== null) parts.push(`Fees that may not rise after the estimate rose by ${zero}.`);
      if (ten !== null) parts.push(`Fees limited to a 10% rise went over by ${ten}.`);
      const lead = parts.join(" ") || "Tolerance results are recorded for this case.";
      const note = fc !== null
        ? `The disclosed finance charge is also too low by ${fc}. That is a separate problem, not part of the credit.`
        : understated === 0 ? "The disclosed finance charge is not too low." : "";
      return { lead, metrics, items: [], note };
    }

    case "get_audit_summary": {
      const checked = isNum(data.checked) ? data.checked : null;
      const checkedText = checked === null ? "count unavailable" : `${checked} ${plural(checked, "entry", "entries")} checked`;
      const valid = data.valid === true;
      if (valid) {
        return {
          lead: `Audit chain is valid (${checkedText}).`,
          metrics: [],
          items: [],
          note: "This hash chain is tamper evidence only — it is not legal authorization or approval.",
        };
      }
      return {
        lead: `Audit chain is broken (${checkedText}): ${describeAuditReason(data.reason)}.`,
        metrics: [],
        items: [],
        note: "This hash chain is tamper evidence only — investigate before trusting the recorded history.",
      };
    }

    case "get_review_authorization_status": {
      const pending = isNum(data.pending_approval_count) ? data.pending_approval_count : 0;
      const pendingPhrase = pending === 0
        ? "No proposals are pending review."
        : `${pending} ${plural(pending, "proposal is", "proposals are")} pending review.`;
      return {
        lead: `${pendingPhrase}${data.decided_count > 0 ? ` ${data.decided_count} already decided.` : ""} A separate human must decide.`,
        metrics: [],
        items: [],
        note: "This read-only check cannot approve, reject, or release anything.",
      };
    }

    default:
      return { lead: "Completed read-only check.", metrics: [], items: [], note: "" };
  }
}

/** Render a buildAnswer() result into a container using textContent only. */
function renderAnswer(container, answer) {
  const nodes = [];
  const lead = document.createElement("p");
  lead.className = "guided-lead";
  lead.textContent = answer.lead;
  nodes.push(lead);

  if (answer.metrics.length > 0) {
    const dl = document.createElement("dl");
    dl.className = "guided-metrics";
    for (const m of answer.metrics) {
      const card = document.createElement("div");
      card.className = "guided-metric";
      if (m.emphasis) card.dataset.emphasis = m.emphasis;
      const dt = document.createElement("dt");
      dt.textContent = m.label;
      const dd = document.createElement("dd");
      dd.textContent = m.value;
      card.append(dt, dd);
      dl.append(card);
    }
    nodes.push(dl);
  }

  if (answer.note) {
    const note = document.createElement("p");
    note.className = "guided-note";
    note.textContent = answer.note;
    nodes.push(note);
  }

  if (answer.items.length > 0) {
    const ul = document.createElement("ul");
    ul.className = "guided-items";
    for (const text of answer.items) {
      const li = document.createElement("li");
      li.textContent = text;
      ul.append(li);
    }
    nodes.push(ul);
  }

  container.replaceChildren(...nodes);
}

/** Create or sync a single step <li> element. */
function buildStepElement(capability, caseRef) {
  const li = document.createElement("li");
  li.dataset.capability = capability;
  li.dataset.state = "pending";

  const body = document.createElement("div");
  body.className = "guided-step-body";

  const head = document.createElement("div");
  head.className = "guided-step-head";

  const h3 = document.createElement("h3");
  h3.textContent = STEP_QUESTIONS[capability] || capability;

  const badge = document.createElement("span");
  badge.className = "guided-state-badge";
  badge.textContent = STATE_LABELS.pending;
  head.append(h3, badge);

  const call = document.createElement("code");
  call.className = "guided-call";
  call.textContent = `GET /v1/public/cases/${caseRef || "<case>"}/${capability}`;

  const answer = document.createElement("div");
  answer.className = "guided-answer";

  body.append(head, call, answer);
  li.append(body);
  return li;
}

function setStepState(li, state) {
  li.dataset.state = state;
  const badge = li.querySelector(".guided-state-badge");
  if (badge) badge.textContent = STATE_LABELS[state] || state;
}

function resetStep(li, capability, caseRef) {
  setStepState(li, "pending");
  const call = li.querySelector(".guided-call");
  if (call) call.textContent = `GET /v1/public/cases/${caseRef || "<case>"}/${capability}`;
  const answer = li.querySelector(".guided-answer");
  if (answer) answer.replaceChildren();
  const details = li.querySelector("details.guided-raw");
  if (details) details.remove();
}

function attachRawJson(li, payload) {
  const existing = li.querySelector("details.guided-raw");
  if (existing) existing.remove();
  const body = li.querySelector(".guided-step-body") || li;
  const details = document.createElement("details");
  details.className = "guided-raw";
  const summary = document.createElement("summary");
  summary.textContent = "Raw JSON response";
  const pre = document.createElement("pre");
  pre.textContent = JSON.stringify(payload, null, 2);
  details.append(summary, pre);
  body.append(details);
}

/** Initialise the guided check UI on /agent/. */
export async function initGuidedCheck() {
  const section = document.querySelector("#guided");
  const select = document.querySelector("#guided-case");
  const button = document.querySelector("#guided-run");
  const status = document.querySelector("#guided-status");
  const list = document.querySelector("#guided-steps");
  if (!section || !select || !button || !status || !list) return;

  // Render the six steps in READ_CAPABILITIES order so they match the contract verbatim.
  const stepEls = new Map();
  list.replaceChildren(...READ_CAPABILITIES.map((cap) => {
    const el = buildStepElement(cap, "");
    stepEls.set(cap, el);
    return el;
  }));

  let running = false;
  let runToken = 0;

  const setStatus = (text, state = "idle") => {
    status.textContent = text;
    status.dataset.state = state;
  };

  // aria-disabled, not disabled: the focused button must keep the focus while it runs.
  const setRunning = (on) => {
    running = on;
    if (on) button.setAttribute("aria-disabled", "true");
    else button.removeAttribute("aria-disabled");
  };

  const resetAll = (caseRef) => {
    for (const cap of READ_CAPABILITIES) {
      resetStep(stepEls.get(cap), cap, caseRef);
    }
  };

  const currentCase = () => select.value || "";

  select.addEventListener("change", () => {
    runToken += 1;
    setRunning(false);
    const ref = currentCase();
    resetAll(ref);
    if (ref) {
      button.disabled = false;
      setStatus(`Ready to run the 6 checks for ${ref}.`, "idle");
    } else {
      button.disabled = true;
      setStatus("No synthetic case selected.", "error");
    }
  });

  button.addEventListener("click", async () => {
    const caseRef = currentCase();
    if (!caseRef || running) return;

    const myRun = ++runToken;
    setRunning(true);
    resetAll(caseRef);

    for (let i = 0; i < READ_CAPABILITIES.length; i += 1) {
      if (myRun !== runToken) return;
      const cap = READ_CAPABILITIES[i];
      const li = stepEls.get(cap);
      setStepState(li, "running");
      setStatus(`Running step ${i + 1} of ${READ_CAPABILITIES.length}: ${cap} for ${caseRef}…`, "running");

      const path = `/v1/public/cases/${encodeURIComponent(caseRef)}/${encodeURIComponent(cap)}`;
      let payload;
      try {
        payload = await SiteActions.request(path);
      } catch (error) {
        if (myRun !== runToken) return;
        setStepState(li, "error");
        const answer = li.querySelector(".guided-answer");
        if (answer) {
          const msg = document.createElement("p");
          msg.className = "guided-error-message";
          msg.textContent = error?.message || "The request failed.";
          answer.replaceChildren(msg);
        }
        setRunning(false);
        setStatus(`Stopped at step ${i + 1} of ${READ_CAPABILITIES.length} (${cap}): ${error?.message || "request failed"}.`, "error");
        return;
      }

      if (myRun !== runToken) return;
      const answer = li.querySelector(".guided-answer");
      if (answer) renderAnswer(answer, buildAnswer(cap, payload?.data));
      attachRawJson(li, payload);
      setStepState(li, "done");
    }

    if (myRun !== runToken) return;
    setRunning(false);
    setStatus(`All ${READ_CAPABILITIES.length} read-only checks finished for ${caseRef}.`, "done");
  });

  // Load synthetic public cases before enabling the run button.
  button.disabled = true;
  setStatus("Loading synthetic cases…", "idle");
  try {
    const result = await SiteActions.request("/v1/public/cases");
    const items = Array.isArray(result?.items) ? result.items : [];
    if (!items.length) {
      select.replaceChildren();
      select.disabled = true;
      button.disabled = true;
      setStatus("No synthetic cases are available on this server. Start it with the synthetic demo data to run the guided check.", "error");
      return;
    }
    select.replaceChildren(...items.map((item) => {
      const opt = document.createElement("option");
      opt.value = item.case_ref;
      opt.textContent = item.readiness ? `${item.case_ref} (${item.readiness})` : item.case_ref;
      return opt;
    }));
    const hasDefault = items.some((item) => item.case_ref === DEFAULT_CASE);
    select.value = hasDefault ? DEFAULT_CASE : items[0].case_ref;
    select.disabled = false;
    button.disabled = false;
    resetAll(select.value);
    setStatus(`Ready to run the 6 checks for ${select.value}.`, "idle");
  } catch (error) {
    select.replaceChildren();
    select.disabled = true;
    button.disabled = true;
    setStatus(`Could not load synthetic cases: ${error?.message || "server unavailable"}.`, "error");
  }
}
