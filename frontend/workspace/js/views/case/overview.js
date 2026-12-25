import { h, mount, money, signedMoney, pill, section, table, titleCase, when, who, mono, shortHash, dialog, kv, tech } from "../../dom.js";
import { errorState } from "../../states.js";
import { buildFeeComparisonRows, deriveReviewWorkflowSteps } from "../ledger-model.js";

const ACTION_LINK = {
  UPLOAD_ARTIFACT: ["evidence", "Upload evidence"], RUN_EVALUATION: ["compliance", "Run compliance evaluation"],
  PROPOSE_CORRECTION: ["compliance", "Prepare correction proposal"], REQUEST_EVIDENCE: ["tasks", "Request counterparty evidence"],
  CREATE_TASK: ["tasks", "Create counterparty task"], DECIDE_PROPOSAL: ["proposals", "Review pending proposal"],
  PROPOSE_READY_FOR_EXTERNAL_REVIEW: ["proposals", "Propose ready for external review"],
};

export function reviewStepper(steps) {
  return h("nav", { class: "panel review-stepper", "aria-label": "Case review progression" },
    h("h2", { class: "panel-title" }, "Progress"),
    h("ol", { class: "review-steps" }, steps.map((s) => {
      const inner = [
        h("span", { class: "review-step-num", "aria-hidden": "true" }, String(s.number)),
        h("span", { class: "review-step-body" },
          h("strong", { class: "review-step-label" }, s.label),
          h("span", { class: "review-step-detail" }, s.detail)),
      ];
      return h("li", { class: `review-step is-${s.state}` },
        s.href ? h("a", { href: s.href, class: "review-step-link" }, ...inner)
          : h("div", { class: "review-step-link" }, ...inner));
    })));
}

export async function render({ api, loan, panel, loanId }) {
  const blockers = loan.blocking_reasons;
  const [proposalsRes, artsRes, tasksRes] = await Promise.all([
    api.proposals(loanId).catch(() => ({ items: [] })),
    api.artifacts(loanId).catch(() => ({ items: [] })),
    api.loanTasks(loanId).catch(() => ({ items: [] })),
  ]);
  const steps = deriveReviewWorkflowSteps(loan, {
    proposals: proposalsRes.items || [],
    artifacts: artsRes.items || [],
    tasks: tasksRes.items || [],
  });

  mount(panel,
    reviewStepper(steps),
    disclosureAuthority(loan),
    h("div", { class: "grid-2" },
      section("Readiness",
        h("p", { class: "readiness-line" }, pill(loan.readiness), " ", tech(h("span", {}, titleCase(loan.readiness_reason || "")))),
        blockers.length
          ? h("ul", { class: "blockers" }, blockers.map((b) => h("li", {}, tech(h("span", { class: "code" }, b.rule_id || b.code)), h("span", {}, b.message))))
          : h("p", { class: "t-ok" }, "No blocking reasons on the current version."),
        h("p", { class: "hint" }, "Release to funding is never available in this system. The furthest state is Ready for external review, which requires a separate human approval.")),
      tech(section("Next actions for you",
        loan.allowed_actions.length
          ? h("ul", { class: "actions-list" }, loan.allowed_actions.map((a) => {
            const [t, label] = ACTION_LINK[a] || ["overview", titleCase(a)];
            return h("li", {}, h("a", { class: "btn btn-block", href: `#/loans/${loanId}/${t}` }, label));
          }))
          : h("p", { class: "empty-inline" }, "Your role has no actions on this loan right now. The server decides which actions are allowed.")))),
    section("Fees: first estimate vs final closing disclosure", feeTable(loan)),
    section("Version history",
      h("p", { class: "hint" }, "Every approved change creates a new version. Earlier versions are kept and can't be edited."),
      table({ caption: "Loan versions", columns: [
        { label: "Version", render: (v) => h("strong", {}, `v${v.version}`) },
        { label: "Cause", render: (v) => describeCause(v.cause) },
        { label: "By", render: (v) => who(v.created_by) },
        { label: "At", render: (v) => when(v.created_at) },
        { label: "Snapshot", tech: true, render: (v) => mono(shortHash(v.snapshot_hash, 12), v.snapshot_hash) },
        { label: "", tech: true, render: (v) => h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => showVersion(api, loanId, v.version) }, "Inspect") },
      ], rows: [...loan.versions].reverse() })));
}

