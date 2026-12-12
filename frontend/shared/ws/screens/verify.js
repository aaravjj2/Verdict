/* Verdict Verify — consumer-facing document verification workflow.
 *
 * Guides a user (not a closer, approver or administrator) through uploading,
 * extracting, reviewing, comparing and resolving Loan Estimate / Closing
 * Disclosure documents. All financial values come from the server's
 * deterministic extraction and evaluation; the browser never computes them.
 *
 * All state is server-backed: the browser holds only transient UI state and
 * fetches/persists domain data through the API.
 *
 * Steps:
 *   1. Create case + upload Loan Estimate
 *   2. Review extracted terms
 *   3. Confirm or correct fields
 *   4. Upload second document
 *   5. Compare documents
 *   6. Review financial differences
 *   7. Questions for lender
 *   8. Save discrepancies
 *   9. Upload revised document
 */

import { api, esc, me, money, paint, percent, signedMoney, titleCase, toast, errorNotice, toBase64, wireRetry } from "../core.js";
import { disclosureRows } from "./disclosure-studio.js";
import { revisionMovement } from "./revision-comparison.js";
import { openEvidenceInspector } from "../evidence-inspector.js";

const STEPS = [
  { id: "1", label: "Upload Loan Estimate", title: "Step 1 · Upload your Loan Estimate" },
  { id: "2", label: "Review extracted terms", title: "Step 2 · Review the extracted terms" },
  { id: "3", label: "Confirm fields", title: "Step 3 · Confirm or correct fields" },
  { id: "4", label: "Upload second document", title: "Step 4 · Upload a document to compare" },
  { id: "5", label: "Compare documents", title: "Step 5 · Compare the two documents" },
  { id: "6", label: "Review differences", title: "Step 6 · Review financial differences" },
  { id: "7", label: "Questions for lender", title: "Step 7 · Questions for your lender" },
  { id: "8", label: "Save discrepancies", title: "Step 8 · Save unresolved discrepancies" },
  { id: "9", label: "Upload revised document", title: "Step 9 · Upload a revised document" },
];

const stepIndex = (id) => STEPS.findIndex((s) => s.id === id);

const newVerification = () => ({
  step: "1",
  loanId: null,
  doc1ArtifactId: null,
  doc2ArtifactId: null,
  doc2Kind: null,
  revisedDocument: null,
  doc1Fields: null,
  comparison: null,
  revisedComparison: null,
  questions: null,
  discrepancies: [],
});

let state = newVerification();

function resumeKey() {
  const { tenant_id, principal_id } = me();
  return tenant_id && principal_id ? `verdict.verify.resume.v1.${tenant_id}.${principal_id}` : "";
}

function savedComparison(key) {
  if (!key) return null;
  try {
    const saved = JSON.parse(sessionStorage.getItem(key));
    if (/^loan-[a-z0-9-]+$/i.test(saved?.loanId) && /^art-[a-z0-9-]+$/i.test(saved?.doc1ArtifactId)
        && /^art-[a-z0-9-]+$/i.test(saved?.doc2ArtifactId) && saved.doc1ArtifactId !== saved.doc2ArtifactId) {
      return saved;
    }
  } catch {}
  return null;
}

function rememberComparison(comparison) {
  const key = resumeKey();
  if (!key) return;
  try {
    if (comparison) {
      const { loanId, doc1ArtifactId, doc2ArtifactId } = comparison;
      if (doc1ArtifactId === doc2ArtifactId) return;
      sessionStorage.setItem(key, JSON.stringify({ loanId, doc1ArtifactId, doc2ArtifactId }));
    } else {
      sessionStorage.removeItem(key);
    }
  } catch {}
}

const stepNode = (id) => {
  const idx = stepIndex(id);
  return STEPS[idx];
};

const progressPct = () => Math.round(((stepIndex(state.step) + 1) / STEPS.length) * 100);

const pointerOf = (f) => f.source_region?.json_pointer || "";

const displayValue = (v, pointer) => {
  if (v == null) return '<span class="quiet">Missing</span>';
  if (pointer.endsWith("_minor") && Number.isSafeInteger(v)) return money(v);
  if (pointer.endsWith("_pct")) return esc(percent(v));
  return esc(String(v));
};

const fieldLabel = (pointer) => pointer === "/apr_pct" ? "APR" : pointer.split("/").filter(Boolean)
  .map((part) => titleCase(part.replace(/_(minor|pct)$/, ""))).join(" · ");

function correctionValue(value, pointer) {
  if (!value) throw new Error("Enter the corrected value.");
  if (!pointer.endsWith("_minor")) return value;
  if (!/^[+-]?\$?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(value)) {
    throw new Error("Enter a dollar amount with no more than two decimal places.");
  }
  const [whole, decimal = ""] = value.replace(/[$,]/g, "").split(".");
  const minor = Number(whole + decimal.padEnd(2, "0"));
  if (!Number.isSafeInteger(minor)) throw new Error("Enter a dollar amount in the supported range.");
  return minor;
}

const extracted = (artifact) => artifact.state === "APPLIED" || artifact.state === "EVIDENCE_ONLY";
const sameComparison = (comparison, loanId, firstId, secondId) => comparison.loan_id === loanId
  && comparison.artifact1 === firstId && comparison.artifact2 === secondId;

