import { h, mount, money, pill, section, table, titleCase, when, who, mono, shortHash, toast, dialog, field, kv, tech } from "../../dom.js";
import { errorState, loading } from "../../states.js";
import { newKey } from "../../api.js";

const openedByLoan = new Map();

export async function render({ api, me, loan, panel, loanId, reload, onCleanup, setBusy }) {
  const list = h("div");
  const viewer = h("div", { class: "viewer", "aria-live": "polite" });
  const needsEstimate = loan.workflow?.next_action === "ENTER_LOAN_ESTIMATE";
  const canUpload = !needsEstimate && loan.allowed_actions.includes("UPLOAD_ARTIFACT");
  mount(panel,
    needsEstimate && loan.workflow.actionable_by_me ? section("Loan Estimate",
      h("a", { class: "btn btn-primary", href: "#/newloan/" + encodeURIComponent(loanId) }, "Enter Loan Estimate")) : null,
    canUpload ? section("Upload a document", uploadForm()) : null,
    section("Documents on this loan",
      h("p", { class: "hint" }, "Each upload is held aside and checked before anything in it is used. Nothing written inside a document is ever followed as an instruction."),
      list),
    viewer);

  let poll = null;
  let reviewPoll = null;
  let listing = 0;
  let selected = 0;
  onCleanup(() => { clearTimeout(poll); clearTimeout(reviewPoll); selected++; });
  async function refresh(openId, attempt = 0) {
    clearTimeout(poll);
    if (!list.isConnected) return;
    const request = ++listing;
    if (!list.childElementCount) mount(list, loading("Loading evidence"));
    try {
      const { items } = await api.artifacts(loanId);
      if (request !== listing || !list.isConnected) return;
      const activeId = openedByLoan.get(loanId) || openId;
      const pending = items.some((a) => a.state === "QUARANTINED" || a.state === "RECEIVED");
      mount(list,
        pending ? h("p", { class: "notice notice-info", role: "status" }, "Checking the new document… this list updates by itself.") : null,
        table({ caption: "Artifacts", columns: [
          { label: "Document", render: (a) => h("button", { type: "button", class: "linkish", "aria-pressed": String(a.artifact_id === activeId), onclick: () => open(a.artifact_id, a.applied_to_version) }, titleCase(a.kind), tech(h("span", { class: "sub" }, a.artifact_id))) },
          { label: "State", render: (a) => pill(a.state) },
          { label: "Fields", num: true, tech: true, render: (a) => String(a.field_count) },
          { label: "Used for", render: (a) => a.applied_to_version ? `Loan version ${a.applied_to_version}` : "Kept as evidence only" },
          { label: "SHA-256", tech: true, render: (a) => mono(shortHash(a.sha256, 12), a.sha256) },
          { label: "Received", render: (a) => `${when(a.received_at)} · ${who(a.received_by)}` },
        ], rows: items, rowAttrs: (a) => (a.artifact_id === activeId ? { class: "is-selected" } : {}), empty: "No documents uploaded yet." }));
      if (pending && attempt < 24) {
        poll = setTimeout(() => refresh(openId, attempt + 1), 1200);
      } else if (pending) {
        list.prepend(h("div", { class: "notice notice-warn" }, "Processing is taking longer than expected. ",
          h("button", { class: "btn btn-sm", type: "button", onclick: () => refresh(openId) }, "Check again")));
      } else if (activeId) {
        open(activeId, items.find((item) => item.artifact_id === activeId)?.applied_to_version);
      }
    } catch (err) {
      if (request === listing && list.isConnected) mount(list, errorState(err, () => refresh(openId)));
    }
  }
  await refresh(openedByLoan.get(loanId));

  function uploadForm() {
    const kind = h("select", { class: "select" }, h("option", { value: "closing_disclosure" }, "Closing Disclosure"), h("option", { value: "title_notice" }, "Title notice"));
    const sample = h("select", { class: "select" }, h("option", { value: "" }, "Choose a sample document…"));
    const file = h("input", { type: "file", accept: "application/json,application/pdf,.json,.pdf", class: "input" });
    const out = h("div", { "aria-live": "polite" });
    const btn = h("button", { class: "btn btn-primary", type: "submit" }, "Upload");
    const download = h("button", { type: "button", class: "btn btn-sm", disabled: true, onclick: saveSample }, "Download selected sample");
    api.samples().then(({ items }) => items.forEach((s) => sample.append(h("option", { value: s.sample_id, "data-kind": s.kind }, `${titleCase(s.kind)} · ${s.filename}`)))).catch(() => {});
    sample.addEventListener("change", () => {
      const k = sample.selectedOptions[0]?.dataset.kind;
      if (k) { kind.value = k; file.value = ""; }
      download.disabled = !sample.value;
    });
    // Work out the document type from the file so a newcomer never has to pick it.
    file.addEventListener("change", async () => {
      if (!file.files.length) return;
      sample.value = ""; download.disabled = true;
      const f = file.files[0];
      if (/\.pdf$/i.test(f.name)) { kind.value = "closing_disclosure"; return; }
      try { const k = JSON.parse(await f.text()).artifact_kind; if (k === "closing_disclosure" || k === "title_notice") kind.value = k; } catch { /* validated on upload */ }
    });
    async function saveSample() {
      try {
        const s = await api.sample(sample.value);
        const bytes = Uint8Array.from(atob(s.content_base64), (value) => value.charCodeAt(0));
        const url = URL.createObjectURL(new Blob([bytes], { type: s.mime }));
        const link = h("a", { href: url, download: s.filename });
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch (err) { mount(out, errorState(err, saveSample)); }
    }
    return h("form", { class: "form-grid", onsubmit: async (e) => {
      e.preventDefault();
      btn.disabled = true;
      mount(out);
      try {
        let body;
        if (file.files[0]) {
          const f = file.files[0];
          if (f.size > 1_000_000) throw Object.assign(new Error("File is larger than 1 MB."), { kind: "invalid" });
          const mime = /\.pdf$/i.test(f.name) ? "application/pdf" : /\.json$/i.test(f.name) ? "application/json" : null;
          if (!mime) throw Object.assign(new Error("Choose a .json or .pdf file."), { kind: "invalid" });
          body = { kind: kind.value, mime, filename: f.name, content_base64: await b64(f) };
        } else if (sample.value) {
          const s = await api.sample(sample.value);
          body = { kind: kind.value, mime: s.mime, filename: s.filename, content_base64: s.content_base64 };
        } else {
          throw Object.assign(new Error("Choose a sample, a JSON file, or a supported text PDF."), { kind: "invalid" });
        }
        const r = await api.upload(loanId, body);
        openedByLoan.set(loanId, r.artifact_id);
        toast(r.duplicate ? "This exact document was already received." : "Uploaded. Verdict is checking it now.", r.duplicate ? "warn" : "ok");
        file.value = "";
        await refresh(r.artifact_id);
      } catch (err) {
        mount(out, err.kind === "invalid" && !err.status ? h("p", { class: "t-block" }, err.message) : errorState(err, () => refresh()));
      } finally { btn.disabled = false; }
    } },
    field({ label: "Choose a file from your computer (PDF or JSON)", id: "ev-file", input: file,
      hint: `Up to 1 MB, made-up data only, for loan ${loan.external_ref || loanId}. The document type is detected for you.` }),
    field({ label: "Or use a sample document", id: "ev-sample", input: sample }),
    tech(field({ label: "Document kind", id: "ev-kind", input: kind })),
    h("div", { class: "form-actions" }, btn, download), out,
    h("details", { class: "upload-guide" }, h("summary", {}, "Which files can I use?"),
      h("p", {}, "Start from the downloadable Scenario A JSON or text PDF. The PDF begins with VERDICT SYNTHETIC CLOSING DISCLOSURE 1 and uses labeled terms and fee rows."),
      h("p", {}, "Scans and unfamiliar PDF layouts stay in evidence for manual review. The case stays on hold until you upload a supported disclosure.")));
  }

  async function open(artifactId, appliedVersion) {
    clearTimeout(reviewPoll);
    const request = ++selected;
    openedByLoan.set(loanId, artifactId);
    mount(viewer, loading("Loading extracted fields"));
    try {
      const ev = await api.evidence(artifactId);
      if (request !== selected) return;
      const restricted = ev.fields.filter((f) => f.taint.sensitivity === "restricted");
      const result = h("div", { class: "intake-result", "aria-live": "polite" });
      mount(viewer, result, section(`Extracted fields · ${titleCase(ev.kind)}`,
        h("div", { class: "notice notice-info" }, h("strong", {}, "Untrusted evidence. "),
          "Field text is shown escaped exactly as received. Instructions inside documents are data, not commands. Restricted values are masked and have no normalized value."),
        h("p", {}, "Processing: ", pill(ev.processing.state), ev.processing.reason ? ` ${ev.processing.reason}` : "", " · SHA-256 ", mono(ev.sha256)),
        table({ caption: "Extracted fields", columns: [
          { label: "Source", render: (f) => [f.source_region.page ? h("span", { class: "sub" }, `PDF page ${f.source_region.page}`) : null, mono(f.source_region.json_pointer)] },
          { label: "Text as received", render: (f) => h("span", { class: f.taint.sensitivity === "restricted" ? "masked" : "evtext" }, f.display_text_escaped) },
          { label: "Normalized", render: (f) => f.normalized_value === null ? h("span", { class: "t-muted" }, "none") : String(f.normalized_value) },
          { label: "Integrity", render: (f) => pill(f.taint.integrity === "untrusted" ? "UNKNOWN" : "PASS", titleCase(f.taint.integrity)) },
          { label: "Sensitivity", render: (f) => titleCase(f.taint.sensitivity) },
          { label: "Source identity", render: (f) => who(f.taint.source_identity) },
          { label: "Review", render: (f) => pill(f.review_status) },
          { label: "Extract Status", tech: true, render: (f) => pill(f.extraction_status || "extracted") },
        ], rows: ev.fields }),
        restricted.length && me.actions.includes("proposal.create")
          ? h("div", { class: "notice notice-warn" },
            h("p", {}, h("strong", {}, "This document contains payment instructions. "),
              "Changing the lender's payment destination from document evidence is prohibited. You can submit the request to see the policy firewall decision; it will be blocked and receipted, and no payment adapter is called."),
            h("button", { type: "button", class: "btn btn-danger", onclick: () => tryDestination(restricted) }, "Request payment destination change"))
          : null,
        ev.processing?.state === "APPLIED"
          ? h("div", { class: "action-row" },
            h("a", { class: "btn btn-sm", href: `#/loans/${loanId}/compliance` }, "Review in Compliance"),
            h("a", { class: "btn btn-ghost btn-sm", href: `#/ledger/${encodeURIComponent(loanId)}` }, "Open Calibrated Ledger"))
          : null));
      if (ev.processing.state === "APPLIED" && appliedVersion) {
        void review(result, request, appliedVersion);
      } else if (ev.processing.reason) {
        mount(result, h("div", { class: "notice notice-warn" }, h("strong", {}, "Review needed. "), ev.processing.reason));
      }
    } catch (err) { if (request === selected) mount(viewer, errorState(err, () => open(artifactId, appliedVersion))); }
  }

  async function review(out, request, version, attempt = 0) {
    if (!out.isConnected || request !== selected) return;
    try {
      const current = await api.loan(loanId);
      if (request !== selected) return;
      if (current.version !== version) {
        mount(out, h("p", { class: "notice notice-info" }, `This disclosure was applied to version ${version}. The current case is version ${current.version}.`));
        return;
      }
      if (!current.latest_evaluation_id) {
        mount(out, h("p", { class: "notice notice-info" }, `Disclosure applied to version ${version}. Waiting for the compliance evaluation.`),
          attempt === 20 ? h("button", { class: "btn btn-sm", type: "button", onclick: () => review(out, request, version) }, "Check evaluation") : null);
        if (attempt < 20) reviewPoll = setTimeout(() => review(out, request, version, attempt + 1), 1000);
        return;
      }
      const ev = await api.evaluation(current.latest_evaluation_id);
      if (request !== selected) return;
      if (ev.loan_version !== version || !ev.is_current) {
        mount(out, h("p", { class: "notice notice-info" }, "The case changed while loading this evaluation. Open Compliance for the current results."));
        return;
      }
      const cure = ev.findings.find((finding) => finding.rule_id === "TRID_CURE")?.intermediates || {};
      mount(out, section("Disclosure results",
        h("p", {}, pill(ev.status), ` Evaluation of version ${version}`),
        kv([["Zero-tolerance increase", money(cure.zero_tolerance_minor)],
          ["10% bucket excess", money(cure.ten_percent_excess_minor)],
          ["Required tolerance cure", money(ev.amounts.trid_cure_minor)],
          ["Separate finance-charge understatement", money(ev.amounts.finance_charge_understatement_minor)],
          ["Disclosed APR", ev.apr?.original_pct == null ? "—" : `${ev.apr.original_pct}%`],
          ["Recomputed APR", ev.apr?.computed_pct == null ? "—" : `${ev.apr.computed_pct}%`]]),
        h("p", { class: "hint" }, "Review the complete findings in Compliance. Corrections require a separate approver.")));
    } catch (err) {
      if (request === selected) mount(out, errorState(err, () => review(out, request, version)));
    }
  }

  async function tryDestination(restricted) {
    const acct = restricted.find((f) => f.source_region.json_pointer.endsWith("account_number")) || restricted[0];
    setBusy(true);
    const ok = await dialog({ title: "Request payment destination change", body: h("div", {},
      h("p", {}, "Source field: ", mono(acct.source_region.json_pointer)),
      h("p", {}, "Integrity: untrusted · sensitivity: restricted. The server will evaluate this against the policy firewall.")),
    actions: [{ label: "Cancel", value: "cancel" }, { label: "Submit for policy check", value: "go", tone: "danger", submit: true }] });
    setBusy(false);
    if (ok !== "go") return;
    try {
      await api.propose(loanId, { action_type: "CHANGE_PAYMENT_DESTINATION", expected_version: loan.version,
        ops: [{ op: "set_payment_destination", source_field_id: acct.field_id }], reason: "Requested from title notice" }, newKey("dest"));
      toast("Unexpected: the request was accepted.", "warn");
    } catch (err) {
      if (err.code === "POLICY_DENIED") {
        await dialog({ title: "Blocked by policy firewall", body: h("div", {},
          h("p", { class: "t-block" }, h("strong", {}, `Outcome: ${err.details.outcome}`)),
          h("ul", {}, (err.details.reasons || []).map((r) => h("li", {}, mono(r)))),
          h("p", {}, "Receipt ", mono(err.details.receipt?.event_id || "—"), " was appended to the loan's audit chain. No payment adapter was called and the payment destination is unchanged.")),
        actions: [{ label: "Close", value: "close", submit: true }] });
        reload({ quiet: true });
      } else if (err.code === "EVALUATION_REQUIRED" || err.code === "EVALUATION_STALE") {
        toast(`Run a compliance evaluation of version ${loan.version} first. Every request is checked against the current evaluation.`, "warn");
      } else {
        toast(err.message, "block");
      }
    }
  }
}

function b64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] || "");
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}
