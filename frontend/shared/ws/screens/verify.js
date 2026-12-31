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

import { samplePdf } from "../sample-pdf.js";
import { api, can, canCreateLoan, canLoans, esc, focusHeading, loading, me, money, paint, percent, plural, showTop, signedMoney, titleCase, toast, errorNotice, toBase64, wireRetry, working } from "../core.js";
import { disclosureRows } from "./disclosure-studio.js";
import { revisionMovement } from "./revision-comparison.js";
import { openEvidenceInspector } from "../evidence-inspector.js";

const STEPS = [
  { id: "1", label: "Upload Loan Estimate", title: "Upload your Loan Estimate" },
  { id: "2", label: "Review extracted terms", title: "Review the extracted terms" },
  { id: "3", label: "Confirm fields", title: "Confirm or correct fields" },
  { id: "4", label: "Upload second document", title: "Upload a document to compare" },
  { id: "5", label: "Compare documents", title: "Compare the two documents" },
  { id: "6", label: "Review differences", title: "Review financial differences" },
  { id: "7", label: "Questions for lender", title: "Questions for your lender" },
  { id: "8", label: "Save discrepancies", title: "Save unresolved discrepancies" },
  { id: "9", label: "Upload revised document", title: "Upload a revised document" },
];

const stepIndex = (id) => STEPS.findIndex((s) => s.id === id);

const newVerification = () => ({
  step: "1",
  furthest: 0, // the last step reached: any step up to it can be opened again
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
  correctionDrafts: {},
  discrepancyDraft: "",
  discrepancyField: "",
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

const progressPct = () => Math.round(((stepIndex(state.step) + 1) / STEPS.length) * 100);

const pointerOf = (f) => f.source_region?.json_pointer || "";

/** Whether a person has checked a value, in words. The server's PENDING and VALIDATED are not a person's check. */
export const reviewWords = (field) => ({ confirmed: "Confirmed by a person", corrected: "Corrected by a person" })[field.review_status]
  || (["ambiguous", "missing", "conflicting"].includes(field.extraction_status) || field.review_status === "ambiguous"
    ? "Unclear in the document" : "Read, not confirmed");

const displayValue = (v, pointer) => {
  if (v == null) return '<span class="quiet">Missing</span>';
  if (pointer.endsWith("cash_to_close_minor") && v < 0) return `${money(-v)} paid to you`;
  if (pointer.endsWith("_minor") && Number.isSafeInteger(v)) return money(v);
  if (pointer.endsWith("_pct")) return esc(percent(v));
  return esc(String(v));
};

const fieldPath = (pointer) => pointer.replace(/^\/(loan_estimate|closing_disclosure)(\/disclosed)?(?=\/)/, "");
const fieldLabel = (pointer) => fieldPath(pointer) === "/apr_pct" ? "APR" : fieldPath(pointer).split("/").filter(Boolean)
  .map((part) => titleCase(part.replace(/_(minor|pct)$/, ""))).join(" · ");

const rowLabel = (row) => row.label || fieldLabel(row.json_pointer);

/* A fee is known by its name, not by its row number. */
function namedLabel(field, fields) {
  const match = pointerOf(field).match(/^(.*\/fees\/\d+)\/(\w+)$/);
  const name = match && fields.find((other) => pointerOf(other) === `${match[1]}/label`)?.normalized_value;
  return name ? `${name} · ${titleCase(match[2].replace(/_(minor|pct)$/, ""))}` : fieldLabel(pointerOf(field));
}

/* What a person can question: changed fields, and fees that only the second document charges. */
const feeAmount = (row) => row.label && row.json_pointer.endsWith("/amount_minor");
const questionable = ({ changed, added }) => [...changed, ...added
  .filter(feeAmount)
  .map(({ json_pointer, label, value, extraction_status }) =>
    ({ json_pointer, label, before: null, after: value, before_status: null, after_status: extraction_status }))];
const isNewFee = (row) => row.before == null && row.before_status == null;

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

/** Read a stored comparison back from the server. Throws when it no longer matches the case. */
async function loadComparison({ loanId, doc1ArtifactId, doc2ArtifactId }) {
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
    return { ...newVerification(), step: "5", loanId, doc1ArtifactId, doc2ArtifactId,
      doc2Kind: second.kind, comparison, discrepancies };
}

async function resumeComparison(saved, key, button) {
  const previous = state;
  const feedback = document.getElementById("verify-resume-error");
  const release = working(button);
  if (!release) return;
  feedback.textContent = "";
  try {
    const restored = await loadComparison(saved);
    if (!button.isConnected || previous !== state || resumeKey() !== key) return;
    state = restored;
    await render();
  } catch {
    if (feedback.isConnected) feedback.textContent = "The previous comparison could not be reopened. You can retry or create a case.";
  } finally {
    release();
  }
}

/** The case screen's way back: open this case's comparison from the documents the server holds. */
async function openCase(loanId) {
  const hash = location.hash;
  paint(`<div class="page">${loading("Opening the comparison")}</div>`);
  try {
    const { items } = await api.artifacts(loanId);
    const readable = items.filter((item) => extracted(item) && item.field_count).reverse(); // oldest first
    const first = readable.find((item) => item.kind === "loan_estimate");
    const second = first && (readable.findLast((item) => item.kind === "closing_disclosure")
      || readable.findLast((item) => item.kind === "loan_estimate" && item !== first));
    const opened = second
      ? await loadComparison({ loanId, doc1ArtifactId: first.artifact_id, doc2ArtifactId: second.artifact_id })
      : { ...newVerification(), loanId, doc1ArtifactId: first?.artifact_id || null, step: first ? "4" : "1", furthest: first ? 3 : 0 };
    if (location.hash !== hash) return;
    state = opened;
    if (second) rememberComparison(state);
    await render();
  } catch (error) {
    if (location.hash !== hash) return;
    paint(`<div class="page">${errorNotice(error, { retry: "Try again" })}</div>`);
    wireRetry(() => openCase(loanId));
  }
}

// A Verify error keeps a working retry: the notice's button re-renders the step after paint.
function retryNotice(error) {
  queueMicrotask(() => wireRetry(() => render()));
  return errorNotice(error, { retry: "Try again" });
}

/** A step that loaded late must not draw over the one opened since. */
const stillOn = (verification, step) => state === verification && state.step === step && location.hash.startsWith("#/verify");

let shownStep = "";
const paintPage = (bodyHtml) => {
  // A slow request must never repaint Verify over another screen the person moved to.
  if (!location.hash.startsWith("#/verify")) return;
  state.furthest = Math.max(state.furthest, stepIndex(state.step));
  const pct = progressPct();
  const current = STEPS.find((s) => s.id === state.step);
  paint(`
    <div class="page verify">
      <header class="i-head">
        <div class="i-head__copy">
          <p class="kicker">Verdict Verify</p>
          <h1>${esc(state.step === "1" && !canCreateLoan() ? "Document comparisons" : current.title)}</h1>
          <p class="lede">Step ${stepIndex(state.step) + 1} of ${STEPS.length}</p>
        </div>
        <div class="i-head__act">
          <div class="progress" style="--p:${pct}%">
            <div class="progress__track"><div class="progress__fill"></div></div>
            <span class="progress__label">${pct}%</span>
          </div>
        </div>
      </header>
      <nav class="verify__steps" aria-label="Steps">
        ${STEPS.map((s, i) => {
          const active = s.id === state.step;
          const upcoming = i > state.furthest;
          const done = !active && !upcoming;
          return `<button class="step ${done ? "step--done" : ""} ${active ? "step--active" : ""} ${upcoming ? "step--upcoming" : ""}" data-step="${esc(s.id)}" ${active ? 'aria-current="step"' : ""} ${upcoming ? "disabled" : ""}>
            <span class="step__num">${String(i + 1)}</span><span class="step__lbl">${esc(s.label)}</span>
          </button>`;
        }).join("")}
      </nav>
      <div class="verify__body">${bodyHtml}</div>
    </div>
  `);
  wireStepButtons();
  if (shownStep && shownStep !== state.step) showTop();
  // A step that loaded late replaced whatever had the focus.
  else if (document.activeElement === document.body) focusHeading();
  shownStep = state.step;
};

const wireStepButtons = () => {
  const nav = document.querySelector(".verify__steps"), active = nav?.querySelector(".step--active");
  if (active) nav.scrollLeft += active.getBoundingClientRect().left - nav.getBoundingClientRect().left - (nav.clientWidth - active.offsetWidth) / 2;
  document.querySelectorAll(".step").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.step;
      if (id !== state.step && stepIndex(id) <= state.furthest) {
        state.step = id;
        render();
      }
    });
  });
};

