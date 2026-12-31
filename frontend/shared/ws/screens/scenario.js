import { api, esc, plainMoney, signedMoney, errorNotice } from "../core.js";
import { fromMinor } from "../../../lib/format.js";
import { revisionMovement } from "./revision-comparison.js";
import { ruleTitle } from "./investigation-exam.js";

export function scenarioInputs(preview) {
  if (!preview?.policy_preview?.allowed) return null;
  const inputs = {};
  for (const op of preview.suggested_ops) {
    if (op.op === "set_cure_credit") inputs.cure_credit_minor = op.amount_minor;
    else if (op.op === "set_disclosed_terms") {
      inputs.disclosed_apr_pct = op.apr_pct;
      inputs.finance_charge_minor = op.finance_charge_minor;
      inputs.amount_financed_minor = op.amount_financed_minor;
    } else if (op.op === "set_fee_amount" && op.disclosure === "cd" && op.fee_key === "origination_fee") {
      inputs.origination_fee_minor = op.amount_minor;
    } else return null;
  }
  return Object.keys(inputs).length ? inputs : null;
}

export function matchesCorrection(preview, scenario) {
  const inputs = scenarioInputs(preview);
  return inputs && preview.evaluation_id === scenario.evaluation_id && preview.expected_version === scenario.loan_version
    && preview.loan_id === scenario.loan_id && Object.keys(inputs).length === Object.keys(scenario.inputs).length
    && Object.entries(inputs).every(([key, value]) => scenario.inputs[key] === value);
}

export function readAmount(text) {
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(text)) throw new Error("Enter dollars with up to two decimal places, without commas.");
  const [whole, fraction = ""] = text.split(".");
  return Number(whole + fraction.padEnd(2, "0"));
}

export function inputRows(fields, inputs) {
  return fields.filter(([key]) => Object.hasOwn(inputs, key)).map(([key, label, current]) => {
    const proposed = inputs[key];
    const rate = key.endsWith("_pct");
    const display = v => rate ? v == null ? "—" : v + "%" : plainMoney(v);
    return {label, before: display(current), after: display(proposed), change: revisionMovement(current, proposed, rate ? "rate" : "money")};
  });
}

export function consequences(result, pinned) {
  const blockers = result.proposed_findings.filter(f => f.blocking);
  return `<p><b>Hypothetical · ${esc(result.status.replaceAll("_"," "))}</b> · ${blockers.length} blocking</p>
    <div class="sim-scroll" tabindex="0" role="region" aria-label="Scenario results"><table>
    <thead><tr><th>Proposed inputs</th><th>Current</th><th>Proposed</th><th>Change</th>${pinned ? "<th>Pinned</th>" : ""}</tr></thead>
    <tbody>${result.inputRows.map(row => `<tr><th>${esc(row.label)}</th><td>${esc(row.before)}</td><td>${esc(row.after)}</td><td>${esc(row.change)}</td>
      ${pinned ? `<td>${esc(pinned.inputRows.find(r => r.label === row.label)?.after ?? row.before)}</td>` : ""}</tr>`).join("")}
    ${pinned ? pinned.inputRows.filter(row => !result.inputRows.some(r => r.label === row.label)).map(row => `<tr><th>${esc(row.label)}</th><td>${esc(row.before)}</td><td>${esc(row.before)}</td><td>Unchanged</td><td>${esc(row.after)}</td></tr>`).join("") : ""}
    </tbody><tbody><tr><th colspan="${pinned ? 5 : 4}">Recalculated results</th></tr>
    ${result.line_items.map(row => {
      const rate = row.label.includes("(%)") || row.label.includes("(pp)");
      const format = v => rate ? v ?? "—" : plainMoney(v);
      return `<tr><th>${esc(row.label.replace(" (cents)", ""))}</th><td>${esc(format(row.current))}</td><td>${esc(format(row.proposed))}</td><td>${esc(rate ? format(row.change) : row.change == null ? "—" : signedMoney(row.change))}</td>
        ${pinned ? `<td>${esc(format(pinned.line_items.find(r => r.label === row.label)?.proposed))}</td>` : ""}</tr>`;
    }).join("")}</tbody></table></div>
    ${result.proposed_findings.filter(f => f.blocking || result.affected_findings.includes(f.rule_id)).sort((a,b) => Number(b.blocking) - Number(a.blocking)).map(f =>
      `<p class="fine ${f.blocking ? "sim-blocking" : ""}"><b>${esc(ruleTitle(f.rule_id))}</b> · ${esc(f.status)} · ${f.blocking ? "Still blocking" : "Nonblocking"}${result.affected_findings.includes(f.rule_id) ? " · changed" : ""}</p>`).join("")}`;
}