async function resumeComparison(saved, key, button) {
  const previous = state;
  const { loanId, doc1ArtifactId, doc2ArtifactId } = saved;
  const feedback = document.getElementById("verify-resume-error");
  feedback.textContent = "";
  button.disabled = true;
  try {
    const [loan, inventory] = await Promise.all([api.loan(loanId), api.artifacts(loanId)]);
    const first = inventory.items.find((item) => item.artifact_id === doc1ArtifactId);
    const second = inventory.items.find((item) => item.artifact_id === doc2ArtifactId);
    if (loan.loan_id !== loanId || first?.kind !== "loan_estimate"
        || !["loan_estimate", "closing_disclosure"].includes(second?.kind)
        || !first.field_count || !second.field_count || !extracted(first) || !extracted(second)) {
      throw new Error("Comparison artifacts are unavailable");
    }
    const [comparison, outcome, source] = await Promise.all([
      api.compareDocuments(loanId, doc1ArtifactId, doc2ArtifactId),
      api.getFinancialOutcome(loanId),
      api.evidence(doc2ArtifactId),
    ]);
    if (!button.isConnected || previous !== state || resumeKey() !== key) return;
    const documentsMatch = sameComparison(comparison, loanId, doc1ArtifactId, doc2ArtifactId)
      && source.loan_id === loanId && source.artifact_id === doc2ArtifactId;
    if (!documentsMatch) throw new Error("Comparison does not match the selected case");
    const fields = new Map(source.fields
      .filter((field) => !["restricted", "npi"].includes(field.taint?.sensitivity))
      .map((field) => [field.field_id, pointerOf(field)]));
    const questions = new Map(outcome.questions.map((question) => [question.question_id, question]));
    const discrepancies = outcome.discrepancies.flatMap((discrepancy) => {
      const pointer = fields.get(discrepancy.field_id);
      const question = questions.get(discrepancy.question_id);
      if (discrepancy.artifact_id !== doc2ArtifactId || !pointer || !question) return [];
      const value = (stored) => pointer.endsWith("_minor") && /^-?\d+$/.test(stored) && Number.isSafeInteger(Number(stored))
        ? Number(stored) : stored;
      return [{ question: { ...question, discrepancy }, change: {
        json_pointer: pointer, before: value(discrepancy.original_value), after: value(discrepancy.revised_value),
      } }];
    });
    state = { ...newVerification(), step: "5", loanId, doc1ArtifactId, doc2ArtifactId,
      doc2Kind: second.kind, comparison, discrepancies };
    await render();
  } catch {
    if (feedback.isConnected) feedback.textContent = "The previous comparison could not be reopened. You can retry or create a case.";
  } finally {
    button.disabled = false;
  }
}

// A Verify error keeps a working retry: the notice's button re-renders the step after paint.
function retryNotice(error) {
  queueMicrotask(() => wireRetry(() => render()));
  return errorNotice(error, { retry: "Try again" });
}

const paintPage = (bodyHtml) => {
  // A slow request must never repaint Verify over another screen the person moved to.
  if (!location.hash.startsWith("#/verify")) return;
  const pct = progressPct();
  const current = STEPS.find((s) => s.id === state.step);
  paint(`
    <div class="page verify">
      <header class="i-head">
        <div class="i-head__copy">
          <p class="kicker">Verdict Verify</p>
          <h1>${esc(current.title)}</h1>
          <p class="lede">Step ${stepIndex(state.step) + 1} of ${STEPS.length} &middot; ${esc(current.label)}</p>
        </div>
        <div class="i-head__act">
          <div class="progress" style="--p:${pct}%">
            <div class="progress__track"><div class="progress__fill"></div></div>
            <span class="progress__label">${pct}%</span>
          </div>
        </div>
      </header>
      <nav class="verify__steps">
        ${STEPS.map((s, i) => {
          const done = stepIndex(s.id) < stepIndex(state.step);
          const active = s.id === state.step;
          const upcoming = stepIndex(s.id) > stepIndex(state.step);
          return `<button class="step ${done ? "step--done" : ""} ${active ? "step--active" : ""} ${upcoming ? "step--upcoming" : ""}" data-step="${esc(s.id)}" ${!active || upcoming ? "disabled" : ""}>
            <span class="step__num">${String(i + 1)}</span><span class="step__lbl">${esc(s.label)}</span>
          </button>`;
        }).join("")}
      </nav>
      <main class="verify__body">${bodyHtml}</main>
    </div>
  `);
  wireStepButtons();
};

const wireStepButtons = () => {
  document.querySelectorAll(".step").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.step;
      const idx = stepIndex(id);
      const cur = stepIndex(state.step);
      if (idx <= cur) {
        state.step = id;
        render();
      }
    });
  });
};

export async function viewVerify(stepParam) {
  if (stepParam) state.step = stepParam;
  render();
}

async function render() {
  if (!location.hash.startsWith("#/verify")) return;
  switch (state.step) {
    case "1": await renderStep1(); break;
    case "2": await renderStep2(); break;
    case "3": await renderStep3(); break;
    case "4": await renderStep4(); break;
    case "5": await renderStep5(); break;
    case "6": await renderStep6(); break;
    case "7": await renderStep7(); break;
    case "8": await renderStep8(); break;
    case "9": await renderStep9(); break;
  }
}

/* ── Step 1: Create case + upload Loan Estimate ─────────────────────────── */

async function uploadDisclosure(button, file, kind, complete) {
  const active = state;
  const current = () => state === active && button.isConnected && location.hash.startsWith("#/verify");
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  button.after(status);
  button.disabled = true;
  status.textContent = `Uploading ${file.name}…`;
  let artifact;
  try {
    artifact = await api.uploadArtifact(active.loanId, {
      kind, mime:"application/pdf", filename:file.name, content_base64:toBase64(await file.arrayBuffer()),
    });
  } catch (error) {
    if (current()) paint(retryNotice(error));
    return;
  }
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "btn";
  retry.textContent = "Check uploaded PDF again";
  status.after(retry);
  retry.onclick = check;
  async function check() {
    retry.hidden = true;
    status.textContent = "Upload received. Reading disclosure fields…";
    for (let i = 0; i < 30 && current(); i++) {
      await new Promise(resolve => setTimeout(resolve, 600));
      if (!current()) return;
      const arts = await api.artifacts(active.loanId).catch(() => null);
      if (!current()) return;
      if (!arts) break;
      const art = arts.items.find(row => row.artifact_id === artifact.artifact_id);
      if (!art || (!extracted(art) && art.state !== "REJECTED")) continue;
      if (!extracted(art) || !art.field_count || art.kind !== kind) {
        toast(art.reason || "Check the document type and use a readable disclosure PDF.", "bad");
        return render();
      }
      return complete(art);
    }
    status.textContent = "Processing has not been confirmed. Check again without uploading another copy.";
    retry.hidden = false;
  }
  await check();
}