export async function viewVerify(stepParam) {
  if (/^loan-[a-z0-9-]+$/i.test(stepParam)) return openCase(stepParam);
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

/** Say what is wrong beside its control. It stays until the person changes that control. */
function fieldError(input, message) {
  const line = document.getElementById(`${input.id}-error`);
  const set = (text) => {
    line.textContent = text;
    input.setAttribute("aria-invalid", String(Boolean(text)));
  };
  set(message);
  input.addEventListener("input", () => set(""), { once: true });
}

function chosenPdf(input) {
  const file = input.files[0];
  const problem = !file ? "Choose a PDF file first."
    : file.size > 1_000_000 ? "This file is larger than 1 MB. Choose a smaller PDF."
      : !/\.pdf$/i.test(file.name) ? "Choose a .pdf file." : "";
  if (!problem) return file;
  fieldError(input, problem);
  input.focus();
  return null;
}

const sampleButton = (inputId) => `<button class="btn" type="button" data-sample="${inputId}">Use a synthetic sample</button>`;

/** Put a sample made for this case in the file field. The person still uploads it, and it is read like any other file. */
function wireSample(inputId, pick) {
  document.querySelector(`[data-sample="${inputId}"]`)?.addEventListener("click", async () => {
    const [kind, revision] = pick();
    const input = document.getElementById(inputId);
    let loan;
    try {
      loan = await api.loan(state.loanId);
    } catch (error) {
      if (input.isConnected) fieldError(input, error.message);
      return;
    }
    if (!input.isConnected) return;
    const files = new DataTransfer();
    files.items.add(samplePdf(kind, revision, loan.external_ref));
    input.files = files.files;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
  });
}

async function uploadDisclosure(button, input, kind, complete) {
  const file = chosenPdf(input);
  if (!file) return;
  const active = state;
  const current = () => state === active && button.isConnected && location.hash.startsWith("#/verify");
  const release = working(button);
  if (!release) return;
  const actions = button.closest(".form-actions");
  actions.parentElement.querySelector("[data-upload-status]")?.remove();
  const status = document.createElement("div");
  status.dataset.uploadStatus = "";
  status.setAttribute("role", "status");
  actions.after(status);
  const allowRetry = () => release();
  status.textContent = `Uploading ${file.name}…`;
  let artifact;
  try {
    artifact = await api.uploadArtifact(active.loanId, {
      kind, mime:"application/pdf", filename:file.name, content_base64:toBase64(await file.arrayBuffer()),
    });
  } catch (error) {
    if (!current()) return;
    status.innerHTML = errorNotice(error);
    allowRetry();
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
      const art = arts?.items.find(row => row.artifact_id === artifact.artifact_id);
      if (!art || (!extracted(art) && art.state !== "REJECTED")) continue;
      if (!extracted(art) || !art.field_count || art.kind !== kind) {
        status.remove();
        retry.remove();
        fieldError(input, art.reason || "Check the document type and use a readable disclosure PDF.");
        return allowRetry();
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
  const creator = canCreateLoan();
  paintPage(`
    <section class="panel verify__panel">
      <div class="panel__head">${creator ? "<h2>Create your case</h2><span>Start by creating a case and uploading your Loan Estimate.</span>"
        : "<h2>Read a comparison</h2><span>This account does not create cases.</span>"}</div>
      <div class="panel__body">
        <p class="quiet">${creator ? "Use synthetic documents in this workspace. Create a case to compare what the documents say and prepare questions for your lender."
          : `A closing specialist creates cases and uploads their documents.${canLoans() ? ' To read a comparison, open its case in <a href="#/loans">Loans</a>.' : ""}`}</p>
        ${resume ? `<p><button class="btn" id="verify-resume" type="button">Resume previous comparison</button></p>
          <p id="verify-resume-error" role="alert"></p>` : ""}
        ${creator ? `<form class="form-grid" id="verify-step1-form" novalidate>
          ${fieldRow("loan-ref", "Case reference", `SYN-VERIFY-${Math.floor(Math.random() * 900000) + 100000}`, "Use synthetic documents only. This case only compares your documents: no closing checks are run on it.")}
          <div class="form-actions">
            <button class="btn btn--primary" id="verify-create-loan" type="submit">Create case</button>
          </div>
        </form>` : ""}
      </div>
    </section>
    ${creator && state.loanId ? `
    <section class="panel verify__panel verify__panel--highlight">
      <div class="panel__head"><h2>Upload your Loan Estimate</h2><span>Upload a digitally generated, selectable-text Loan Estimate PDF.</span></div>
      <div class="panel__body">
        <form class="form-grid" id="verify-upload-le" novalidate>
          ${fieldRow("le-file", "Loan Estimate PDF", "", "Select a .pdf file (max 1 MB). Scanned documents are not supported.", "file")}
          <div class="form-actions">
            <button class="btn btn--primary" id="verify-upload-le-btn" type="button">Upload Loan Estimate</button>
            ${sampleButton("le-file")}
          </div>
        </form>
        <p class="quiet quiet--small">Supported: digitally generated Loan Estimate PDFs with selectable text. Scans and image-only PDFs are not supported.</p>
      </div>
    </section>
    ` : ""}
  `);

  document.getElementById("verify-resume")?.addEventListener("click", (event) => resumeComparison(resume, key, event.currentTarget));
  document.getElementById("verify-create-loan")?.addEventListener("click", async (event) => {
    event.preventDefault();
    const button = event.currentTarget;
    const input = document.getElementById("loan-ref");
    const ref = input.value.trim();
    if (!ref.startsWith("SYN-")) {
      fieldError(input, "The reference must begin with SYN-.");
      input.focus();
      return;
    }
    const release = working(button);
    if (!release) return;
    try {
      const result = await api.createLoan({
        external_ref: ref,
        purpose: "COMPARISON",
        // Every case record needs terms. For a comparison case nothing reads or shows these.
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
      toast("Case created: " + ref, "ok");
      await render();
      // The upload panel is what creating the case produced.
      if (location.hash.startsWith("#/verify")) {
        const heading = document.querySelector(".verify__panel--highlight h2");
        if (heading) { heading.tabIndex = -1; heading.focus(); }
      }
    } catch (error) {
      if (!button.isConnected) return;
      fieldError(input, error.message);
      release();
      input.focus();
    }
  });

  wireSample("le-file", () => ["loan_estimate", 1]);
  document.getElementById("verify-upload-le-btn")?.addEventListener("click", async (event) => {
    const input = document.getElementById("le-file");
    await uploadDisclosure(event.currentTarget, input, "loan_estimate", art => {
      // Everything after this step was about the earlier document. Written questions are kept.
      state = { ...newVerification(), loanId: state.loanId, questions: state.questions, doc1ArtifactId: art.artifact_id, step: "2" };
      rememberComparison(null);
      return render();
    });
  });
}

/* ── Step 2: Review extracted terms ─────────────────────────────────────── */

/** Read the first document's fields once. False when they could not be read or the person has moved on. */
async function loadFirstDocument(step) {
  const verification = state;
  if (verification.doc1Fields) return true;
  try {
    const { fields, view_url } = await api.evidence(verification.doc1ArtifactId);
    Object.assign(verification, { doc1Fields: fields, doc1ViewUrl: view_url });
  } catch (error) {
    if (stillOn(verification, step)) paint(retryNotice(error));
    return false;
  }
  return stillOn(verification, step);
}

async function renderStep2() {
  if (!state.doc1ArtifactId) {
    state.step = "1";
    render();
    return;
  }

  if (!await loadFirstDocument("2")) return;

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
      <button class="btn btn--primary" id="verify-continue-step2" type="button">Continue to confirm fields</button>
    </div>
  `);

  document.getElementById("verify-continue-step2")?.addEventListener("click", () => {
    state.step = "3";
    render();
  });
}

/* ── Step 3: Confirm fields ─────────────────────────────────────────────── */

async function renderStep3() {
  if (!await loadFirstDocument("3")) return;

  const uncertain = (f) => ["ambiguous", "missing", "conflicting"].includes(f.extraction_status);
  const needsAttention = state.doc1Fields.filter((f) => uncertain(f) || f.review_status === "corrected");
  // Read clearly, but no person has said so yet. Only what this table shows can be confirmed.
  const clear = state.doc1Fields.filter((f) => /(_minor|_pct)$/.test(pointerOf(f)) && !needsAttention.includes(f) && f.normalized_value != null);
  const unconfirmed = clear.filter((f) => f.review_status !== "confirmed");

  paintPage(`
    <section class="panel verify__panel">
      <div class="panel__head"><h2>Confirm or correct fields</h2><span>Review fields that need attention. You can confirm a value as-is or provide a corrected value.</span></div>
      <div class="panel__body">
        ${needsAttention.length ? `
        <form class="form-grid" id="verify-resolve-form" novalidate>
          ${needsAttention.map((f) => `
              <div class="panel verify__panel--small">
                <div class="panel__body">
                  <p class="verify__field-label" title="${esc(pointerOf(f))}">${esc(namedLabel(f, state.doc1Fields))}</p>
                  <p class="quiet quiet--small">Raw text: ${f.display_text_escaped || "&mdash;"}</p>
                  <p class="quiet quiet--small">Current value: <strong>${displayValue(f.normalized_value, pointerOf(f))}</strong></p>
                  <p class="quiet quiet--small">Extraction: ${esc(titleCase(f.extraction_status))} · Review: ${esc(titleCase(f.review_status))}</p>
                  <label class="field">
                    <span>${pointerOf(f).endsWith("_minor") ? "Corrected amount in dollars" : "Corrected value"}</span>
                    <input type="text" id="verify-field-${esc(f.field_id)}" value="${esc(state.correctionDrafts[f.field_id] || "")}">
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
        ` : ""}
        ${clear.length ? `
        <p>${unconfirmed.length
          ? `${plural(unconfirmed.length, "amount or rate was", "amounts and rates were")} read from your Loan Estimate and not yet confirmed by a person. Check them against the document, then confirm them. You can also continue without confirming; they stay marked as not confirmed.`
          : "You confirmed the amounts and rates below."}</p>
        ${state.doc1ViewUrl ? `<p class="quiet quiet--small"><a href="${esc(state.doc1ViewUrl)}" target="_blank" rel="noopener">View source document</a></p>` : ""}
        <table class="verify__table">
          <caption>Amounts and rates read from your Loan Estimate</caption>
          <thead><tr><th>Field</th><th>Value</th><th>Status</th></tr></thead>
          <tbody>${clear.map((f) => `<tr>
            <td class="verify__label">${esc(namedLabel(f, state.doc1Fields))}</td>
            <td class="verify__value">${displayValue(f.normalized_value, pointerOf(f))}</td>
            <td>${reviewWords(f)}</td></tr>`).join("")}</tbody>
        </table>
        ${unconfirmed.length ? `<div class="form-actions"><button class="btn" id="verify-confirm-all" type="button">These match my document: confirm ${plural(unconfirmed.length, "value")}</button></div>` : ""}
        <p id="verify-confirm-status" role="status"></p>
        ` : ""}
      </div>
    </section>
    <div class="form-actions">
      <button class="btn btn--primary" id="verify-continue-step3" type="button">Continue to upload comparison document</button>
    </div>
  `);

  needsAttention.forEach((f) => {
    document.getElementById(`verify-field-${f.field_id}`)?.addEventListener("input", (event) => {
      state.correctionDrafts[f.field_id] = event.target.value;
    });
  });

  document.querySelectorAll("#verify-resolve-form [data-field-id]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (btn.getAttribute("aria-disabled") === "true") return;
      const fid = btn.dataset.fieldId;
      const verification = state;
      const field = verification.doc1Fields.find((f) => f.field_id === fid);
      const row = btn.closest(".verify__panel--small");
      const errorLine = row.querySelector("[data-field-error]");
      const correcting = btn.dataset.action === "correct";
      const reviewStatus = correcting ? "corrected" : "confirmed";
      const buttons = [...row.querySelectorAll("button:enabled")];
      errorLine.textContent = "";
      const releases = buttons.map(working);
      try {
        const value = correcting ? correctionValue(row.querySelector("input").value.trim(), pointerOf(field)) : field.normalized_value;
        await api.confirmField(verification.doc1ArtifactId, fid, { review_status: reviewStatus, normalized_value: value });
        field.review_status = reviewStatus;
        field.normalized_value = value;
        delete verification.correctionDrafts[fid];
        verification.comparison = verification.revisedComparison = null; // made from the value before this change
        if (btn.isConnected && verification === state) {
          toast(correcting ? "Correction saved" : "Field confirmed", "ok");
          render();
        }
      } catch (error) {
        errorLine.textContent = error.message || "The correction could not be saved.";
      } finally {
        releases.forEach((release) => release?.());
      }
    });
  });

  document.getElementById("verify-confirm-all")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    const verification = state;
    const status = document.getElementById("verify-confirm-status");
    const release = working(button);
    if (!release) return;
    status.textContent = "Saving your confirmation…";
    verification.comparison = verification.revisedComparison = null;
    try {
      for (const field of unconfirmed) {
        await api.confirmField(verification.doc1ArtifactId, field.field_id, { review_status: "confirmed" });
        field.review_status = "confirmed";
      }
    } catch (error) {
      release();
      status.textContent = `Not every value was confirmed. ${error.message}`;
      return;
    }
    if (button.isConnected && verification === state) {
      toast("Values confirmed", "ok");
      render();
    }
  });

  document.getElementById("verify-continue-step3")?.addEventListener("click", () => {
    state.step = "4";
    render();
  });
}

