import { api, apiUrl, can, dateTime, errorNotice, esc, percent, plainMoney, titleCase, wireRetry } from "../core.js";
import { openEvidenceInspector } from "../evidence-inspector.js";
import { revisionMovement } from "./revision-comparison.js";

const metrics = [
  ["Cash to close", "money", "/estimated_cash_to_close_minor", "/cash_to_close_minor"],
  ["Closing costs", "money", "/estimated_closing_costs_minor", "/closing_costs_minor"],
  ["Loan amount", "money", "/loan_amount_minor"],
  ["Interest rate", "rate", "/note_rate_pct"],
  ["APR", "rate", "/apr_pct"],
  ["Monthly mortgage insurance", "money", "/mortgage_insurance_minor"],
  ["Lender credits", "money", "/lender_credits_minor"],
  ["Finance charge", "money", "/finance_charge_minor"],
  ["Amount financed", "money", "/amount_financed_minor"],
  ["Term", "months", "/loan_term_months"],
];

const available = (data) => data.artifacts.filter((artifact) => artifact.mime === "application/pdf"
  && ["loan_estimate", "closing_disclosure"].includes(artifact.kind)
  && ["APPLIED", "EVIDENCE_ONLY"].includes(artifact.state) && artifact.field_count > 0)
  .sort((a, b) => String(b.received_at).localeCompare(String(a.received_at)));
const label = (artifact) => titleCase(artifact.kind.replaceAll("_", " "));

export function disclosureRows(left, right) {
  function fieldFor(evidence, lePointer, cdPointer) {
    const pointer = evidence.kind === "loan_estimate" ? lePointer : cdPointer;
    const structure = ["/apr_pct", "/finance_charge_minor", "/amount_financed_minor"].includes(pointer)
      ? `/${evidence.kind}/disclosed${pointer}` : null;
    const fields = evidence.fields.filter((field) => (field.source_region?.json_pointer === pointer
      || structure && field.source_region?.json_pointer === structure)
      && ["public", "internal"].includes(field.taint?.sensitivity));
    return fields.length === 1 ? fields[0] : null;
  }
  const rows = metrics.map(([name, format, le, cd = le]) => {
    const earlier = fieldFor(left, le, cd);
    const later = fieldFor(right, le, cd);
    const before = valueOf(earlier, format), after = valueOf(later, format);
    const comparable = before !== null && after !== null;
    const changed = comparable && (format === "rate" ? canonicalRate(before) !== canonicalRate(after) : before !== after);
    return { name, format, earlier, later, before, after, comparable, changed };
  }).filter((row) => row.earlier || row.later);

  const a = feeIndex(left), b = feeIndex(right);
  const bothKeyed = [a,b].every(index => [...index.keys()].some(key => !key.startsWith("section:")));
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const first = a.get(key), second = b.get(key);
    const byLabel = key.startsWith("section:");
    if (byLabel && (!first || !second)) continue;
    const earlier = first?.amount_minor, later = second?.amount_minor;
    const before = valueOf(earlier, "money"), after = valueOf(later, "money");
    const comparable = before !== null && after !== null;
    const oneSide = bothKeyed && (!a.has(key) || !b.has(key)) && (before !== null || after !== null)
      ? (a.has(key) ? "First PDF only" : "Second PDF only") : "";
    const name = second?.label?.normalized_value || first?.label?.normalized_value || key.replaceAll("_", " ");
    rows.push({name: byLabel ? `${name} · Section ${first.section.normalized_value}` : name, format:"money", earlier, later, before, after, comparable, oneSide,
      changed: comparable && before !== after});
  }
  return rows.sort((x,y) => Number(y.changed || !!y.oneSide) - Number(x.changed || !!x.oneSide));
}

// Row numbers shift when a fee is added. Official forms need a unique matching section and name; the server says the name.
function feeIndex(record) {
  const groups = new Map(), index = new Map();
  for (const field of record.fields) {
    const match = /^\/(loan_estimate|closing_disclosure)\/fees\/(\d+)\/(fee_key|amount_minor|label|section)$/.exec(field.source_region?.json_pointer);
    if (!match || match[1] !== record.kind || !["internal","public"].includes(field.taint?.sensitivity)) continue;
    const [, , id, part] = match;
    const group = groups.get(id) || {};
    group[part] = part in group ? null : field;
    groups.set(id,group);
  }
  for (const group of groups.values()) {
    const known = field => ["extracted","confirmed"].includes(field?.extraction_status);
    if (!known(group.label)) delete group.label;
    let key = group.fee_key?.normalized_value;
    if ("fee_key" in group) {
      if (typeof key !== "string" || !key || !known(group.fee_key)) continue;
    } else {
      if (!known(group.section) || !group.section.normalized_value || !group.label?.normalized_value) continue;
      key = `section:${group.label.fee_name || `${group.section.normalized_value}:${group.label.normalized_value}`}`;
    }
    index.set(key, index.has(key) ? null : group);
  }
  return index;
}