async function renderStep1() {
  const key = resumeKey();
  const resume = savedComparison(key);
  paintPage(`
    <section class="panel verify__panel">
      <div class="panel__head"><h2>1. Create your case</h2><span>Start by creating a case and uploading your Loan Estimate.</span></div>
      <div class="panel__body">
        <p class="quiet">Use synthetic documents in this workspace. Create a case to compare what the documents say and prepare questions for your lender.</p>
        ${resume ? `<p><button class="btn" id="verify-resume" type="button">Resume previous comparison</button></p>
          <p id="verify-resume-error" role="alert"></p>` : ""}
        <form class="form-grid" id="verify-step1-form" novalidate>
          ${fieldRow("loan-ref", "Case reference", "SYN-VERIFY-" + Math.floor(Math.random() * 90000) + 1000, "Use synthetic documents only. Case setup uses example terms. The comparison below uses the uploaded documents.")}
          <div class="form-actions">
            <button class="btn btn-primary" id="verify-create-loan" type="button">Create case</button>
          </div>
        </form>
      </div>
    </section>
    ${state.loanId ? `
    <section class="panel verify__panel verify__panel--highlight">
      <div class="panel__head"><h2>2. Upload your Loan Estimate</h2><span>Upload a digitally generated, selectable-text Loan Estimate PDF.</span></div>
      <div class="panel__body">
        <form class="form-grid" id="verify-upload-le" novalidate>
          ${fieldRow("le-file", "Loan Estimate PDF", "", "Select a .pdf file (max 1 MB). Scanned documents are not supported.", "file")}
          <div class="form-actions">
            <button class="btn btn-primary" id="verify-upload-le-btn" type="button">Upload Loan Estimate</button>
          </div>
        </form>
        <p class="quiet quiet--small">Supported: digitally generated Loan Estimate PDFs with selectable text. Scans and image-only PDFs are not supported.</p>
      </div>
    </section>
    ` : ""}
  `);

  document.getElementById("verify-resume")?.addEventListener("click", (event) => resumeComparison(resume, key, event.currentTarget));
  document.getElementById("verify-create-loan")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    if (button.disabled) return;
    button.disabled = true;
    const ref = document.getElementById("loan-ref").value.trim();
    if (!ref || !ref.startsWith("SYN-")) {
      toast("Reference must begin with SYN-", "bad");
      button.disabled = false;
      return;
    }
    try {
      const result = await api.createLoan({
        external_ref: ref,
        terms: {
          closing_date: new Date(Date.now() + 45 * 86400000).toISOString().slice(0, 10),
          principal_minor: 40000000,
          note_rate_pct: "6.500",
          payment_minor: 252853,
          term_months: 360,
        },
      });
      state = { ...newVerification(), loanId: result.loan_id };
      rememberComparison(null);
      toast("Case created: " + esc(ref), "ok");
      render();
    } catch (error) {
      paint(retryNotice(error));
    }
  });

  document.getElementById("verify-upload-le-btn")?.addEventListener("click", async () => {
    const input = document.getElementById("le-file");
    if (!input.files.length) { toast("Choose a PDF file first", "bad"); return; }
    const file = input.files[0];
    if (file.size > 1_000_000) { toast("File is larger than 1 MB", "bad"); return; }
    if (!/\.pdf$/i.test(file.name)) { toast("Choose a .pdf file", "bad"); return; }

    await uploadDisclosure(event.currentTarget, file, "loan_estimate", art => {
      state.doc1ArtifactId = art.artifact_id;
      state.doc1Fields = null;
      state.doc1ViewUrl = null;
      state.step = "2";
      return render();
    });
  });
}

/* ── Step 2: Review extracted terms ─────────────────────────────────────── */

async function renderStep2() {
  if (!state.doc1ArtifactId) {
    state.step = "1";
    render();
    return;
  }

  if (!state.doc1Fields) {
    try {
      const ev = await api.evidence(state.doc1ArtifactId);
      state.doc1Fields = ev.fields;
      state.doc1ViewUrl = ev.view_url;
    } catch (error) {
      paint(retryNotice(error));
      return;
    }
  }

  const scalarFields = state.doc1Fields.filter((f) =>
    !pointerOf(f).startsWith("/loan_estimate/fees/")
  );
  const feeFields = state.doc1Fields.filter((f) =>
    pointerOf(f).startsWith("/loan_estimate/fees/")
  );

  paintPage(`
    <section class="panel verify__panel">
      <div class="panel__head"><h2>Review extracted terms</h2><span>These values were extracted from your Loan Estimate. Review them carefully against the source document.</span></div>
      <div class="panel__body">
        ${state.doc1ViewUrl ? `
        <p class="quiet quiet--small"><a href="${esc(state.doc1ViewUrl)}" target="_blank" rel="noopener">View source document</a> &middot; extracted values are shown exactly as received from the server.</p>
        ` : ""}
        <table class="verify__table">
          <caption>Loan terms</caption>
          ${scalarFields.map((f) => `
            <tr>
              <td class="verify__label" title="${esc(pointerOf(f))}">${esc(fieldLabel(pointerOf(f)))}</td>
              <td class="verify__value">${displayValue(f.normalized_value, pointerOf(f))}</td>
              <td class="verify__status"><span class="pill pill--${f.extraction_status}">${esc(f.extraction_status)}</span></td>
            </tr>
          `).join("")}
        </table>
        ${feeFields.length ? `
        <table class="verify__table">
          <caption>Fees</caption>
          <thead><tr><th>Fee</th><th>Section</th><th>Amount</th><th>Status</th></tr></thead>
          <tbody>
          ${feeFields.filter((f) => pointerOf(f).endsWith("/amount_minor")).map((f) => {
            const pointer = pointerOf(f);
            const idx = pointer.split("/")[3];
            const labelField = state.doc1Fields.find((x) => pointerOf(x) === `/loan_estimate/fees/${idx}/label`);
            const amountField = state.doc1Fields.find((x) => pointerOf(x) === `/loan_estimate/fees/${idx}/amount_minor`);
            return `
              <tr>
                <td>${esc(labelField?.normalized_value || pointer.split("/").pop())}</td>
                <td class="quiet">${esc(state.doc1Fields.find((x) => pointerOf(x) === `/loan_estimate/fees/${idx}/section`)?.normalized_value || "&mdash;")}</td>
                <td>${displayValue(amountField?.normalized_value, pointer)}</td>
                <td><span class="pill pill--${amountField?.extraction_status}">${esc(amountField?.extraction_status || "&mdash;")}</span></td>
              </tr>
            `;
          }).join("")}
          </tbody>
        </table>
        ` : ""}
      </div>
    </section>
    <div class="form-actions">
      <button class="btn btn-primary" id="verify-continue-step2" type="button">Continue to confirm fields</button>
    </div>
  `);

  document.getElementById("verify-continue-step2")?.addEventListener("click", () => {
    state.step = "3";
    render();
  });
}

/* ── Step 3: Confirm fields ─────────────────────────────────────────────── */