/* ── Step 4: Upload second document ─────────────────────────────────────── */

async function renderStep4() {
  if (!can("artifact.upload")) {
    paintPage(`<section class="panel verify__panel"><div class="panel__body">
      <p class="quiet">This case has no second document to compare yet. A closing specialist uploads it.</p></div></section>`);
    return;
  }
  paintPage(`
    <section class="panel verify__panel">
      <div class="panel__head"><h2>Upload a second document</h2><span>Upload another Loan Estimate or a Closing Disclosure to compare against your first document.</span></div>
      <div class="panel__body">
        <form class="form-grid" id="verify-upload-doc2" novalidate>
          ${fieldRow("doc2-kind", "Document type", "closing_disclosure", "Choose the type of document you are uploading.", "select")}
          ${fieldRow("doc2-file", "PDF file", "", "Select a .pdf file (max 1 MB).", "file")}
          <div class="form-actions">
            <button class="btn btn--primary" id="verify-upload-doc2-btn" type="button">Upload document</button>
            ${sampleButton("doc2-file")}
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

  wireSample("doc2-file", () => {
    const kind = document.getElementById("doc2-kind").value;
    return [kind, kind === "loan_estimate" ? 2 : 1];
  });
  document.getElementById("verify-upload-doc2-btn")?.addEventListener("click", async (event) => {
    const input = document.getElementById("doc2-file");
    const kind = document.getElementById("doc2-kind").value;
    await uploadDisclosure(event.currentTarget, input, kind, art => {
      Object.assign(state, { doc2ArtifactId: art.artifact_id, doc2Kind: art.kind, comparison: null, discrepancies: [],
        revisedDocument: null, revisedComparison: null, step: "5", furthest: stepIndex("5") });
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
  const newFees = questionable(state.comparison).filter(isNewFee);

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
        ${newFees.map((fee) => `<p><strong>${esc(rowLabel(fee))}: ${displayValue(fee.after, fee.json_pointer)}</strong> is only on document 2.</p>`).join("")}
        ${changed.length ? `
        <table class="verify__table">
          <caption>Changed fields</caption>
          <thead><tr><th>Field</th><th>Document 1</th><th>Document 2</th></tr></thead>
          <tbody>
          ${changed.map((c) => `
            <tr>
              <td title="${esc(c.json_pointer)}">${esc(rowLabel(c))}</td>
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
            <tr><td title="${esc(a.json_pointer)}">${esc(rowLabel(a))}</td><td>${extractedCell(a.value, a.json_pointer, a.extraction_status)}</td></tr>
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
            <tr><td title="${esc(r.json_pointer)}">${esc(rowLabel(r))}</td><td>${extractedCell(r.value, r.json_pointer, r.extraction_status)}</td></tr>
          `).join("")}
          </tbody>
        </table></details>
        ` : ""}
      </div>
    </section>
    <div class="form-actions">
      <button class="btn btn--primary" id="verify-continue-step5" type="button">Review financial differences</button>
    </div>
  `);

  document.getElementById("verify-continue-step5")?.addEventListener("click", () => {
    state.step = "6";
    render();
  });
}