export function wireScenario({ loan, evaluation, selected }, canPrepare, prepare) {
  const host = document.querySelector("[data-scenario]");
  if (!host || !evaluation?.is_current) return;
  const s = loan.snapshot, cd = s.disclosures?.cd, d = cd?.disclosed || {};
  const fee = cd?.fees?.find(f => f.fee_key === "origination_fee");
  const fields = [
    ["cure_credit_minor", "Cure credit", s.cure_credit_minor],
    ["finance_charge_minor", "Disclosed finance charge", d.finance_charge_minor],
    ["disclosed_apr_pct", "Disclosed APR (%)", d.apr_pct],
    ["amount_financed_minor", "Disclosed amount financed", d.amount_financed_minor],
    ["origination_fee_minor", "Origination fee", fee?.amount_minor],
    ["loan_amount_minor", "Loan principal", s.loan.principal_minor],
    ["note_rate_pct", "Note rate (%)", s.loan.note_rate_pct],
    ["lender_credit_minor", "Lender credit · reference only", d.lender_credit_minor],
  ].filter(([key]) => key !== "origination_fee_minor" || fee);
  host.innerHTML = `<details class="sim"><summary>Explore a financial scenario <span>Hypothetical · v${esc(loan.version)}</span></summary>
    <form><p class="fine">Selected finding · ${esc(ruleTitle(evaluation.findings.find(f => f.finding_id === selected)?.rule_id))}</p><p>Enter only the figures you want to replace. Blank fields keep the current terms. No changes are saved.</p>
    <p class="fine">A new loan amount or note rate is previewed with the payment that repays it. Lender credit is for reference. Closing costs and cash to close are not projected.</p>
    <div class="sim-fields">${fields.map(([key,label,value]) => `<label>${esc(label)}
      <span>Current · ${esc(key.endsWith("_pct") ? value == null ? "—" : value+"%" : plainMoney(value))}</span>
      <input name="${key}" inputmode="decimal" placeholder="Proposed ${key.endsWith("_pct") ? "%" : "USD"}"></label>`).join("")}</div>
    <div class="sim-buttons"><button class="btn btn--primary">Preview differences</button>
    ${canPrepare ? '<button type="button" class="btn" data-suggest>Fill server correction</button>' : ""}
    <button type="reset" class="btn">Clear</button></div></form>
    <div role="status" class="sim-result"></div></details>`;
  const form = host.querySelector("form"), result = host.querySelector('[role="status"]');
  let revision = 0, pinned;
  const pin = document.createElement("button");
  pin.type = "button";
  pin.className = "btn";
  pin.hidden = true;
  pin.textContent = "Remove pinned comparison";
  form.querySelector(".sim-buttons").append(pin);
  pin.onclick = () => {
    pinned = null;
    pin.hidden = true;
    form.oninput();
  };
  form.oninput = form.onreset = () => { revision++; result.replaceChildren(); };
  const suggestion = host.querySelector("[data-suggest]");
  if (suggestion) suggestion.onclick = async () => {
    const token = ++revision;
    result.textContent = "Checking authorized operations…";
    try {
      const preview = await api.correctionPreview(loan.loan_id);
      if (revision !== token) return;
      const values = scenarioInputs(preview);
      if (!values || preview.evaluation_id !== evaluation.evaluation_id) throw new Error("No matching correction for this evaluation.");
      form.reset();
      for (const [k,v] of Object.entries(values)) form.elements[k].value = k.endsWith("_pct") ? v : fromMinor(v);
      form.requestSubmit();
    } catch (e) { if (token === revision) result.innerHTML = errorNotice(e); }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    const token = ++revision;
    result.textContent = "Recalculating…";
    try {
      const inputs = {};
      for (const [key, raw] of new FormData(form)) {
        if (raw.trim()) inputs[key] = key.endsWith("_pct") ? raw.trim() : readAmount(raw.trim());
      }
      if (!Object.keys(inputs).length) throw new Error("Enter at least one proposed figure.");
      const [scenario, preview] = await Promise.all([api.scenario(loan.loan_id, inputs),
        canPrepare ? api.correctionPreview(loan.loan_id).catch(() => null) : null]);
      if (token !== revision) return;
      if (scenario.evaluation_id !== evaluation.evaluation_id || scenario.loan_version !== loan.version) throw new Error("The case changed. Refresh before comparing.");
      scenario.inputs = inputs;
      scenario.inputRows = inputRows(fields, inputs);
      result.innerHTML = consequences(scenario, pinned) + (matchesCorrection(preview, scenario)
        ? '<button class="btn btn--primary" type="button">Review matching correction</button>'
        : canPrepare && preview == null
          ? '<p>This scenario could not be compared with the authorized correction. Preview again.</p>'
          : '<p>Exploration only. Only an exact match to an authorized correction can enter review.</p>');
      const button = result.querySelector("button");
      if (button) button.onclick = () => prepare(button, scenario);
      const save = document.createElement("button");
      save.type = "button";
      save.className = "btn";
      save.textContent = pinned ? "Replace pinned comparison" : "Pin for comparison";
      save.onclick = () => {
        pinned = scenario;
        pin.hidden = false;
        save.textContent = "Pinned for this view";
        save.disabled = true;
        form.querySelector("input").focus();
        result.replaceChildren();
      };
      result.append(" ", save);
      result.scrollIntoView({block:"nearest"});
    } catch (e) { if (token === revision) result.innerHTML = errorNotice(e); }
  };
}