async function renderStep3() {
  if (!state.doc1Fields) {
    try {
      const ev = await api.evidence(state.doc1ArtifactId);
      state.doc1Fields = ev.fields;
    } catch (error) {
      paint(retryNotice(error));
      return;
    }
  }

  const needsAttention = state.doc1Fields.filter((f) =>
    ["ambiguous", "missing", "conflicting"].includes(f.extraction_status)
      || ["confirmed", "corrected"].includes(f.review_status)
  );

  paintPage(`
    <section class="panel verify__panel">
      <div class="panel__head"><h2>Confirm or correct fields</h2><span>Review fields that need attention. You can confirm a value as-is or provide a corrected value.</span></div>
      <div class="panel__body">
        ${needsAttention.length ? `
        <form class="form-grid" id="verify-resolve-form" novalidate>
          ${needsAttention.map((f) => `
              <div class="panel verify__panel--small">
                <div class="panel__body">
                  <p class="verify__field-label" title="${esc(pointerOf(f))}">${esc(fieldLabel(pointerOf(f)))}</p>
                  <p class="quiet quiet--small">Raw text: ${f.display_text_escaped || "&mdash;"}</p>
                  <p class="quiet quiet--small">Current value: <strong>${displayValue(f.normalized_value, pointerOf(f))}</strong></p>
                  <p class="quiet quiet--small">Extraction: ${esc(titleCase(f.extraction_status))} · Review: ${esc(titleCase(f.review_status))}</p>
                  <label class="field">
                    <span>${pointerOf(f).endsWith("_minor") ? "Corrected amount in dollars" : "Corrected value"}</span>
                    <input type="text" id="verify-field-${esc(f.field_id)}">
                  </label>
                  <p data-field-error role="alert"></p>
                  <div class="form-actions" style="margin-top:0.5rem;">
                    <button class="btn btn-sm btn-primary" type="button" data-action="confirm" data-field-id="${esc(f.field_id)}" ${f.normalized_value == null ? "disabled" : ""}>Confirm as-is</button>
                    <button class="btn btn-sm" type="button" data-action="correct" data-field-id="${esc(f.field_id)}">Save correction</button>
                  </div>
                </div>
              </div>
            `).join("")}
        </form>
        ` : `
        <p class="quiet">All fields have clear extraction status. No fields require your attention.</p>
        `}
      </div>
    </section>
    <div class="form-actions">
      <button class="btn btn-primary" id="verify-continue-step3" type="button">Continue to upload comparison document</button>
    </div>
  `);

  document.querySelectorAll("#verify-resolve-form [data-field-id]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const fid = btn.dataset.fieldId;
      const verification = state;
      const field = verification.doc1Fields.find((f) => f.field_id === fid);
      const row = btn.closest(".verify__panel--small");
      const errorLine = row.querySelector("[data-field-error]");
      const correcting = btn.dataset.action === "correct";
      const reviewStatus = correcting ? "corrected" : "confirmed";
      const buttons = [...row.querySelectorAll("button:enabled")];
      errorLine.textContent = "";
      buttons.forEach((button) => { button.disabled = true; });
      try {
        const value = correcting ? correctionValue(row.querySelector("input").value.trim(), pointerOf(field)) : field.normalized_value;
        await api.confirmField(verification.doc1ArtifactId, fid, { review_status: reviewStatus, normalized_value: value });
        field.review_status = reviewStatus;
        field.normalized_value = value;
        if (btn.isConnected && verification === state) {
          toast(correcting ? "Correction saved" : "Field confirmed", "ok");
          render();
        }
      } catch (error) {
        errorLine.textContent = error.message || "The correction could not be saved.";
      } finally {
        buttons.forEach((button) => { button.disabled = false; });
      }
    });
  });

  document.getElementById("verify-continue-step3")?.addEventListener("click", () => {
    state.step = "4";
    render();
  });
}

/* ── Step 4: Upload second document ─────────────────────────────────────── */

async function renderStep4() {
  paintPage(`
    <section class="panel verify__panel">
      <div class="panel__head"><h2>Upload a second document</h2><span>Upload another Loan Estimate or a Closing Disclosure to compare against your first document.</span></div>
      <div class="panel__body">
        <form class="form-grid" id="verify-upload-doc2" novalidate>
          ${fieldRow("doc2-kind", "Document type", "closing_disclosure", "Choose the type of document you are uploading.", "select")}
          ${fieldRow("doc2-file", "PDF file", "", "Select a .pdf file (max 1 MB).", "file")}
          <div class="form-actions">
            <button class="btn btn-primary" id="verify-upload-doc2-btn" type="button">Upload document</button>
          </div>
        </form>
        <p class="quiet quiet--small">The second document can be another Loan Estimate or a Closing Disclosure. It should relate to the same loan.</p>
      </div>
    </section>
  `);

  const kindSelect = document.getElementById("doc2-kind");
  if (kindSelect) {
    kindSelect.innerHTML = `
      <option value="loan_estimate">Loan Estimate</option>
      <option value="closing_disclosure">Closing Disclosure</option>
    `;
    kindSelect.value = "closing_disclosure";
  }

  document.getElementById("verify-upload-doc2-btn")?.addEventListener("click", async () => {
    const input = document.getElementById("doc2-file");
    if (!input.files.length) { toast("Choose a PDF file first", "bad"); return; }
    const file = input.files[0];
    if (file.size > 1_000_000) { toast("File is larger than 1 MB", "bad"); return; }
    if (!/\.pdf$/i.test(file.name)) { toast("Choose a .pdf file", "bad"); return; }

    const kind = document.getElementById("doc2-kind").value;
    await uploadDisclosure(event.currentTarget, file, kind, art => {
      state.doc2ArtifactId = art.artifact_id;
      state.doc2Kind = art.kind;
      state.comparison = null;
      state.step = "5";
      return render();
    });
  });
}

/* ── Step 5: Compare documents ────────────────────────────────────────── */

export function comparableChange(row) {
  return row.before != null && row.after != null && [row.before_status, row.after_status]
    .every(status => ["extracted", "confirmed"].includes(status));
}

const extractedCell = (value, pointer, status) => value == null ? "Missing" : `${displayValue(value, pointer)}
  <small class="verify-status">${esc(status || "Unverified")}</small>`;