// The server decides which upload governs the loan (`disclosure_of_record_state`); this panel only renders that
// decision. A refused upload is not a disclosure, so a rejection on top of an accepted one does not block the case.
const UPLOAD_PLAIN = {
  QUARANTINED: "Still being processed by the worker",
  EVIDENCE_ONLY: "Could not be applied automatically — a person must review it",
  APPLIED: "Accepted and applied to the loan",
  REJECTED: "Refused",
};
const ACTION_PLAIN = {
  UPLOAD_ARTIFACT: "upload a closing disclosure (PDF or JSON)", RUN_EVALUATION: "run the checks again",
  PROPOSE_CORRECTION: "prepare the correction", DECIDE_PROPOSAL: "decide the pending fix",
  REQUEST_EVIDENCE: "request the missing document", CREATE_TASK: "create a counterparty request",
  PROPOSE_READY_FOR_EXTERNAL_REVIEW: "ask to mark the loan ready",
};

export function disclosureAuthority(loan) {
  const wf = loan.workflow;
  if (!wf) return null;
  const latest = wf.disclosure_state;
  const record = wf.disclosure_of_record_state;
  const failed = latest === "QUARANTINED" && wf.responsible_role === "closer";
  const verdict = failed ? { tone: "block", text: "The case is blocked. The newest closing disclosure could not be read. Send the same file again." }
    : authoritySentence(latest, record);
  const role = wf.responsible_role;
  const mine = wf.actionable_by_me && wf.next_action_for_role;
  return h("section", { class: "panel authority", "aria-labelledby": "authority-title" },
    h("h2", { id: "authority-title", class: "panel-title" }, "Closing disclosure"),
    h("div", { class: "authority-states" },
      h("div", {}, h("p", { class: "kicker" }, "Newest upload"),
        latest ? pill(latest) : h("span", { class: "t-muted" }, "None yet"),
        h("p", { class: "hint" }, UPLOAD_PLAIN[latest] || "—")),
      h("div", {}, h("p", { class: "kicker" }, "Document of record"),
        record ? pill(record) : latest === "REJECTED" ? h("span", { class: "t-block" }, "None — every upload was refused") : h("span", { class: "t-muted" }, "None yet"),
        h("p", { class: "hint" }, record ? "The upload the loan is measured against." : "There is nothing accepted to measure against."))),
    h("p", { class: verdict.tone === "block" ? "authority-verdict t-block" : "authority-verdict t-ok" }, verdict.text),
    wf.disclosure_reasons?.length ? h("div", { class: "authority-why" },
      h("p", { class: "kicker" }, latest === "REJECTED" ? "Why the newest upload was refused" : "Reported reasons"),
      h("ul", {}, wf.disclosure_reasons.map((r) => h("li", {}, r)))) : null,
    role && role !== "none" ? h("p", { class: "hint" }, mine
      ? `This one is yours: ${ACTION_PLAIN[wf.next_action_for_role] || wf.next_action_for_role}.`
      : `Waiting on the ${role.replace(/_/g, " ")}${wf.next_action ? `: ${ACTION_PLAIN[wf.next_action] || wf.next_action}` : ""}.`) : null);
}

