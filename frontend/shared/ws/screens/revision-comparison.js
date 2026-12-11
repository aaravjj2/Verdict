import { api, errorNotice, esc, percent, plainMoney, signedMoney } from "../core.js";
import { openEvidenceInspector } from "../evidence-inspector.js";

const groups = [
  ["Loan terms", (snapshot) => snapshot.loan, [
    ["Loan amount", "principal_minor"], ["Interest rate", "note_rate_pct", "rate"],
    ["Monthly principal and interest", "payment_minor"], ["Term", "term_months", "months"],
  ]],
  ["Closing Disclosure figures recorded in the case", (snapshot) => snapshot.disclosures?.cd?.disclosed, [
    ["APR", "apr_pct", "rate"], ["Amount financed", "amount_financed_minor"],
    ["Finance charge", "finance_charge_minor"],
  ]],
  ["Recorded adjustment", (snapshot) => snapshot, [["Cure credit", "cure_credit_minor"]]],
];

const versionsOf = (data) => [...(data.loan.versions || [])].sort((a, b) => b.version - a.version);
const signed = (number) => number < 0 ? "−" : number > 0 ? "+" : "";

function rateUnits(value) {
  const match = /^(\d+)(?:\.(\d{1,8}))?$/.exec(String(value ?? ""));
  return match ? BigInt(match[1] + (match[2] || "").padEnd(8, "0")) : null;
}

export function revisionMovement(previous, current, format) {
  if (format === "rate") {
    const from = rateUnits(previous);
    const to = rateUnits(current);
    if (from === null || to === null) return "—";
    const delta = to - from;
    const exact = (delta < 0n ? -delta : delta).toString().padStart(9, "0");
    const fraction = exact.slice(-8).replace(/0+$/, "");
    return `${signed(delta)}${exact.slice(0, -8)}${fraction ? "." + fraction : ""} pp`;
  }
  if (!Number.isSafeInteger(previous) || !Number.isSafeInteger(current)) return "—";
  const delta = current - previous;
  if (!Number.isSafeInteger(delta)) return "—";
  return format === "months" ? `${signed(delta)}${Math.abs(delta)} months` : signedMoney(delta);
}

function recorded(value, format) {
  if (format === "rate") return rateUnits(value) === null ? "—" : percent(value);
  if (!Number.isSafeInteger(value)) return "—";
  return format === "months" ? `${value} months` : plainMoney(value);
}

function sourceReceipt(version, artifacts) {
  const cause = String(version.cause || "");
  const [event, id] = cause.split(":", 2);
  const applied = event === "evidence.received" && artifacts.some((artifact) => artifact.artifact_id === id);
  const label = applied ? "Disclosure applied" : event === "commit" ? "Approved correction"
    : event === "loan.created" ? "Loan Estimate baseline" : event === "loan.draft_updated" ? "Draft terms recorded" : cause;
  return `<details class="tech"><summary>v${esc(version.version)} · ${esc(label)}</summary>
    <p class="fine">Snapshot SHA-256 <code class="revision-hash">${esc(version.snapshot_hash)}</code></p>
    ${event === "commit" ? `<p class="fine">Proposal <code>${esc(id)}</code></p>` : ""}
    ${applied ? `<button class="btn btn--quiet" type="button" data-revision-source="${esc(id)}">Inspect original disclosure</button>` : ""}
  </details>`;
}

function comparisonTable(previous, current, artifacts) {
  return `<table class="dt dt--revision">
    <caption class="sr-only">Financial terms recorded in case revisions v${esc(previous.version)} and v${esc(current.version)}</caption>
    <thead><tr><th scope="col">Recorded value</th><th scope="col" class="num">v${esc(previous.version)}</th><th scope="col" class="num">v${esc(current.version)}</th><th scope="col" class="num">Change</th></tr></thead>
    ${groups.map(([group, pick, fields]) => {
      const before = pick(previous.snapshot);
      const after = pick(current.snapshot);
      return `<tbody><tr class="revision-group"><th scope="rowgroup" colspan="4">${esc(group)}</th></tr>
      ${fields.map(([label, key, format]) => {
        const from = before?.[key], to = after?.[key];
        const delta = revisionMovement(from, to, format);
        return `<tr><th scope="row">${esc(label)}</th>
          <td data-label="v${esc(previous.version)}" class="num">${esc(recorded(from, format))}</td>
          <td data-label="v${esc(current.version)}" class="num">${esc(recorded(to, format))}</td>
          <td data-label="Change" class="num">${esc(delta)}</td></tr>`;
      }).join("")}</tbody>`;
    }).join("")}
  </table>
  <p class="fine">A dash means the revision did not record a comparable value. Rate changes are in percentage points. Reconciliation results appear separately below.</p>
  <div class="revision-receipts">${sourceReceipt(previous, artifacts)}${sourceReceipt(current, artifacts)}</div>`;
}

