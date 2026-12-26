// Ask the lender what it is waiting for from this company, with no AI model and no key.
// It takes the open route any agent site can take: Verdict's published agent file, then its action
// bridge, then one shared read for each sample case. The visitor agrees first, every time.
import { SITE } from "./config.js";

const READ = "list_outstanding_evidence_requirements";
const LENDER = new URL("/agent/", SITE.lenderOrigin);
const MAX_CASES = 10;
const MAX_TEXT = 200;

/** The cases that wait for this company. The answers are another site's text: keep them short. */
export function waitingFor(answers, kind) {
  return answers.flatMap((answer) => {
    const items = Array.isArray(answer?.data?.outstanding) ? answer.data.outstanding.filter((o) => o?.kind === kind) : [];
    if (!items.length) return [];
    return [{
      caseRef: clip(answer.data.case_ref),
      why: clip(items.find((o) => o.summary)?.summary || "evidence missing"),
      asked: items.some((o) => o.source === "task"),
    }];
  });
}

function clip(text) {
  const s = String(text ?? "");
  return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s;
}

async function contact() {
  const { ActionBridgeClient, sameOriginAsset } = await import("../runtime/action-transport.js");
  // A redirect could lead to a site the visitor did not agree to.
  const response = await fetch(new URL("agent-manifest.json", LENDER), {
    cache: "no-store", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const manifest = await response.json();
  if (manifest.actions?.version !== 1) throw new Error("no shared actions");
  const client = new ActionBridgeClient(sameOriginAsset(LENDER.href, manifest.actions.bridge), "Verdict");
  // Closing the client ends every request that still waits, so a silent site cannot hold the page.
  const limit = setTimeout(() => client.dispose(), 30_000);
  try {
    await client.connect();
    const catalog = await client.request("catalog");
    const read = Array.isArray(catalog) && catalog.find((a) => a?.name === READ && a.effect === "read");
    const cases = read?.inputSchema?.properties?.case_ref?.enum;
    if (!Array.isArray(cases)) throw new Error("no shared read");
    const answers = [];
    for (const caseRef of cases.slice(0, MAX_CASES)) {
      answers.push(await client.request("execute", { name: READ, args: { case_ref: caseRef }, requestId: crypto.randomUUID(), slyData: {} }));
    }
    return { checked: answers.length, waiting: waitingFor(answers, SITE.taskKind) };
  } finally {
    clearTimeout(limit);
    client.dispose();
  }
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

function askCard(answer) {
  const title = el("h2", "", "Contact Verdict?");
  title.id = "lender-ask";
  const card = el("div", "ask-card", title,
    el("p", "", "This opens another company's site: ", el("code", "", LENDER.host), "."),
    el("p", "", `Question: which sample cases wait for something from ${SITE.name}? Nothing about you or our records is sent.`),
    el("div", "actions", button("Allow once", () => answer(true)), button("Decline", () => answer(false), "plain")));
  card.setAttribute("role", "group");
  card.setAttribute("aria-labelledby", title.id);
  card.tabIndex = -1;
  return card;
}

function answerCard({ checked, waiting }) {
  const list = el("ul", "waiting", ...waiting.map((w) => el("li", "", el("code", "", w.caseRef),
    el("span", "", `Verdict says: ${w.why}.`), w.asked ? el("strong", "", "Request sent to us") : "")));
  const page = el("a", "", "Open Verdict's public agent");
  page.href = LENDER.href;
  return el("div", "ask-card",
    el("h2", "", waiting.length ? `${waiting.length} of ${checked} sample cases wait for us` : "Verdict is not waiting for anything from us"),
    waiting.length ? list : el("p", "", `It checked ${checked} sample cases.`),
    el("p", "muted", "This page read ", el("code", "", `${LENDER.host}${LENDER.pathname}agent-manifest.json`), ", opened Verdict's action bridge and called ",
      el("code", "", READ), " once for each case. Verdict shares only reads: no other site can change a case."),
    el("p", "", page));
}

export function initAskLender() {
  const ask = document.querySelector("#lender-ask-button");
  const status = document.querySelector("#lender-status");
  const result = document.querySelector("#lender-result");
  if (!ask) return;
  ask.addEventListener("click", () => {
    status.textContent = "";
    const card = askCard(async (allowed) => {
      result.replaceChildren();
      if (!allowed) {
        status.textContent = "Verdict was not contacted.";
        return;
      }
      ask.disabled = true;
      status.textContent = "Asking Verdict…";
      try {
        const answer = await contact();
        status.textContent = "Verdict answered from its own site.";
        result.replaceChildren(answerCard(answer));
      } catch (error) {
        console.warn("Lender contact failed", error);
        status.textContent = "Verdict did not answer. Its site may not be running.";
      } finally {
        ask.disabled = false;
      }
    });
    result.replaceChildren(card);
    card.focus();
  });
}