async function renderStep5() {
  if (!state.doc1ArtifactId || !state.doc2ArtifactId) {
    state.step = "4";
    render();
    return;
  }

  if (!state.comparison) {
    const verification = state;
    const { loanId, doc1ArtifactId, doc2ArtifactId } = verification;
    const key = resumeKey();
    const current = () => state === verification && state.step === "5" && state.doc1ArtifactId === doc1ArtifactId
      && state.doc2ArtifactId === doc2ArtifactId && resumeKey() === key && location.hash.split("/")[1] === "verify";
    try {
      const comparison = await api.compareDocuments(loanId, doc1ArtifactId, doc2ArtifactId);
      if (!current()) return;
      if (!sameComparison(comparison, loanId, doc1ArtifactId, doc2ArtifactId)) throw new Error("Comparison does not match the selected case");
      verification.comparison = comparison;
      rememberComparison(verification);
    } catch (error) {
      if (!current()) return;
      paint(retryNotice(error));
      return;
    }
  }

  const { added, removed, changed, summary } = state.comparison;

  paintPage(`
    <section class="panel verify__panel">
      <div class="panel__head"><h2>Document comparison</h2><span>Loan Estimate compared with ${state.doc2Kind === "closing_disclosure" ? "Closing Disclosure" : "second Loan Estimate"}.</span></div>
      <div class="panel__body">
        <div class="verify__stats">
          <div class="verify__stat"><span class="stat__num">${summary.added}</span><span class="stat__lbl">Only in second</span></div>
          <div class="verify__stat"><span class="stat__num">${summary.removed}</span><span class="stat__lbl">Only in first</span></div>
          <div class="verify__stat"><span class="stat__num">${summary.changed}</span><span class="stat__lbl">Value or status changed</span></div>
        </div>
        <p class="fine">The forms can use different names for the same amount. A field listed on only one form does not necessarily mean a fee was added or removed. The next step pairs comparable financial figures.</p>
        ${changed.length ? `
        <table class="verify__table">
          <caption>Changed fields</caption>
          <thead><tr><th>Field</th><th>Document 1</th><th>Document 2</th></tr></thead>
          <tbody>
          ${changed.map((c) => `
            <tr>
              <td title="${esc(c.json_pointer)}">${esc(fieldLabel(c.json_pointer))}</td>
              <td>${extractedCell(c.before, c.json_pointer, c.before_status)}</td>
              <td>${extractedCell(c.after, c.json_pointer, c.after_status)}</td>
            </tr>
          `).join("")}
          </tbody>
        </table>
        ` : `<p class="quiet">No fields changed between the two documents.</p>`}
        ${added.length ? `
        <details class="verify-only"><summary>Show ${added.length} fields unique to document 2</summary>
        <table class="verify__table">
          <caption>Fields only in document 2</caption>
          <tbody>
          ${added.map((a) => `
            <tr><td title="${esc(a.json_pointer)}">${esc(fieldLabel(a.json_pointer))}</td><td>${extractedCell(a.value, a.json_pointer, a.extraction_status)}</td></tr>
          `).join("")}
          </tbody>
        </table></details>
        ` : ""}
        ${removed.length ? `
        <details class="verify-only"><summary>Show ${removed.length} fields unique to document 1</summary>
        <table class="verify__table">
          <caption>Fields only in document 1</caption>
          <tbody>
          ${removed.map((r) => `
            <tr><td title="${esc(r.json_pointer)}">${esc(fieldLabel(r.json_pointer))}</td><td>${extractedCell(r.value, r.json_pointer, r.extraction_status)}</td></tr>
          `).join("")}
          </tbody>
        </table></details>
        ` : ""}
      </div>
    </section>
    <div class="form-actions">
      <button class="btn btn-primary" id="verify-continue-step5" type="button">Review financial differences</button>
    </div>
  `);

  document.getElementById("verify-continue-step5")?.addEventListener("click", () => {
    state.step = "6";
    render();
  });
}

/* ── Step 6: Review differences ─────────────────────────────────────────── */

async function showCashToClose(host, loanId, firstId, secondId) {
  try {
    const [estimate, disclosure] = await Promise.all([api.evidence(firstId), api.evidence(secondId)]);
    if (!host.isConnected) return;
    if (estimate.loan_id !== loanId || disclosure.loan_id !== loanId || estimate.artifact_id !== firstId
      || disclosure.artifact_id !== secondId || estimate.kind !== "loan_estimate" || disclosure.kind !== state.doc2Kind) {
      throw new Error("Source mismatch");
    }
    const rows = disclosureRows(estimate, disclosure);
    const label = disclosure.kind === "loan_estimate" ? "Second Loan Estimate" : "Closing Disclosure";
    const value = (v, format) => v == null ? "Not verified" : format === "money" ? money(v) : format === "rate" ? percent(v) : `${v} months`;
    const cash = rows.find(row => row.name === "Cash to close");
    const delta = cash?.comparable ? cash.after - cash.before : null;
    const questions = rows.filter(row => row.changed || !row.comparable).map(row =>
      row.comparable ? `Why did ${(row.name === "APR" ? "APR" : row.name.toLowerCase())} change from ${value(row.before,row.format)} to ${value(row.after,row.format)}?`
      : `Can you confirm ${(row.name === "APR" ? "APR" : row.name.toLowerCase())} on both documents?`);
    host.innerHTML = `<p class="kicker">Verdict Verify · ${esc(loanId)}</p>
      <h2>${Number.isSafeInteger(delta) ? delta === 0 ? "Cash to close is unchanged" :
        `${esc(money(Math.abs(delta)))} ${delta > 0 ? "more" : "less"} cash to close` : "Cash to close needs confirmation"}</h2>
      <p>Cash to close is what you bring to closing. Pending entries still need human review. Ask your lender for the final figure. Fees and credits can already be included in totals.</p>
      <div class="sim-scroll" role="region" aria-label="Paired disclosure values" tabindex="0"><table>
      <thead><tr><th>Field</th><th>Loan Estimate</th><th>${label}</th><th>Change</th></tr></thead>
      <tbody>${rows.map((row,i) => `<tr><th>${esc(row.name)}</th>${[row.earlier,row.later].map((field,j) => {
        const text = esc(value(j ? row.after : row.before,row.format));
        return `<td data-label="${j ? label : "Loan Estimate"}">${field ? `<button class="linkish" data-cash-source="${i}-${j}" aria-label="Inspect ${esc(row.name)}, document ${j+1}, ${text}">${text}</button>
          <small>${esc(field.review_status || field.extraction_status)}${field.source_region.page ? " · p. " + esc(field.source_region.page) : ""}</small>` : text}</td>`;
      }).join("")}<td data-label="Change">${row.comparable ? esc(revisionMovement(row.before,row.after,row.format)) : row.oneSide || "—"}</td></tr>`).join("")}</tbody></table></div>
      <p class="fine">Select a value to inspect its source. Missing or uncertain pairs have no calculated change. Rates change in percentage points (pp). These document figures are not a legal determination.</p>
      <h3>Questions for your lender</h3><ul>${questions.map(q => `<li>${esc(q)}</li>`).join("")}<li>What is my final cash to close, and which credits are included?</li></ul>
      <p class="fine">Sources · ${esc(firstId)} / ${esc(secondId)}</p>
      <div class="sim-buttons"><button class="btn" data-print>Print or save summary</button><button class="btn" data-draft>Use questions in my draft</button></div>
      <p class="fine" data-draft-status>Nothing is sent to your lender.</p>`;
    host.querySelector("[data-print]").onclick = () => window.print();
    host.querySelector("[data-draft]").onclick = () => {
      const prompts = [...host.querySelectorAll("li")].map(li => li.textContent);
      state.questions = [...new Set([...(state.questions || "").split("\n").filter(Boolean), ...prompts])].join("\n");
      host.querySelector("[data-draft-status]").textContent = "Added to your draft for the next step. Nothing was sent.";
    };
    host.querySelectorAll("[data-cash-source]").forEach(button => {
      const [i,j] = button.dataset.cashSource.split("-").map(Number);
      button.onclick = () => openEvidenceInspector({artifactId: [firstId,secondId][j],
        fieldId: (j ? rows[i].later : rows[i].earlier).field_id, loanId});
    });
  } catch {
    if (host.isConnected) host.textContent = "Cash-to-close evidence is temporarily unavailable. Reopen this step to try again.";
  }
}