/* ── Step 6: Review differences ─────────────────────────────────────────── */

const cashOf = (rows) => rows.find((row) => row.name === "Cash to close");

/* A negative figure is paid to the borrower, so "more" and "less" would say the opposite of what the forms say. */
export function cashHeadline(cash) {
  const delta = cash?.comparable ? cash.after - cash.before : null;
  if (!Number.isSafeInteger(delta)) return "Cash to close needs confirmation";
  if (delta === 0) return "Cash to close is unchanged";
  if (cash.before <= 0 && cash.after <= 0) return `${money(Math.abs(delta))} ${delta < 0 ? "more" : "less"} paid to you at closing`;
  if (cash.before < 0) return `You bring ${money(cash.after)} instead of receiving ${money(-cash.before)}`;
  if (cash.after < 0) return `You receive ${money(-cash.after)} instead of bringing ${money(cash.before)}`;
  return `${money(Math.abs(delta))} ${delta > 0 ? "more" : "less"} cash to close`;
}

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
    const received = [cashOf(rows)?.before, cashOf(rows)?.after].some(v => v < 0);
    const value = (v, format) => v == null ? "Not verified" : format === "money" ? money(v) : format === "rate" ? percent(v) : `${v} months`;
    const cash = cashOf(rows);
    // A fee keeps the name the form gives it; the page's own field names join the sentence in lower case.
    const inSentence = (row) => row.name === "APR" || "oneSide" in row ? row.name : row.name.toLowerCase();
    const questions = rows.filter(row => row.changed || !row.comparable).map(row =>
      row.comparable ? `Why did ${inSentence(row)} change from ${value(row.before,row.format)} to ${value(row.after,row.format)}?`
      : `Can you confirm ${inSentence(row)} on both documents?`);
    host.innerHTML = `<p class="kicker">Verdict Verify · ${esc(loanId)}</p>
      <h2>${esc(cashHeadline(cash))}</h2>
      <p>${received ? "Cash to close with a minus sign is money paid to you at closing. Without one, it is what you bring." : "Cash to close is what you bring to closing."} “Read, not confirmed” means the value was read from the document and no person has checked it. Ask your lender for the final figure. Fees and credits can already be included in totals.</p>
      <div class="sim-scroll" role="region" aria-label="Paired disclosure values" tabindex="0"><table>
      <thead><tr><th>Field</th><th>Loan Estimate</th><th>${label}</th><th>Change</th></tr></thead>
      <tbody>${rows.map((row,i) => `<tr><th>${esc(row.name)}</th>${[row.earlier,row.later].map((field,j) => {
        const text = esc(value(j ? row.after : row.before,row.format));
        return `<td data-label="${j ? label : "Loan Estimate"}">${field ? `<button class="linkish" data-cash-source="${i}-${j}" aria-label="Inspect ${esc(row.name)}, document ${j+1}, ${text}">${text}</button>
          <small>${reviewWords(field)}${field.source_region.page ? " · p. " + esc(field.source_region.page) : ""}</small>` : text}</td>`;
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

  const changed = questionable(state.comparison);
  // A financial review lists money and rate fields; document metadata is still shown, collapsed.
  const isFinancial = (pointer) => /(_minor|_pct)$/.test(pointer);
  const candidates = changed.filter(item => isFinancial(item.json_pointer));
  const readable = (item) => isNewFee(item) ? item.after != null : comparableChange(item);
  const financial = candidates.filter(item => readable(item) && item.before !== item.after);
  const uncertain = candidates.filter(item => !readable(item));
  const metadata = changed.filter((item) => !isFinancial(item.json_pointer));
  const monetary = financial.filter((item) => item.json_pointer.endsWith("_minor")
    && Number.isSafeInteger(item.before) && Number.isSafeInteger(item.after)
    && Number.isSafeInteger(item.after - item.before));
  const amountChange = (item) => item.after - (item.before ?? 0);
  const largest = [...monetary, ...financial.filter(isNewFee)].sort((left, right) =>
    Math.abs(amountChange(right)) - Math.abs(amountChange(left)))[0];
  const meaning = (raw) => {
    const pointer = fieldPath(raw);
    if (pointer === "/cash_to_close_minor") return "This changes what you bring to closing or receive.";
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
          ${largest ? `The largest individual amount change is ${isNewFee(largest) ? `a new fee, ${esc(rowLabel(largest))}` : esc(rowLabel(largest))} (${esc(signedMoney(amountChange(largest)))}).` : ""}</p>
          <p class="fine">Amounts can overlap. For example, a fee may already be included in a total.</p>
          ${uncertain.length ? `<p>Check the originals for ${esc(uncertain.map(rowLabel).join(", "))}. At least one value is missing or uncertain.</p>` : ""}
          ${metadata.length ? `<details class="ea__trail"><summary>${esc(metadata.length)} document ${metadata.length === 1 ? "detail" : "details"} also changed</summary><ul>${metadata.map((item) => `<li>${esc(rowLabel(item))}: ${displayValue(item.before, item.json_pointer)} → ${displayValue(item.after, item.json_pointer)}</li>`).join("")}</ul></details>` : ""}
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
                  <p class="verify__field-label" title="${esc(c.json_pointer)}">${esc(rowLabel(c))}</p>
                  <div class="verify__diff">
                    <span class="verify__before">Before: ${isNewFee(c) ? "Not listed" : displayValue(c.before, c.json_pointer)}</span>
                    <span class="verify__after">After: ${displayValue(c.after, c.json_pointer)}</span>
                    ${diffAmountHtml}
                  </div>
                  <p class="fine">${esc(isNewFee(c) ? "No fee by this name is on the first document." : meaning(c.json_pointer))}</p>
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
      <button class="btn btn--primary" id="verify-continue-step6" type="button">Prepare questions for lender</button>
    </div>
  `);

  const cash = document.getElementById("verify-cash");
  if (cash) showCashToClose(cash, state.loanId, state.doc1ArtifactId, state.doc2ArtifactId);

  document.getElementById("verify-continue-step6")?.addEventListener("click", () => {
    const choices = [...document.querySelectorAll("#verify-differences-form select")];
    const prompts = financial.flatMap((item, index) => choices[index]?.value === "no"
      ? [isNewFee(item) ? `Why is ${rowLabel(item)} on the second document only?` : `Can you explain the change in ${rowLabel(item)}?`] : []);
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
          ${fieldRow("verify-questions", "Your questions", state.questions || "", "For example: “Why did the origination fee increase?” or “Can you explain the cash to close difference?”", "textarea")}
          <div class="form-actions">
            <button class="btn btn--primary" id="verify-save-questions" type="button">Save questions</button>
            <button class="btn" id="verify-skip-questions" type="button">Continue to discrepancies</button>
          </div>
        </form>
      </div>
    </section>
  `);

  document.getElementById("verify-questions").addEventListener("input", (event) => { state.questions = event.target.value; });
  document.getElementById("verify-skip-questions")?.addEventListener("click", () => {
    state.step = "8";
    render();
  });
  document.getElementById("verify-save-questions")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    if (button.disabled) return;
    const input = document.getElementById("verify-questions");
    const text = input.value.trim();
    if (!text) {
      fieldError(input, "Write a question first, or continue without one.");
      input.focus();
      return;
    }
    if (text === state.savedQuestion) {
      state.step = "8";
      render();
      return;
    }
    const release = working(button);
    if (!release) return;
    state.questions = text;
    try {
      await api.createQuestion(state.loanId, {
        explanation: "Question recorded by the consumer during the verify workflow.",
        question_text: text,
        status: "question_prepared",
      });
      state.savedQuestion = text;
      toast("Questions saved", "ok");
    } catch (error) {
      fieldError(input, error.message);
      release();
      return;
    }
    state.step = "8";
    render();
  });
}