function authoritySentence(latest, record) {
  if (!latest) return { tone: "ok", text: "No closing disclosure has been uploaded yet. The case is still collecting documents." };
  if (latest === "APPLIED") return { tone: "ok", text: "The closing disclosure was accepted and applied. The case can continue." };
  if (latest === "REJECTED" && record === "APPLIED")
    return { tone: "ok", text: "The case is not blocked. The accepted closing disclosure is still the document of record, and the newer upload was refused, so nothing from it was used. Re-upload a correct disclosure if the numbers changed." };
  if (latest === "REJECTED" && record)
    return { tone: "block", text: "The case stays blocked. The refusal did not clear the earlier upload that still needs the worker or a person, so it must finish before anything else can move." };
  if (latest === "REJECTED")
    return { tone: "block", text: "The case is blocked. No closing disclosure has been accepted, and the newest upload was refused. Upload a corrected disclosure to continue." };
  if (latest === "QUARANTINED") return { tone: "block", text: "The case is waiting while the worker finishes processing the newest closing disclosure. No action is needed from you." };
  return { tone: "block", text: "The case is blocked. The newest closing disclosure could not be applied automatically and needs a person to review or re-upload it." };
}

const TOLERANCE_PLAIN = { ZERO: "No", TEN_PERCENT: "Up to 10% as a group", UNLIMITED: "Yes" };

function describeCause(cause) {
  if (!cause) return "—";
  if (cause === "loan.created") return "Loan created";
  if (cause.startsWith("evidence.received:")) return "Evidence applied";
  if (cause.startsWith("commit:")) return "Approved proposal committed";
  return cause;
}

export function feeTable(loan) {
  const { hasCd, rows } = buildFeeComparisonRows(loan);
  if (!hasCd) return h("p", { class: "empty-inline" }, "No Closing Disclosure has been applied to this loan yet. Upload one in Evidence.");
  return table({ caption: "Fee comparison", columns: [
    { label: "Fee", render: (r) => r.label },
    { label: "Section", tech: true, render: (r) => r.section },
    { label: "May it go up?", render: (r) => TOLERANCE_PLAIN[r.toleranceCategory] || titleCase(r.toleranceCategory) },
    { label: "First estimate", num: true, render: (r) => r.leMinor === null ? h("span", { class: "t-warn" }, "not disclosed") : money(r.leMinor) },
    { label: "Final", num: true, render: (r) => r.cdMinor === null ? "—" : money(r.cdMinor) },
    { label: "Change", num: true, render: (r) => {
      if (r.deltaMinor === null) return h("span", { class: "t-muted" }, "—");
      return h("span", { class: r.deltaMinor > 0 ? "t-block" : r.deltaMinor < 0 ? "t-ok" : "" }, r.deltaMinor === 0 ? "—" : signedMoney(r.deltaMinor));
    } },
  ], rows, empty: "No fee lines recorded." });
}

async function showVersion(api, loanId, version) {
  const body = h("div", {}, h("p", {}, "Loading…"));
  const p = dialog({ title: `Version ${version}`, wide: true, body, actions: [{ label: "Close", value: "close", submit: true }] });
  async function loadVersion() {
    mount(body, h("p", {}, "Loading…"));
    try {
      const v = await api.loanVersion(loanId, version);
      const s = v.snapshot;
      const disc = s.disclosures?.cd?.disclosed;
      mount(body, kv([
        ["Snapshot hash", mono(v.snapshot_hash)], ["Cause", v.cause], ["Created by", who(v.created_by)], ["Created", when(v.created_at)],
        ["Cure credit", money(s.cure_credit_minor)],
        ["CD APR", disc ? `${disc.apr_pct}%` : "—"], ["CD finance charge", disc ? money(disc.finance_charge_minor) : "—"],
        ["CD amount financed", disc ? money(disc.amount_financed_minor) : "—"],
        ["Payment destination", s.payment_destination ? `${s.payment_destination.ref} (${titleCase(s.payment_destination.verification)})` : "—"],
      ]), h("h3", { class: "mini" }, "Snapshot"), h("pre", { class: "json" }, JSON.stringify(s, null, 2)));
    } catch (err) { mount(body, errorState(err, loadVersion)); }
  }
  await loadVersion();
  await p;
}
