/* Integrated evidence inspector: original document beside the extracted field,
 * its provenance and the deterministic records that reference it.
 *
 * Source coordinates are used only when the server recorded them. PDFs open at the
 * recorded page with the browser's own viewer; no coordinate overlay is fabricated. */
import { api, apiUrl, badge, esc, plainMoney, plural, sheet, titleCase, toast } from "./core.js";

const sensitive = (field) => ["restricted", "npi"].includes(field?.taint?.sensitivity);
let inspectorRequest = 0;

function fieldLabel(field) {
  const pointer = field?.source_region?.json_pointer || "";
  return titleCase(pointer.split("/").filter(Boolean).pop()?.replaceAll("_", " ") || "Field");
}

export function financialFieldValue(item) {
  if (sensitive(item)) return "Masked";
  const pointer = item?.source_region?.json_pointer || "";
  if (pointer.endsWith("_minor") && Number.isSafeInteger(item?.normalized_value)) {
    return plainMoney(item.normalized_value);
  }
  return String(item?.normalized_value ?? "—");
}

function rawDocument(evidence, targetFieldId) {
  const rows = (evidence.fields || []).map((field) => {
    const restricted = sensitive(field);
    const active = field.field_id === targetFieldId;
    return `<tr class="${active ? "is-focus" : ""}">
      <td class="mono fine">${esc(field.source_region?.json_pointer || "—")}</td>
      <td>${esc(fieldLabel(field))}</td>
      <td class="mono">${restricted ? "Masked" : esc(String(field.normalized_value ?? field.display_text_escaped ?? "—")).slice(0, 120)}</td>
      <td>${esc(field.extraction_status)}</td>
    </tr>`;
  }).join("");
  return `<div class="inspector__raw">
    <table class="dt dt--mini"><caption class="sr-only">Extracted fields in this artifact</caption>
      <thead><tr><th>JSON pointer</th><th>Field</th><th>Value</th><th>Extraction</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="4">No fields were extracted from this artifact.</td></tr>'}</tbody></table></div>`;
}

function sourcePane(evidence, page, targetFieldId) {
  if (evidence.mime === "application/pdf" && evidence.view_url) {
    const source = apiUrl(evidence.view_url);
    const at = `#page=${page || 1}&navpanes=0`;
    return `<div class="inspector__doc">
      ${new URL(source, location.href).origin === location.origin
        ? `<iframe class="inspector__frame" src="${esc(source)}${esc(at)}" title="Original document"></iframe>` : ""}
      <p class="inspector__docbar">
        <span class="fine mono">Page ${esc(page || 1)}${page == null ? " (not recorded; opening at page 1)" : ""}</span>
        <a class="btn btn--quiet" target="_blank" rel="noopener" href="${esc(source)}${esc(at)}">Open original document ↗</a>
      </p>
    </div>`;
  }
  return rawDocument(evidence, targetFieldId);
}