const canonicalRate = (value) => String(value).replace(/^(0+)(?=\d)/, "").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");

function valueOf(field, format) {
  if (!field || !["extracted", "confirmed"].includes(field.extraction_status)) return null;
  const value = field.normalized_value;
  if (format === "rate") return /^\d+(\.\d{1,8})?$/.test(String(value ?? "")) ? value : null;
  return Number.isSafeInteger(value) ? value : null;
}

export function disclosureStudio(data) {
  const pdfs = available(data);
  if (!can("artifact.read") || pdfs.length < 2) return "";
  const options = (selected) => pdfs.map((artifact) => {
    const file = String(artifact.source || "").replace(/^upload:/, "");
    return `<option value="${esc(artifact.artifact_id)}"${artifact === selected ? " selected" : ""}>${esc(label(artifact))} · ${esc(file || artifact.artifact_id)} · ${esc(dateTime(artifact.received_at))} · ${esc(artifact.applied_to_version ? `applied v${artifact.applied_to_version}` : "evidence")}</option>`;
  }).join("");
  const left = pdfs.find((artifact) => artifact.kind === "loan_estimate") || pdfs[1];
  const right = pdfs.find((artifact) => artifact !== left && artifact.kind === "closing_disclosure") || pdfs.find((artifact) => artifact !== left);
  return `<section class="revisions disclosure-studio" aria-labelledby="disclosure-studio-title" data-disclosure-studio>
    <div class="txn__head"><div><h2 id="disclosure-studio-title">Compare original disclosures</h2>
    <p class="fine">Choose two PDFs to inspect the source documents and compare extracted financial fields. The case record above shows which terms govern.</p></div></div>
    <form class="revision-controls studio-controls">
      <label class="field"><span>First document</span><select name="First">${options(left)}</select></label>
      <label class="field"><span>Second document</span><select name="Second">${options(right)}</select></label>
      <button class="btn btn--primary" type="submit">Compare PDFs</button>
    </form>
    <p data-studio-status role="status"></p><div data-studio-result></div>
  </section>`;
}

export function wireDisclosureStudio(data, selection) {
  const root = document.querySelector("[data-disclosure-studio]");
  if (!root) return;
  const form = root.querySelector("form");
  const status = root.querySelector("[data-studio-status]");
  const result = root.querySelector("[data-studio-result]");
  const loanId = data.loan.loan_id;
  const [first, second] = ["First", "Second"].map((name) => form.elements.namedItem(name));
  const ids = new Set(available(data).map((artifact) => artifact.artifact_id));
  if (selection.loanId === loanId && ids.has(selection.first) && ids.has(selection.second)) {
    first.value = selection.first;
    second.value = selection.second;
  }
  let generation = 0;
  form.addEventListener("change", () => {
    generation += 1;
    result.replaceChildren();
    status.textContent = "";
    Object.assign(selection, { loanId, first: first.value, second: second.value, compared: false });
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const request = ++generation;
    const pair = [first.value, second.value];
    result.replaceChildren();
    if (pair[0] === pair[1] || !pair.every((id) => ids.has(id))) {
      status.textContent = "Choose two different disclosure PDFs.";
      return;
    }
    status.textContent = "Reading both disclosure records…";
    try {
      const evidence = await Promise.all(pair.map((id) => api.evidence(id)));
      if (!root.isConnected || request !== generation) return;
      if (evidence.some((record, i) => record.artifact_id !== pair[i] || record.loan_id !== loanId
        || record.mime !== "application/pdf" || !record.view_url?.startsWith(`/v1/artifacts/${pair[i]}/content?`))) {
        throw new Error("The disclosure evidence did not match the selected case.");
      }
      const rows = disclosureRows(...evidence);
      renderComparison(result, evidence, rows, loanId, status);
      Object.assign(selection, { loanId, first: pair[0], second: pair[1], compared: true });
      status.textContent = rows.some((row) => row.comparable)
        ? `${rows.filter((row) => row.changed).length} matched values changed · ${rows.filter(row => row.oneSide).length} fees listed on one PDF only.`
        : "The selected PDFs have no comparable financial values. You can still inspect the originals.";
    } catch (error) {
      if (!root.isConnected || request !== generation) return;
      status.textContent = "";
      result.innerHTML = errorNotice(error, { retry: "Try again" });
      wireRetry(() => form.requestSubmit());
    }
  });
  if (selection.loanId === loanId && selection.compared && ids.has(selection.first) && ids.has(selection.second)) form.requestSubmit();
}

