// "See the check catch a mistake": the chat's figure check, run on sample sentences with no AI model.
// The sentences are written here; their amounts come from the live record.

import { checkFigures, claimsBuyerOwes, claimsDecision, claimsWrongAmount, hasApprovedDecision, note, rememberFigures } from "./figures.js";
import { formatUsd } from "./guided.js";
import { SiteActions } from "./site-actions.js";

const CASE_REF = "SYN-DEMO-0001";
const CAPABILITY = "explain_tolerance_findings";

/** The sample answers, built from one record's amounts. */
export function sampleAnswers(data, ledger) {
  const credit = data.amounts.trid_cure_minor;
  const shortfall = data.amounts.trid_cure_shortfall_minor;
  const gap = data.amounts.finance_charge_understatement_minor;
  const owed = formatUsd(shortfall > 0 ? shortfall : credit);
  const separate = gap > 0 ? ` Separately, the disclosed finance charge is too low by ${formatUsd(gap)}.` : "";
  // A shortfall of 0 means the credit is already recorded, so nothing is left to pay.
  const say = (amount) => (shortfall === 0 ? `The required ${amount} credit to the buyer is recorded.`
    : `The lender must credit the buyer ${amount} before closing.`);
  // The usual mistake: adding two amounts that must stay apart. Move on if a record holds the sum.
  let wrong = credit + (gap > 0 ? gap : credit);
  while (!checkFigures(formatUsd(wrong), ledger).missing.length) wrong += 100;
  return {
    correct: `${say(owed)}${separate}`,
    wrong: say(formatUsd(wrong)),
    swapped: `You owe the lender ${owed}.`,
    reason: gap > 0 && gap !== credit && gap !== shortfall
      ? `The lender must credit you ${formatUsd(gap)} because the finance charge is too low.` : "",
  };
}

/** Read the record with the guided check's request and put it through the chat's ledger. */
async function readRecord() {
  const payload = await SiteActions.request(`/v1/public/cases/${CASE_REF}/${CAPABILITY}`);
  const data = payload?.data;
  if (payload?.case_ref !== CASE_REF || payload.capability !== CAPABILITY || data?.evaluation_is_current === false
    || !(data?.amounts?.trid_cure_minor > 0)) {
    throw new Error("The record holds no current amount owed.");
  }
  const ledger = new Map();
  rememberFigures(ledger, payload);
  return { ledger, approved: hasApprovedDecision(payload), samples: sampleAnswers(data, ledger) };
}

export function initTryCheck() {
  const section = document.querySelector("#try-check");
  if (!section) return;
  const text = section.querySelector("#try-check-text");
  const status = section.querySelector("#try-check-status");
  const result = section.querySelector("#try-check-result");
  let record = null;
  let latest = 0;

  const clear = () => {
    latest += 1;
    status.textContent = "";
    result.replaceChildren();
  };

  const check = async (sample) => {
    clear();
    const mine = latest;
    status.textContent = "Reading the record…";
    record ||= readRecord();
    let read;
    try {
      read = await record;
    } catch (error) {
      record = null; // the next press asks again
      if (mine === latest) status.textContent = `Could not read the record. ${error.message}`;
      return;
    }
    if (mine !== latest) return; // the visitor has moved on
    if (sample && !read.samples[sample]) {
      status.textContent = "This record has no amount for that sample.";
      return;
    }
    if (sample) text.value = read.samples[sample];
    const answer = text.value;
    const line = note(checkFigures(answer, read.ledger), claimsDecision(answer, read.approved),
      claimsBuyerOwes(answer, read.ledger), claimsWrongAmount(answer, read.ledger));
    if (!line) {
      status.textContent = "There is no amount or rate to check in this text.";
      return;
    }
    status.textContent = line.className.includes("--warn") ? "Checked. The check found a problem." : "Checked. The check raised no warning.";
    result.replaceChildren(line);
  };

  for (const button of section.querySelectorAll("[data-sample]")) {
    button.addEventListener("click", () => check(button.dataset.sample));
  }
  section.querySelector("#try-check-run").addEventListener("click", () => check());
  text.addEventListener("input", clear); // an old note must not sit under new words
}

if (typeof document !== "undefined") initTryCheck();