async function renderStep6() {
  if (!state.comparison) {
    state.step = "5";
    render();
    return;
  }

  const { changed } = state.comparison;
  // A financial review lists money and rate fields; document metadata is still shown, collapsed.
  const isFinancial = (pointer) => /(_minor|_pct)$/.test(pointer);
  const candidates = changed.filter(item => isFinancial(item.json_pointer));
  const financial = candidates.filter(item => comparableChange(item) && item.before !== item.after);
  const uncertain = candidates.filter(item => !comparableChange(item));
  const metadata = changed.filter((item) => !isFinancial(item.json_pointer));
  const monetary = financial.filter((item) => item.json_pointer.endsWith("_minor")
    && Number.isSafeInteger(item.before) && Number.isSafeInteger(item.after)
    && Number.isSafeInteger(item.after - item.before));
  const largest = [...monetary].sort((left, right) =>
    Math.abs(right.after - right.before) - Math.abs(left.after - left.before))[0];
  const meaning = (pointer) => {
    if (pointer === "/cash_to_close_minor") return "This changes what you bring to closing.";
    if (/monthly_payment|principal_interest_payment/.test(pointer)) return "This changes your monthly payment.";
    if (pointer === "/apr_pct") return "This changes the annual cost of the loan, shown as a rate.";
    if (pointer === "/finance_charge_minor") return "This changes the total finance charge over the loan.";
    if (pointer === "/loan_amount_minor") return "This changes the amount you borrow.";
    if (/\/fees\//.test(pointer)) return "This is a closing cost charged for the loan.";
    return "Confirm whether this change was expected.";
  };

  paintPage(`
    <section class="panel verify__panel">
      <div class="panel__head"><h2>Financial differences</h2><span>These are the fields where the two documents differ. Review which differences matter to you.</span></div>
      <div class="panel__body">
        <section id="verify-cash" class="borrower-brief" role="status">Checking paired evidence…</section>
        ${changed.length ? `
        <div class="panel verify__panel--small"><div class="panel__body">
          <p class="quiet"><strong>${esc(financial.length)} financial ${financial.length === 1 ? "field differs" : "fields differ"}.</strong>
          ${largest ? `The largest individual amount change is ${esc(fieldLabel(largest.json_pointer))} (${esc(signedMoney(largest.after - largest.before))}).` : ""}</p>
          <p class="fine">Amounts can overlap. For example, a fee may already be included in a total.</p>
          ${uncertain.length ? `<p>Check the originals for ${esc(uncertain.map(c => fieldLabel(c.json_pointer)).join(", "))}. At least one value is missing or uncertain.</p>` : ""}
          ${metadata.length ? `<details class="ea__trail"><summary>${esc(metadata.length)} document ${metadata.length === 1 ? "detail" : "details"} also changed</summary><ul>${metadata.map((item) => `<li>${esc(fieldLabel(item.json_pointer))}: ${esc(displayValue(item.before, item.json_pointer))} → ${esc(displayValue(item.after, item.json_pointer))}</li>`).join("")}</ul></details>` : ""}
        </div></div>
        ${financial.length ? `<form class="form-grid" id="verify-differences-form" novalidate>
          ${financial.map((c) => {
            const diff = monetary.includes(c)
              ? c.after - c.before : null;
            const diffAmountHtml = diff !== null
              ? `<span class="verify__diff-amount ${diff > 0 ? "verify__diff--up" : "verify__diff--down"}">${signedMoney(diff)}</span>`
              : "";
            return `
              <div class="panel verify__panel--small">
                <div class="panel__body">
                  <p class="verify__field-label" title="${esc(c.json_pointer)}">${esc(fieldLabel(c.json_pointer))}</p>
                  <div class="verify__diff">
                    <span class="verify__before">Before: ${displayValue(c.before, c.json_pointer)}</span>
                    <span class="verify__after">After: ${displayValue(c.after, c.json_pointer)}</span>
                    ${diffAmountHtml}
                  </div>
                  <p class="fine">${esc(meaning(c.json_pointer))}</p>
                  <label class="field">
                    <span>Is this difference expected?</span>
                    <select id="verify-diff-${esc(c.field_id || c.json_pointer)}">
                      <option value="yes">Yes, expected</option>
                      <option value="no">No, needs clarification</option>
                      <option value="unsure" selected>Not sure</option>
                    </select>
                  </label>
                </div>
              </div>
            `;
          }).join("")}
        </form>` : '<p class="quiet">No other directly comparable changes in amount or rate.</p>'}
        ` : '<p class="quiet">No changes in fields with the same name. Check the paired figures above.</p>'}
      </div>
    </section>
    <div class="form-actions">
      <button class="btn btn-primary" id="verify-continue-step6" type="button">Prepare questions for lender</button>
    </div>
  `);

  const cash = document.getElementById("verify-cash");
  if (cash) showCashToClose(cash, state.loanId, state.doc1ArtifactId, state.doc2ArtifactId);

  document.getElementById("verify-continue-step6")?.addEventListener("click", () => {
    const choices = [...document.querySelectorAll("#verify-differences-form select")];
    const prompts = financial.flatMap((item, index) => choices[index]?.value === "no"
      ? [`Can you explain the change in ${fieldLabel(item.json_pointer)}?`] : []);
    state.questions = [...new Set([...(state.questions || "").split("\n").filter(Boolean), ...prompts])].join("\n");
    state.step = "7";
    render();
  });
}

/* ── Step 7: Prepare questions ──────────────────────────────────────────── */

async function renderStep7() {
  paintPage(`
    <section class="panel verify__panel">
      <div class="panel__head"><h2>Questions for your lender</h2><span>Write down any questions you want to ask your lender about the documents or the differences.</span></div>
      <div class="panel__body">
        <form class="form-grid" id="verify-questions-form" novalidate>
          ${fieldRow("verify-questions", "Your questions", state.questions || "", "For example: &ldquo;Why did the origination fee increase?&rdquo; or &ldquo;Can you explain the cash to close difference?&rdquo;", "textarea")}
          <div class="form-actions">
            <button class="btn btn-primary" id="verify-save-questions" type="button">Save questions</button>
            <button class="btn" id="verify-skip-questions" type="button">Continue to discrepancies</button>
          </div>
        </form>
      </div>
    </section>
  `);

  document.getElementById("verify-skip-questions")?.addEventListener("click", () => {
    state.step = "8";
    render();
  });
  document.getElementById("verify-save-questions")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    if (button.disabled) return;
    button.disabled = true;
    const input = document.getElementById("verify-questions");
    const text = input?.value.trim() || "";
    state.questions = text;
    try {
      const question = await api.createQuestion(state.loanId, {
        explanation: "Question recorded by the consumer during the verify workflow.",
        question_text: text,
        status: "question_prepared",
      });
      state.questionId = question.question_id;
      toast("Questions saved", "ok");
    } catch (error) {
      toast("Failed to save questions", "bad");
      button.disabled = false;
      return;
    }
    state.step = "8";
    render();
  });
}

