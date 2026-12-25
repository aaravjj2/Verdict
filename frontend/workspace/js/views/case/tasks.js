import { h, mount, money, pill, section, titleCase, when, who, mono, toast, dialog, field, kv } from "../../dom.js";
import { errorState, loading } from "../../states.js";
import { changesTable } from "./compliance.js";
import { newKey } from "../../api.js";
import { receiptButton } from "../../receipts.js";
import { showCode } from "../team.js";
import { session } from "../../session.js";

const KIND_ROLE = { INSURANCE_BINDER: "insurance_peer", TITLE_FEE_REVISION: "title_peer" };

export async function render({ api, me, loan, panel, loanId, reload, setBusy, go }) {
  mount(panel, loading("Loading counterparty tasks"));
  let tasks, directory = { counterparties: [] }, evaluation = null;
  try {
    [tasks, directory, evaluation] = await Promise.all([
      api.loanTasks(loanId),
      me.actions.includes("directory.read") ? api.directory() : Promise.resolve({ counterparties: [] }),
      loan.latest_evaluation_id ? api.evaluation(loan.latest_evaluation_id) : Promise.resolve(null)]);
  } catch (err) { mount(panel, errorState(err, () => reload())); return; }

  const canCreate = loan.allowed_actions.includes("CREATE_TASK");
  const workspace = session.data?.mode === "workspace";
  mount(panel,
    canCreate ? section("Request evidence from a counterparty", workspace ? inviteForm() : createForm()) : null,
    section("Counterparty tasks",
      h("p", { class: "hint" }, "Counterparties are simulated organizations. They see only the task and its permitted fields, never the loan file. Delivery is an in-app inbox; no email or message is sent."),
      tasks.items.length ? h("div", { class: "stack" }, [...tasks.items].reverse().map(taskCard))
        : h("p", { class: "empty-inline" }, "No counterparty tasks on this loan.")));

  /** Workspace: the request and the counterparty's one-use access code are created together. */
  function inviteForm() {
    const kind = h("select", { class: "select" }, Object.keys(KIND_ROLE).map((k) => h("option", { value: k }, titleCase(k))));
    const name = h("input", { class: "input", required: true, maxlength: "100", placeholder: "Northwind Title (simulated)" });
    const feeKey = h("input", { class: "input", value: "title_settlement_fee", maxlength: "100" });
    const feeField = field({ label: "Fee key", id: "t-fee-key", input: feeKey, hint: "The fee exactly as it appears on the current closing disclosure." });
    const btn = h("button", { class: "btn btn-primary", type: "submit" }, "Create request and access code");
    const sync = () => { feeField.hidden = kind.value !== "TITLE_FEE_REVISION"; };
    kind.addEventListener("change", sync);
    sync();
    return h("form", { class: "form-grid", onsubmit: async (e) => {
      e.preventDefault();
      btn.disabled = true;
      try {
        const r = await api.inviteCounterparty(loanId, {
          kind: kind.value, display_name: name.value.trim(), expires_in_seconds: 259200,
          fee_key: kind.value === "TITLE_FEE_REVISION" ? feeKey.value.trim() : null,
        }, newKey("cp"));
        await showCode({ invitation_code: r.invitation_code, expires_at: r.expires_at, login_subject: r.login_subject });
        toast("Request created. Send the code to the counterparty; it opens only this request.", "ok");
        name.value = "";
        reload({ quiet: true });
      } catch (err) {
        toast(err.code === "INVALID_TASK_FEE" ? "A title fee revision needs the fee key it corrects." : err.message, "block");
      } finally { btn.disabled = false; }
    } },
    field({ label: "Evidence needed", id: "t-kind", input: kind }),
    field({ label: "Counterparty name", id: "t-peer", input: name, hint: "A separate organization. They see this request and its permitted fields only." }),
    feeField,
    h("p", { class: "hint" }, "The code is shown once and expires with the request. The counterparty sets their own passphrase when they redeem it."),
    h("div", { class: "form-actions" }, btn));
  }

  function createForm() {
    const kind = h("select", { class: "select" }, Object.keys(KIND_ROLE).map((k) => h("option", { value: k }, titleCase(k))));
    const assignee = h("select", { class: "select" });
    const finding = h("select", { class: "select" });
    const instructions = h("textarea", { class: "input", rows: "2", maxlength: "500" });
    const btn = h("button", { class: "btn btn-primary", type: "submit" }, "Send scoped request");
    const sync = () => {
      const role = KIND_ROLE[kind.value];
      mount(assignee, directory.counterparties.filter((c) => c.role === role).map((c) => h("option", { value: c.principal_id }, `${c.display_name} · ${c.organization_id}`)));
      const open = (evaluation?.findings || []).filter((f) => f.status === "FAIL" || f.status === "UNKNOWN");
      mount(finding, h("option", { value: "" }, "No linked finding"), open.map((f) => h("option", {
        value: f.finding_id, selected: kind.value === "INSURANCE_BINDER" && f.rule_id === "HAZARD_INSURANCE" }, `${f.rule_id} · ${f.summary}`)));
      instructions.value = kind.value === "INSURANCE_BINDER" ? "Please provide the current hazard insurance binder status and coverage."
        : "Please confirm the corrected settlement agent fee with the reason for the change.";
    };
    kind.addEventListener("change", sync);
    sync();
    return h("form", { class: "form-grid", onsubmit: async (e) => {
      e.preventDefault();
      btn.disabled = true;
      try {
        const t = await api.createTask(loanId, { kind: kind.value, assignee_principal_id: assignee.value, finding_id: finding.value || null, instructions: instructions.value });
        toast(`Task ${t.task_id} sent to ${who(t.assignee_principal_id)} (simulated inbox).`, "ok");
        reload({ quiet: true });
      } catch (err) { toast(err.message, "block"); btn.disabled = false; }
    } },
    field({ label: "Evidence needed", id: "t-kind", input: kind }),
    field({ label: "Counterparty", id: "t-assignee", input: assignee }),
    field({ label: "Resolves finding", id: "t-finding", input: finding }),
    field({ label: "Instructions", id: "t-instr", input: instructions, hint: "Plain text. The counterparty sees this and the permitted fields only." }),
    h("div", { class: "form-actions" }, btn));
  }

  function taskCard(t) {
    const validatedFee = t.kind === "TITLE_FEE_REVISION" && t.submissions.some((s) => s.state === "VALIDATED");
    return h("article", { class: "task" },
      h("header", { class: "proposal-head" },
        h("div", {}, h("h3", {}, titleCase(t.kind)), h("p", { class: "hint" }, mono(t.task_id), " · to ", who(t.assignee_principal_id))),
        pill(t.state)),
      kv([["Permitted fields", t.permitted_fields.join(", ")], ["Finding", t.finding_id || "—"], ["Created", `${when(t.created_at)} by ${who(t.created_by)}`],
        ["Expires", when(t.expires_at)], ["Bound to version", `v${t.expected_version}`], ["Instructions", t.instructions || "—"]]),
      t.submissions.length ? h("div", { class: "subs" }, h("h4", { class: "mini" }, "Submissions"), t.submissions.map((s) => h("div", { class: "sub-card" },
        h("p", {}, pill(s.state), " ", mono(s.submission_id), " · ", when(s.created_at), " · by ", who(s.submitted_by),
          s.applied_version ? ` · evidence applied at v${s.applied_version}` : "", s.reasons?.length ? ` · ${s.reasons.join(", ")}` : ""),
        h("pre", { class: "json" }, JSON.stringify(s.fields, null, 2)),
        h("p", { class: "hint" }, "Recorded as untrusted counterparty evidence. It did not change committed loan values."),
        h("div", { class: "form-actions" }, receiptButton(api, t.task_id, s.submission_id, "Server receipt"))))) : null,
      validatedFee && me.actions.includes("proposal.create") ? h("button", { class: "btn", onclick: () => proposeFee() }, "Propose CD fee correction from this evidence") : null);
  }

  async function proposeFee() {
    setBusy(true);
    let preview;
    try { preview = await api.correctionPreview(loanId); } catch (err) { setBusy(false); toast(err.code === "EVALUATION_REQUIRED" || err.code === "EVALUATION_STALE" ? "Waiting for re-evaluation of the new evidence. Try again in a moment." : err.message, "warn"); return; }
    const ops = preview.suggested_ops.filter((o) => o.op === "set_fee_amount");
    if (!ops.length) { setBusy(false); toast("No fee change to propose: the Closing Disclosure already matches this evidence, or an approver declined the amount.", "info"); return; }
    const changes = (preview.policy_preview?.changes || []).filter((c) => c.path.includes(".fees."));
    const c = await dialog({ title: "CD fee correction", wide: true, body: h("div", {},
      h("p", {}, "Derived from validated counterparty evidence. Bound to version ", String(preview.expected_version), "."),
      changesTable(changes.length ? changes : ops.map((o) => ({ path: `disclosures.cd.fees.${o.fee_key}.amount_minor`, after: o.amount_minor })))),
    actions: [{ label: "Cancel", value: "cancel" }, { label: "Submit for approval", value: "go", tone: "primary", submit: true }] });
    setBusy(false);
    if (c !== "go") return;
    try {
      await api.propose(loanId, { action_type: "CORRECTION", expected_version: preview.expected_version, ops, reason: "Title fee revision from counterparty evidence" }, newKey("fee"));
      toast("Fee correction proposal is pending review.", "ok");
      go(`#/loans/${loanId}/proposals`);
    } catch (err) { toast(err.code === "POLICY_DENIED" ? `Blocked: ${(err.details.reasons || []).join(", ")}` : err.message, "block"); }
  }
}