export async function openEvidenceInspector({ artifactId, fieldId = "", loanId = "", findingId = "" }) {
  const request = ++inspectorRequest;
  const route = location.hash;
  let evidence;
  try {
    evidence = await api.evidence(artifactId);
  } catch {
    if (request === inspectorRequest) toast("The original source could not be opened. Try again.", "bad");
    return null;
  }
  if (loanId && evidence.loan_id && evidence.loan_id !== loanId) return null;
  const field = fieldId ? (evidence.fields || []).find((item) => item.field_id === fieldId) : null;
  const page = field?.source_region?.page ?? null;
  const region = field?.source_region || {};
  const preview = (evidence.fields || []).filter((item) =>
    /amount_minor|_pct$|disclosed\//.test(item.source_region?.json_pointer || ""));
  const previewList = !field && preview.length ? `<section class="inspector__block">
      <h3>Financial fields</h3>
      <ul class="inspector__fields">${preview.slice(0, 14).map((item) => `<li>
        <span class="mono fine">${esc(item.source_region?.json_pointer || "")}</span>
        <span class="mono">${esc(financialFieldValue(item))}</span>
        <button class="linkish" type="button" data-inspector-field="${esc(item.field_id)}">${esc(fieldLabel(item))}</button>
      </li>`).join("")}</ul>
      <p class="fine">${esc(plural(preview.length, "financial field"))} among ${esc(plural((evidence.fields || []).length, "extracted field"))}. Choose a field to read its provenance.</p>
    </section>` : "";
  const related = await api.contradictions(loanId || evidence.loan_id).catch(() => null);
  if (request !== inspectorRequest || location.hash !== route) return null;
  const conflicts = (related?.items || []).filter((item) =>
    (item.sources || []).some((source) => source.field_id === (fieldId || field?.field_id)));
  const facts = field ? `
    <dl class="ea__facts">
      <div><dt>Extracted field</dt><dd>${esc(fieldLabel(field))}</dd></div>
      <div><dt>Original text</dt><dd>${esc(String(field.display_text_escaped || "—").slice(0, 400))}</dd></div>
      <div><dt>Normalized value</dt><dd class="mono">${sensitive(field) ? "Masked by the server" : esc(String(field.normalized_value ?? "—"))}</dd></div>
      <div><dt>Page</dt><dd>${esc(page ?? "Not recorded")}</dd></div>
      <div><dt>JSON pointer</dt><dd class="mono">${esc(region.json_pointer || "Not recorded")}</dd></div>
      <div><dt>Extraction</dt><dd>${badge(titleCase(field.extraction_status || "unknown"), field.extraction_status === "extracted" ? "ok" : "warn")}</dd></div>
      <div><dt>Review</dt><dd>${badge(titleCase(field.review_status || "pending"), field.review_status === "VALIDATED" ? "ok" : "mute")}</dd></div>
      <div><dt>Sensitivity</dt><dd>${esc(field.taint?.sensitivity || "internal")}</dd></div>
    </dl>` : `<p class="fine">Select a cited field in the document or open this artifact from a finding to see its provenance.</p>`;

  const conflictList = conflicts.length ? `<section class="inspector__block">
      <h3>Cross-document conflict</h3>
      <ul class="inspector__conflicts">${conflicts.map((item) => `<li>
        <p><strong>${esc(item.label)}</strong> · ${badge(titleCase(item.classification.replaceAll("_", " ")), item.classification === "CONFIRMED_CONFLICT" ? "bad" : "warn")}</p>
        <p class="fine">${esc(item.explanation)}${Number.isSafeInteger(item.financial_impact_minor) ? ` Difference ${esc(plainMoney(item.financial_impact_minor))}.` : ""}</p>
      </li>`).join("")}</ul></section>` : "";

  const findingAction = findingId
    ? `<button class="btn" type="button" data-inspector-finding="${esc(findingId)}">Open the linked finding →</button>` : "";

  const { close } = sheet({
    title: "Evidence inspector",
    width: "min(1100px, 96vw)",
    cancel: "Close",
    closeOnly: true,
    focusHeading: true,
    body: `<div class="inspector" data-field-id="${esc(fieldId)}">
      <section class="inspector__source">
        <p class="panel__k">Source document · ${esc(titleCase(String(evidence.kind || "").replaceAll("_", " ")))}
          ${page != null ? ` · page ${esc(page)}` : ""}</p>
        ${sourcePane(evidence, page, fieldId)}
        <p class="fine mono">${esc(evidence.artifact_id)} · sha256 ${esc(String(evidence.sha256 || "").slice(0, 20))}… · ${esc(evidence.mime || "")}</p>
      </section>
      <aside class="inspector__meta">
        <p class="panel__k">Extracted evidence</p>
        ${facts}
        ${previewList}
        ${conflictList}
        <div class="inspector__actions">${findingAction}
          <a class="btn" href="#/loans/${esc(loanId || evidence.loan_id)}/documents">All documents</a></div>
        <p class="fine">Page and pointer come from the server's extraction record. When no coordinates exist, this view stays at page or field level rather than guessing a region.</p>
      </aside>
    </div>`,
  });
  document.querySelector("[data-inspector-finding]")?.addEventListener("click", (event) => {
    const id = event.currentTarget.dataset.inspectorFinding;
    close();
    location.hash = `#/loans/${encodeURIComponent(loanId || evidence.loan_id)}/examine/${encodeURIComponent(id)}`;
  });
  document.querySelectorAll("[data-inspector-field]").forEach((button) => {
    button.addEventListener("click", () => {
      close();
      openEvidenceInspector({ artifactId: evidence.artifact_id, fieldId: button.dataset.inspectorField, loanId: loanId || evidence.loan_id });
    });
  });
  return { evidence, field, close };
}

export default openEvidenceInspector;