/* ── Step 8: Save discrepancies ─────────────────────────────────────────── */

async function renderStep8(draft = "", message = "") {
  const changed = state.comparison?.changed || [];
  paintPage(`
    <section class="panel verify__panel">
      <div class="panel__head"><h2>Save unresolved discrepancies</h2><span>Link each question to the field you reviewed in the comparison document.</span></div>
      <div class="panel__body">
        ${changed.length ? `<form class="form-grid" id="verify-discrepancies-form" novalidate>
          <label class="field">
            <span>Changed field</span>
            <select id="verify-discrepancy-field" aria-describedby="verify-discrepancy-values">
              <option value="">Choose a field</option>
              ${changed.map((change) => `<option value="${esc(change.json_pointer)}">${esc(fieldLabel(change.json_pointer))}</option>`).join("")}
            </select>
          </label>
          <p id="verify-discrepancy-values" aria-live="polite"></p>
          ${fieldRow("verify-discrepancy", "Describe the discrepancy", draft, "Describe what differs between the documents and why it matters.", "textarea")}
          <div class="form-actions">
            <button class="btn btn-primary" id="verify-save-discrepancy" type="submit">Save discrepancy</button>
          </div>
        </form>` : '<p class="quiet">No changed fields are available to link. You can continue to revised documents.</p>'}
        <p id="verify-discrepancy-error" role="alert">${esc(message)}</p>
        ${state.discrepancies.length ? `
        <div class="verify__discrepancies">
          <h3>Saved discrepancies</h3>
          <ul>
            ${state.discrepancies.map(({ question, change }) => `<li data-discrepancy-id="${esc(question.discrepancy.discrepancy_id)}">
              <div>
                <strong>${esc(fieldLabel(change.json_pointer))}</strong>
                <p>${displayValue(change.before, change.json_pointer)} → ${displayValue(change.after, change.json_pointer)}</p>
                <p>${esc(question.question_text)}</p>
              </div>
            </li>`).join("")}
          </ul>
        </div>
        ` : '<p class="quiet">No discrepancies saved yet.</p>'}
      </div>
    </section>
    <div class="form-actions">
      <button class="btn btn-primary" id="verify-continue-step8" type="button">Upload revised document</button>
    </div>
  `);

  const form = document.getElementById("verify-discrepancies-form");
  const select = document.getElementById("verify-discrepancy-field");
  const currentChange = () => changed.find((change) => change.json_pointer === select.value);
  select?.addEventListener("change", () => {
    const change = currentChange();
    document.getElementById("verify-discrepancy-values").innerHTML = change
      ? `Original ${displayValue(change.before, change.json_pointer)} · Comparison ${displayValue(change.after, change.json_pointer)}`
      : "";
  });
  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const change = currentChange();
    const text = document.getElementById("verify-discrepancy").value.trim();
    const feedback = document.getElementById("verify-discrepancy-error");
    if (!change || !text) {
      feedback.textContent = "Choose a changed field and describe the discrepancy.";
      return;
    }
    const submit = document.getElementById("verify-save-discrepancy");
    if (submit.disabled) return;
    const verification = state;
    const { loanId, doc1ArtifactId, doc2ArtifactId } = verification;
    feedback.textContent = "";
    submit.disabled = true;
    try {
      const [latest, source] = await Promise.all([
        api.compareDocuments(loanId, doc1ArtifactId, doc2ArtifactId),
        api.evidence(doc2ArtifactId),
      ]);
      const field = source.fields.find((candidate) => pointerOf(candidate) === change.json_pointer
        && !["restricted", "npi"].includes(candidate.taint?.sensitivity));
      const latestChange = latest.changed.find((candidate) => candidate.json_pointer === change.json_pointer);
      if (!field || source.loan_id !== loanId || source.artifact_id !== doc2ArtifactId
          || JSON.stringify(latestChange) !== JSON.stringify(change)
          || JSON.stringify(field.normalized_value) !== JSON.stringify(change.after)
          || field.extraction_status !== change.after_status) {
        verification.comparison = latest;
        if (form.isConnected && state === verification) {
          await renderStep8(text, "The compared evidence changed. Review the current values and choose the field again before saving.");
        }
        return;
      }
      const amount = change.json_pointer.endsWith("_minor");
      const difference = comparableChange(change) && amount && Number.isSafeInteger(change.before) && Number.isSafeInteger(change.after)
        ? change.after - change.before : null;
      const question = await api.createQuestion(loanId, {
        explanation: "Unresolved discrepancy recorded by the consumer.",
        question_text: text,
        status: "requires_review",
        evidence_link: {
          field_id: field.field_id,
          artifact_id: doc2ArtifactId,
          original_value: change.before == null ? null : String(change.before),
          revised_value: change.after == null ? null : String(change.after),
          difference_minor: Number.isSafeInteger(difference) ? difference : null,
          discrepancy_type: amount ? "amount" : "other",
        },
      });
      if (!question.discrepancy?.discrepancy_id || question.discrepancy.field_id !== field.field_id
          || question.discrepancy.artifact_id !== doc2ArtifactId) {
        throw new Error("The server did not confirm the evidence link.");
      }
      verification.discrepancies.push({ question, change });
      if (form.isConnected && state === verification) {
        toast("Discrepancy saved", "ok");
        render();
      }
    } catch (error) {
      if (feedback.isConnected) feedback.textContent = error.message || "The discrepancy could not be saved.";
    } finally {
      submit.disabled = false;
    }
  });

  document.getElementById("verify-continue-step8")?.addEventListener("click", () => {
    state.step = "9";
    render();
  });
}