function renderComparison(host, evidence, rows, loanId, status) {
  const display = (value, format) => value === null ? "Unavailable" : format === "rate" ? percent(value)
    : format === "money" ? plainMoney(value) : `${value} months`;
  const names = ["First document", "Second document"];
  const cell = (field, value, format, side) => `<td data-label="${names[side]}">
    <span>${esc(display(value, format))}</span>
    ${field ? `<small class="fine">${esc(titleCase(field.extraction_status || "Unknown"))} · ${esc(titleCase(field.review_status || "Pending"))}</small>
      <button class="linkish" type="button" data-studio-field="${esc(field.field_id)}" data-studio-side="${side}" aria-label="Inspect ${esc(names[side].toLowerCase())} source for ${esc(field.source_region.json_pointer)}">Source${field.source_region.page ? ` · p. ${esc(field.source_region.page)}` : ""}</button>` : ""}
  </td>`;
  host.innerHTML = `
    <div class="studio-pdfs">${evidence.map((record, i) => {
      const url = apiUrl(record.view_url);
      return `<section class="studio-pdf" aria-label="${names[i]}">
        <h3>${names[i]} · ${esc(label(record))}</h3>
        ${new URL(url, location.href).origin === location.origin ? `<iframe loading="lazy" src="${esc(url)}#navpanes=0" title="${names[i]} · original ${esc(label(record))}"></iframe>` : ""}
        <a class="btn btn--quiet" href="${esc(url)}" target="_blank" rel="noopener">Open original PDF ↗</a>
      </section>`;
    }).join("")}</div>
    ${rows.length ? `<div class="studio-tools"><label class="field studio-search"><span>Find a financial field</span><input type="search"></label>
    <label class="field"><span>Show</span><select data-studio-mode><option value="">All fields</option>
      <option value="changed">Differences</option><option value="missing">Unavailable pairs</option></select></label>
    <button type="button" class="btn" data-studio-next>Next difference</button>
    <a class="btn" href="#/loans/${esc(loanId)}/correction/scenario">Explore current terms</a></div>
    <p class="fine" role="status" data-studio-summary></p>
    <table class="dt dt--revision studio-fields"><caption class="sr-only">Selected disclosure values</caption>
      <thead><tr><th scope="col">Financial field</th><th scope="col">First document</th><th scope="col">Second document</th><th scope="col">Comparison</th></tr></thead>
      <tbody>${rows.map((row) => `<tr tabindex="-1" data-pair="${row.changed || row.oneSide ? "changed" : row.comparable ? "match" : "missing"}" data-studio-row="${esc(row.name.toLowerCase())}"><th scope="row">${esc(row.name)}</th>
        ${cell(row.earlier, row.before, row.format, 0)}${cell(row.later, row.after, row.format, 1)}
        <td data-label="Comparison">${row.changed ? esc(revisionMovement(row.before, row.after, row.format)) : row.oneSide || (row.comparable ? "Matches" : "Unavailable")}</td></tr>`).join("")}</tbody>
    </table><p class="fine" data-studio-empty hidden>No financial fields match this search.</p>` : ""}`;
  if (!rows.length) return;
  const search = host.querySelector("input"), mode = host.querySelector("[data-studio-mode]");
  const next = host.querySelector("[data-studio-next]");
  const entries = [...host.querySelectorAll("[data-studio-row]")];
  let differences, position;
  function filter() {
    const query = search.value.toLowerCase().trim();
    entries.forEach(entry => {
      entry.hidden = !entry.dataset.studioRow.includes(query) || Boolean(mode.value && mode.value !== entry.dataset.pair);
    });
    const visible = entries.filter(entry => !entry.hidden);
    differences = visible.filter(entry => entry.dataset.pair === "changed");
    position = 0;
    next.disabled = !differences.length;
    host.querySelector("[data-studio-empty]").hidden = Boolean(visible.length);
    host.querySelector("[data-studio-summary]").textContent = `${visible.length} shown · ${differences.length} differences. Fees match by key, or by section and a name used once. A minus sign on cash to close means it is paid to the borrower. Unpaired amounts have no calculated change. Source links open the recorded field. Page numbers appear only when recorded.`;
  }
  search.oninput = mode.onchange = filter;
  next.onclick = () => {
    const entry = differences[position++ % differences.length];
    entry.focus();
    entry.scrollIntoView({block:"center"});
  };
  filter();
  host.querySelectorAll("[data-studio-field]").forEach((button) => {
    button.addEventListener("click", async () => {
      const opened = await openEvidenceInspector({
        artifactId: evidence[Number(button.dataset.studioSide)].artifact_id,
        fieldId: button.dataset.studioField, loanId,
      });
      if (!opened && button.isConnected) status.textContent = "The source did not open. Try again or open the original PDF.";
    });
  });
}
