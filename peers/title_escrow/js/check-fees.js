// Send a made-up fee sheet to Verdict before it goes out, and show what Verdict says about it.
// Verdict does all the judging on its own site. This page only sends the fees, and only after
// the visitor agrees.
import { LENDER, readFromVerdict } from "./lender-bridge.js";

const CHECK = "check_closing_bill";
const MAX_TEXT = 500;
const MAX_REASONS = 10;
// The same rule Verdict uses: a comma only separates thousands.
const DOLLARS = /^\$?\s*([0-9]{1,9}|[0-9]{1,3}(,[0-9]{3}){1,2})(\.[0-9]{1,2})?$/;

/** Made up. `kind` is Verdict's word for how far a fee may rise; `label` says it plainly. */
export const FEES = [
  { name: "Loan origination fee", kind: "lender", label: "Lender's own charge", estimate: "1,200", final: "1,450" },
  { name: "Lender's title insurance", kind: "listed", label: "Title company from the lender's list", estimate: "900", final: "1,050" },
  { name: "Settlement fee", kind: "listed", label: "Title company from the lender's list", estimate: "600", final: "750" },
  { name: "Title search", kind: "listed", label: "Title company from the lender's list", estimate: "250", final: "275" },
  { name: "Recording fee", kind: "recording", label: "County recording charge", estimate: "150", final: "150" },
];

/** What would be sent, or the positions of the final amounts that are not dollar amounts. */
export function billArguments(finals) {
  const bad = FEES.flatMap((_, i) => {
    const text = String(finals[i] ?? "").trim();
    return text.length <= 24 && DOLLARS.test(text) ? [] : [i];
  });
  if (bad.length) return { bad };
  return { args: { lines: FEES.map(({ name, kind, estimate }, i) => ({ name, kind, estimate, final: String(finals[i]).trim() })) } };
}

/** Verdict's reply is another site's text: check its types and keep it short. */
export function readReply(reply) {
  const { answer, reasons } = reply ?? {};
  if (typeof answer !== "string" || !answer.trim() || !Array.isArray(reasons) || !reasons.every((r) => typeof r === "string")) {
    throw new Error("unreadable reply");
  }
  const clip = (s) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s);
  return { answer: clip(answer), reasons: reasons.slice(0, MAX_REASONS).map(clip) };
}

function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

function button(text, onClick, className = "") {
  const node = el("button", className, text);
  node.type = "button";
  node.addEventListener("click", onClick);
  return node;
}

function card(...children) {
  const node = el("div", "ask-card", ...children);
  node.tabIndex = -1;
  return node;
}

function consentCard(args, answer) {
  const title = el("h3", "", "Send these fees to Verdict?");
  title.id = "fees-ask";
  const sent = el("ul", "sent", ...args.lines.map((line, i) => el("li", "",
    `${line.name} (${FEES[i].label}, sent as "${line.kind}"): estimate $${line.estimate}, final $${line.final}`)));
  const node = card(title,
    el("p", "", "This opens another company's site: ", el("code", "", LENDER.host), "."),
    el("p", "", "Exactly this is sent. The fees and amounts are made up; nothing about you is sent."),
    sent,
    el("div", "actions", button("Allow once", () => answer(true)), button("Decline", () => answer(false), "plain")));
  node.setAttribute("role", "group");
  node.setAttribute("aria-labelledby", title.id);
  return node;
}

function answerCard({ answer, reasons }) {
  const page = el("a", "", "Open Verdict's public agent");
  page.href = LENDER.href;
  return card(
    el("h3", "", answer),
    reasons.length ? el("ul", "reasons", ...reasons.map((r) => el("li", "", r))) : "",
    el("p", "", "Verdict worked this out on its own site. This page only sent the fees."),
    el("details", "", el("summary", "", "What was called"),
      el("p", "muted", "This page read ", el("code", "", `${LENDER.host}${LENDER.pathname}agent-manifest.json`),
        ", opened Verdict's action bridge and called ", el("code", "", CHECK), " once. It is a read: Verdict stores nothing.")),
    el("p", "", page));
}

export function initCheckFees({ read = readFromVerdict } = {}) {
  const rows = document.querySelector("#fees-rows");
  const check = document.querySelector("#fees-check-button");
  const status = document.querySelector("#fees-status");
  const result = document.querySelector("#fees-result");
  if (!rows) return;
  // Goes up whenever what is on screen stops matching the figures, so a late reply is dropped.
  let run = 0;

  function reset() {
    run += 1;
    check.disabled = false;
    status.textContent = "";
    result.replaceChildren();
  }

  const inputs = FEES.map((fee) => {
    const input = el("input", "");
    input.type = "text";
    input.inputMode = "decimal";
    input.autocomplete = "off";
    input.maxLength = 24;
    input.value = fee.final;
    input.setAttribute("aria-label", `Final amount in dollars for ${fee.name}`);
    input.addEventListener("input", () => { input.removeAttribute("aria-invalid"); reset(); });
    const name = el("th", "", fee.name, el("span", "muted", fee.label));
    name.scope = "row";
    rows.append(el("tr", "", name, el("td", "", fee.estimate), el("td", "", input)));
    return input;
  });

  async function send(args) {
    const mine = run;
    check.disabled = true;
    status.textContent = "Asking Verdict…";
    try {
      const reply = readReply(await read(CHECK, args));
      if (mine !== run) return;
      status.textContent = "Verdict answered from its own site.";
      const node = answerCard(reply);
      result.replaceChildren(node);
      check.disabled = false;
      node.focus();
    } catch (error) {
      console.warn("Fee check failed", error);
      if (mine !== run) return;
      status.textContent = "Verdict could not check these fees. Its site may not be running. Please try again.";
      check.disabled = false;
      check.focus();
    }
  }

  check.addEventListener("click", () => {
    reset();
    const { args, bad } = billArguments(inputs.map((input) => input.value));
    inputs.forEach((input, i) => (bad?.includes(i) ? input.setAttribute("aria-invalid", "true") : input.removeAttribute("aria-invalid")));
    if (bad) {
      status.textContent = `Enter a dollar amount such as 1,450.00 for: ${bad.map((i) => FEES[i].name).join(", ")}.`;
      inputs[bad[0]].focus();
      return;
    }
    const node = consentCard(args, (allowed) => {
      result.replaceChildren();
      if (allowed) return send(args);
      status.textContent = "Verdict was not contacted.";
      check.focus();
    });
    result.replaceChildren(node);
    node.focus();
  });
}