export function revisionComparison(data) {
  const versions = versionsOf(data);
  const options = (selected) => versions.map(({ version }) => `<option value="${esc(version)}"${version === selected ? " selected" : ""}>v${esc(version)}${version === data.loan.version ? " (current)" : ""}</option>`).join("");
  return `<section class="revisions" aria-labelledby="revision-comparison-title" data-revision-comparison>
    <div class="txn__head"><div><h2 id="revision-comparison-title" tabindex="-1">Financial revision comparison</h2>
      <p class="fine">Compare the terms stored in two case snapshots, including any draft or approved changes. Original disclosures may show different figures.</p></div>
    </div>
    ${versions.length < 2 ? '<p class="fine">A comparison is available after this case has a second recorded revision.</p>' : `
      <div class="revision-controls">
        <label class="field"><span>Earlier revision</span><select data-revision-before>${options(versions[1].version)}</select></label>
        <label class="field"><span>Later revision</span><select data-revision-after>${options(versions[0].version)}</select></label>
      </div>
      <div data-revision-result aria-live="polite"></div>`}
  </section>`;
}

export function wireRevisionComparison(data, selection) {
  const root = document.querySelector("[data-revision-comparison]");
  const output = root?.querySelector("[data-revision-result]");
  if (!output) return;
  const before = root.querySelector("[data-revision-before]");
  const after = root.querySelector("[data-revision-after]");
  const versions = versionsOf(data);
  const loanId = data.loan.loan_id;
  if (selection.loanId === loanId) {
    if (versions.some(({ version }) => version === selection.from)) before.value = selection.from;
    if (versions.some(({ version }) => version === selection.to)) after.value = selection.to;
  }
  let request = 0;
  async function compare() {
    const run = ++request;
    const from = Number(before.value), to = Number(after.value);
    Object.assign(selection, { loanId, from, to });
    if (from >= to) {
      output.innerHTML = '<p class="fine">Choose an earlier revision below the later revision number.</p>';
      return;
    }
    output.innerHTML = '<p class="fine">Reading the recorded snapshots…</p>';
    try {
      const pair = await Promise.all([api.loanVersion(loanId, from), api.loanVersion(loanId, to)]);
      if (!output.isConnected || run !== request) return;
      if (pair.some((record, index) => record.loan_id !== loanId || record.version !== [from, to][index]
          || record.snapshot_hash !== versions.find(({ version }) => version === record.version)?.snapshot_hash)) {
        throw new Error("The revision response did not match the case history.");
      }
      output.innerHTML = comparisonTable(...pair, data.artifacts);
    } catch (error) {
      if (!output.isConnected || run !== request) return;
      output.innerHTML = `${errorNotice(error)}<button class="btn" type="button" data-revision-retry>Retry snapshot read</button>`;
    }
  }
  before.addEventListener("change", compare);
  after.addEventListener("change", compare);
  output.addEventListener("click", (event) => {
    const source = event.target.closest("[data-revision-source]");
    if (source) openEvidenceInspector({ artifactId: source.dataset.revisionSource, loanId });
    if (event.target.closest("[data-revision-retry]")) compare();
  });
  compare();
  return (version) => {
    const index = versions.findIndex((record) => record.version === version);
    if (index < 0 || index === versions.length - 1) return;
    after.value = version;
    before.value = versions[index + 1].version;
    compare();
    root.querySelector("h2").focus();
  };
}