/* ── Step 8: Save discrepancies ─────────────────────────────────────────── */

async function renderStep8(message = "") {
  if (!state.comparison) {
    state.step = "5";
    render();
    return;
  }
  const changed = questionable(state.comparison);
  const selected = changed.some((change) => change.json_pointer === state.discrepancyField) ? state.discrepancyField : "";
  const selectedChange = changed.find((change) => change.json_pointer === selected);
  paintPage(`
    <section class="panel verify__panel">
      <div class="panel__head"><h2>Save unresolved discrepancies</h2><span>Link each question to the field you reviewed in the comparison document.</span></div>
      <div class="panel__body">
        ${changed.length ? `<form class="form-grid" id="verify-discrepancies-form" novalidate>
          <label class="field">
            <span>Changed field</span>
            <select id="verify-discrepancy-field" aria-describedby="verify-discrepancy-values">
              <option value="">Choose a field</option>
              ${changed.map((change) => `<option value="${esc(change.json_pointer)}"${change.json_pointer === selected ? " selected" : ""}>${esc(rowLabel(change))}</option>`).join("")}
            </select>
          </label>
          <p id="verify-discrepancy-values" aria-live="polite">${selectedChange ? `Original ${displayValue(selectedChange.before, selectedChange.json_pointer)} · Comparison ${displayValue(selectedChange.after, selectedChange.json_pointer)}` : ""}</p>
          ${fieldRow("verify-discrepancy", "Describe the discrepancy", state.discrepancyDraft, "Describe what differs between the documents and why it matters.", "textarea")}
          <div class="form-actions">
            <button class="btn btn--primary" id="verify-save-discrepancy" type="submit">Save discrepancy</button>
          </div>
        </form>` : '<p class="quiet">No changed fields are available to link. You can continue to revised documents.</p>'}
        <p id="verify-discrepancy-error" role="alert">${esc(message)}</p>
        ${state.discrepancies.length ? `
        <div class="verify__discrepancies">
          <h3>Saved discrepancies</h3>
          <ul>
            ${state.discrepancies.map(({ question, change }) => `<li data-discrepancy-id="${esc(question.discrepancy.discrepancy_id)}">
              <div>
                <strong>${esc(rowLabel(change))}</strong>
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
      <button class="btn btn--primary" id="verify-continue-step8" type="button">Upload revised document</button>
    </div>
  `);

  const form = document.getElementById("verify-discrepancies-form");
  const select = document.getElementById("verify-discrepancy-field");
  const currentChange = () => changed.find((change) => change.json_pointer === select.value);
  select?.addEventListener("change", () => {
    state.discrepancyField = select.value;
    const change = currentChange();
    document.getElementById("verify-discrepancy-values").innerHTML = change
      ? `Original ${displayValue(change.before, change.json_pointer)} · Comparison ${displayValue(change.after, change.json_pointer)}`
      : "";
  });
  document.getElementById("verify-discrepancy")?.addEventListener("input", (event) => {
    state.discrepancyDraft = event.target.value;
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
    const release = working(submit);
    if (!release) return;
    const verification = state;
    const { loanId, doc1ArtifactId, doc2ArtifactId } = verification;
    feedback.textContent = "";
    try {
      const [latest, source] = await Promise.all([
        api.compareDocuments(loanId, doc1ArtifactId, doc2ArtifactId),
        api.evidence(doc2ArtifactId),
      ]);
      const field = source.fields.find((candidate) => pointerOf(candidate) === change.json_pointer
        && !["restricted", "npi"].includes(candidate.taint?.sensitivity));
      const latestChange = questionable(latest).find((candidate) => candidate.json_pointer === change.json_pointer);
      if (!field || source.loan_id !== loanId || source.artifact_id !== doc2ArtifactId
          || JSON.stringify(latestChange) !== JSON.stringify(change)
          || JSON.stringify(field.normalized_value) !== JSON.stringify(change.after)
          || field.extraction_status !== change.after_status) {
        verification.comparison = latest;
        verification.discrepancyDraft = text;
        verification.discrepancyField = "";
        if (form.isConnected && state === verification) {
          await renderStep8("The compared evidence changed. Review the current values and choose the field again before saving.");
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
      verification.discrepancyDraft = "";
      verification.discrepancyField = "";
      if (form.isConnected && state === verification) {
        toast("Discrepancy saved", "ok");
        render();
      }
    } catch (error) {
      if (feedback.isConnected) feedback.textContent = error.message || "The discrepancy could not be saved.";
    } finally {
      release();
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
            <button class="btn btn--primary" id="verify-upload-revised-btn" type="button">Upload revised document</button>
            ${sampleButton("revised-file")}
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
    const release = working(retry);
    if (!release) return;
    status.textContent = "Comparing the uploaded revision…";
    try {
      verification.revisedComparison = await api.compareDocuments(verification.loanId, baseline, artifactId);
      if (status.isConnected && state === verification) await renderStep9();
    } catch {
      if (status.isConnected) status.textContent = "Comparison could not load. Retry using the uploaded PDF.";
    } finally {
      release();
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

  wireSample("revised-file", () => {
    const kind = document.getElementById("revised-kind").value;
    return [kind, kind === "loan_estimate" && state.doc2Kind === "loan_estimate" ? 3 : 2];
  });
  document.getElementById("verify-upload-revised-btn")?.addEventListener("click", async (event) => {
    const input = document.getElementById("revised-file");
    const kind = document.getElementById("revised-kind").value;
    const baseline = kind === state.doc2Kind ? state.doc2ArtifactId : kind === "loan_estimate" ? state.doc1ArtifactId : null;
    if (!baseline) {
      fieldError(input, "Upload the earlier document of this type before comparing a revision.");
      return;
    }
    await uploadDisclosure(event.currentTarget, input, kind, art => {
      verification.revisedDocument = {baseline, artifactId:art.artifact_id, kind};
      verification.revisedComparison = null;
      return renderStep9(true);
    });
  });

  if (state.revisedComparison) {
    const { changed, removed, summary } = state.revisedComparison;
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
          ${removed.filter(feeAmount).map((fee) => `<p><strong>${esc(rowLabel(fee))}: ${displayValue(fee.value, fee.json_pointer)}</strong> is no longer listed.</p>`).join("")}
          ${changed.length ? `<table class="verify__table">
            <caption>Changes in the revised ${documentLabel}</caption>
            <thead><tr><th>Changed field</th><th>Earlier</th><th>Revised</th></tr></thead>
            <tbody>${changed.map((change) => `<tr><td>${esc(rowLabel(change))}</td>
              <td>${extractedCell(change.before, change.json_pointer, change.before_status)}</td><td>${extractedCell(change.after, change.json_pointer, change.after_status)}</td></tr>`).join("")}</tbody>
          </table>` : "<p>No comparable fields changed.</p>"}
          <p class="quiet">Missing values are not zero. Ask for confirmation before treating a discrepancy as resolved.</p>
        </div>
      </section>
      <div class="form-actions">
        <button class="btn btn--primary" id="verify-finish" type="button">Start another comparison</button>
      </div>
    `);
    showTop();
    document.getElementById("verify-finish")?.addEventListener("click", async () => {
      state = newVerification();
      rememberComparison(null);
      await render();
      focusHeading();
    });
  }
  if (comparePending) await compareRevision();
}

/* ── helpers ───────────────────────────────────────────────────────────── */

function fieldRow(id, label, value, hint, type = "text") {
  if (type === "textarea") {
    return `<label class="field" for="${id}">
      <span>${esc(label)}</span>
      <textarea id="${id}" name="${id}" aria-describedby="${id}-hint ${id}-error">${esc(value)}</textarea>
      <span class="hint" id="${id}-hint">${esc(hint)}</span>
      <span class="error" id="${id}-error" role="alert"></span>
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
    <input id="${id}" name="${id}" type="${type}" value="${esc(value)}" aria-describedby="${id}-hint ${id}-error">
    <span class="hint" id="${id}-hint">${esc(hint)}</span>
    <span class="error" id="${id}-error" role="alert"></span>
  </label>`;
}