/* ── Step 9: Upload revised document ───────────────────────────────────── */

async function renderStep9(comparePending = false) {
  const verification = state;
  paintPage(`
    <section class="panel verify__panel verify__panel--highlight">
      <div class="panel__head"><h2>Upload revised document</h2><span>Upload a revised version of either document to check whether your discrepancies were resolved.</span></div>
      <div class="panel__body">
        <form class="form-grid" id="verify-upload-revised" novalidate>
          ${fieldRow("revised-kind", "Document type", "loan_estimate", "What type of revised document are you uploading?", "select")}
          ${fieldRow("revised-file", "Revised PDF", "", "Select a .pdf file (max 1 MB).", "file")}
          <div class="form-actions">
            <button class="btn btn-primary" id="verify-upload-revised-btn" type="button">Upload revised document</button>
          </div>
        </form>
        ${verification.revisedDocument ? `<p id="verify-revision-status" role="status"></p>
          <button class="btn" id="verify-retry-revision" type="button">Retry comparison</button>` : ""}
      </div>
    </section>
  `);

  const retry = document.getElementById("verify-retry-revision");
  const compareRevision = async () => {
    const { baseline, artifactId } = verification.revisedDocument;
    const status = document.getElementById("verify-revision-status");
    retry.disabled = true;
    status.textContent = "Comparing the uploaded revision…";
    try {
      verification.revisedComparison = await api.compareDocuments(verification.loanId, baseline, artifactId);
      if (status.isConnected && state === verification) await renderStep9();
    } catch {
      if (status.isConnected) status.textContent = "Comparison could not load. Retry using the uploaded PDF.";
    } finally {
      retry.disabled = false;
    }
  };
  retry?.addEventListener("click", compareRevision);

  const kindSelect = document.getElementById("revised-kind");
  if (kindSelect) {
    kindSelect.innerHTML = `
      <option value="loan_estimate">Loan Estimate (revised)</option>
      ${state.doc2Kind === "closing_disclosure" ? '<option value="closing_disclosure">Closing Disclosure (revised)</option>' : ""}
    `;
    if (state.doc2Kind) kindSelect.value = state.doc2Kind;
  }

  document.getElementById("verify-upload-revised-btn")?.addEventListener("click", async () => {
    const input = document.getElementById("revised-file");
    if (!input.files.length) { toast("Choose a PDF file first", "bad"); return; }
    const file = input.files[0];
    if (file.size > 1_000_000) { toast("File is larger than 1 MB", "bad"); return; }
    if (!/\.pdf$/i.test(file.name)) { toast("Choose a .pdf file", "bad"); return; }

    const kind = document.getElementById("revised-kind").value;
    const baseline = kind === state.doc2Kind ? state.doc2ArtifactId : kind === "loan_estimate" ? state.doc1ArtifactId : null;
    if (!baseline) {
      toast("Upload the earlier document of this type before comparing a revision.", "warn");
      return;
    }
    await uploadDisclosure(event.currentTarget, file, kind, art => {
      verification.revisedDocument = {baseline, artifactId:art.artifact_id, kind};
      verification.revisedComparison = null;
      return renderStep9(true);
    });
  });

  if (state.revisedComparison) {
    const { changed, summary } = state.revisedComparison;
    const documentLabel = state.revisedDocument.kind === "closing_disclosure" ? "Closing Disclosure" : "Loan Estimate";
    paintPage(`
      <section class="panel verify__panel">
        <div class="panel__head"><h2>Revised document comparison results</h2><span>Earlier ${documentLabel} compared with the revised ${documentLabel}.</span></div>
        <div class="panel__body">
          <div class="verify__stats">
            <div class="verify__stat"><span class="stat__num">${summary.changed}</span> <span class="stat__lbl">Changed fields</span></div>
            <div class="verify__stat"><span class="stat__num">${summary.added}</span> <span class="stat__lbl">Added fields</span></div>
            <div class="verify__stat"><span class="stat__num">${summary.removed}</span> <span class="stat__lbl">Removed fields</span></div>
          </div>
          ${changed.length ? `<table class="verify__table">
            <caption>Changes in the revised ${documentLabel}</caption>
            <thead><tr><th>Changed field</th><th>Earlier</th><th>Revised</th></tr></thead>
            <tbody>${changed.map((change) => `<tr><td>${esc(fieldLabel(change.json_pointer))}</td>
              <td>${extractedCell(change.before, change.json_pointer, change.before_status)}</td><td>${extractedCell(change.after, change.json_pointer, change.after_status)}</td></tr>`).join("")}</tbody>
          </table>` : "<p>No comparable fields changed.</p>"}
          <p class="quiet">Missing values are not zero. Ask for confirmation before treating a discrepancy as resolved.</p>
        </div>
      </section>
      <div class="form-actions">
        <button class="btn btn-primary" id="verify-finish" type="button">Finish verification</button>
      </div>
    `);
    document.getElementById("verify-finish")?.addEventListener("click", () => {
      toast("Verification complete. Thank you for using Verdict Verify.", "ok");
      state = newVerification();
      rememberComparison(null);
      render();
    });
  }
  if (comparePending) await compareRevision();
}

/* ── helpers ───────────────────────────────────────────────────────────── */

function fieldRow(id, label, value, hint, type = "text") {
  if (type === "textarea") {
    return `<label class="field" for="${id}">
      <span>${esc(label)}</span>
      <textarea id="${id}" name="${id}" aria-describedby="${id}-hint">${esc(value)}</textarea>
      <span class="hint" id="${id}-hint">${esc(hint)}</span>
    </label>`;
  }
  if (type === "select") {
    return `<label class="field" for="${id}">
      <span>${esc(label)}</span>
      <select id="${id}" name="${id}"></select>
      <span class="hint" id="${id}-hint">${esc(hint)}</span>
    </label>`;
  }
  return `<label class="field" for="${id}">
    <span>${esc(label)}</span>
    <input id="${id}" name="${id}" type="${type}" value="${esc(value)}" aria-describedby="${id}-hint">
    <span class="hint" id="${id}-hint">${esc(hint)}</span>
  </label>`;
}
