// Ask a partner company's own site what it can send, with no AI model and no key.
// It takes the same open route an agent does: the partner's published agent file, then its action
// bridge, then the one read it shares. The visitor agrees first, every time.

const MAX_FIELDS = 12;
const MAX_TEXT = 200;
const ACTION_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const CASE_NOTE_ACTION = "get_sample_case_note";

export const SAMPLE_CASES = Object.freeze(["SYN-DEMO-0001", "SYN-DEMO-0002", "SYN-DEMO-0003", "SYN-DEMO-0004"]);

export function isSampleCase(ref) {
  return typeof ref === "string" && SAMPLE_CASES.includes(ref);
}

/** The partner networks this site's own agent may ask, from its published network file. */
export function partnersFrom(network) {
  return Object.entries(network?.link_labels || {}).map(([url, label]) => ({
    url, label, name: label.replace(/\s*\(.*\)$/, ""), host: new URL(url).host, base: new URL("./", url).href,
  }));
}

/** The one action this page may call: a read that needs no arguments. Everything else is only named. */
export function pickRead(catalog) {
  const list = Array.isArray(catalog) ? catalog : [];
  return {
    read: list.find((a) => a?.effect === "read" && typeof a.name === "string" && ACTION_NAME.test(a.name) && !a.inputSchema?.required?.length),
    writes: list.filter((a) => a?.effect !== "read").map((a) => clip(a?.name)),
  };
}

/** The optional read that takes only a sample case reference. */
export function caseReadFrom(catalog) {
  const list = Array.isArray(catalog) ? catalog : [];
  return list.find((a) => a?.effect === "read" && a.name === CASE_NOTE_ACTION
    && Array.isArray(a.inputSchema?.required) && a.inputSchema.required.length === 1 && a.inputSchema.required[0] === "case_ref");
}

/** A partner's answer is another site's text: keep it short, and only ever show it as text. */
export function fieldsFrom(value) {
  return Object.entries(value?.fields && typeof value.fields === "object" ? value.fields : {}).slice(0, MAX_FIELDS)
    .map(([name, about]) => ({ name: clip(name), about: clip(about?.description), required: about?.required === true }));
}

/** Accept a partner's note only when it answers for the exact sample case that was asked. */
export function noteFrom(value, ref) {
  if (!isSampleCase(ref) || !value || value.ok !== true || value.case_ref !== ref || typeof value.statement !== "string") return "";
  return clip(value.statement);
}

function clip(text) {
  const s = String(text ?? "");
  return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s;
}

function fieldLabel(name) {
  const words = clip(name).replace(/_minor$/i, "").replace(/_/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : clip(name);
}

async function contact(partner, caseRef = null) {
  if (caseRef !== null && !isSampleCase(caseRef)) throw new Error("not a sample case");
  const { ActionBridgeClient, sameOriginAsset } = await import("./runtime/action-transport.js");
  // A redirect could lead to a site the visitor did not agree to.
  const response = await fetch(new URL("agent-manifest.json", partner.base), {
    cache: "no-store", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const manifest = await response.json();
  if (manifest.actions?.version !== 1) throw new Error("no shared actions");
  const client = new ActionBridgeClient(sameOriginAsset(partner.base, manifest.actions.bridge), partner.label);
  // Closing the client ends every request that still waits, so a silent site cannot hold the page.
  const limit = setTimeout(() => client.dispose(), 30_000);
  try {
    await client.connect();
    const catalog = await client.request("catalog");
    const { read, writes } = pickRead(catalog);
    if (!read) throw new Error("no shared read");
    const value = await client.request("execute", { name: read.name, args: {}, requestId: crypto.randomUUID(), slyData: {} });
    const fields = fieldsFrom(value);
    if (!fields.length) throw new Error("no fields in the answer");
    if (!isSampleCase(caseRef)) return { read: clip(read.name), writes, fields };
    const caseRead = caseReadFrom(catalog);
    let note = "";
    if (caseRead) {
      try {
        const noteValue = await client.request("execute", { name: caseRead.name, args: { case_ref: caseRef }, requestId: crypto.randomUUID(), slyData: {} });
        note = noteFrom(noteValue, caseRef);
      } catch (error) {
        console.warn("Partner case note failed", error);
      }
    }
    return { read: clip(read.name), writes, fields, caseRef, note, caseRead: caseRead ? CASE_NOTE_ACTION : "" };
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

function askCard(partner, answer, caseRef = null) {
  const title = el("h3", "", `Contact ${partner.name}?`);
  title.id = "partner-ask";
  const question = isSampleCase(caseRef)
    ? el("p", "", "Sent: ", el("code", "", caseRef), " only (a made-up sample case reference; nothing else). Asking which documents ", partner.name, " can send, and what its made-up file says about ", el("code", "", caseRef), ".")
    : el("p", "", "Asking which documents ", partner.name, " can send. Nothing from any case is sent.");
  const card = el("div", "partner-card", title,
    el("p", "", "This opens another company's site: ", el("code", "", partner.host), " (simulated)."),
    question,
    el("div", "partner-actions", button("Allow once", () => answer(true)), button("Decline", () => answer(false), "ghost")));
  card.setAttribute("role", "group");
  card.setAttribute("aria-labelledby", title.id);
  card.tabIndex = -1;
  return card;
}

export function answerCard(partner, { read, writes, fields, caseRef, note, caseRead }) {
  if (typeof read !== "string" || !ACTION_NAME.test(read)) throw new Error("invalid read action name");
  const steps = el("ol", "partner-route",
    el("li", "", "Read ", el("code", "", `${partner.host}/agent-manifest.json`), ", the file it publishes for agents."),
    el("li", "", "Opened its action bridge and called ", el("code", "", read), ", a read it shares with this site."));
  if (isSampleCase(caseRef) && caseRead === CASE_NOTE_ACTION) {
    steps.append(el("li", "", "Called ", el("code", "", caseRead), " with ", el("code", "", caseRef), " only."));
  }
  if (writes.length) {
    const names = writes.filter((w) => typeof w === "string" && ACTION_NAME.test(w));
    const rest = writes.length - Math.min(names.length, 3);
    if (names.length) {
      const more = rest ? ` and ${rest} more` : "";
      const pron = writes.length === 1 ? ["it writes", "it"] : ["they write", "them"];
      steps.append(el("li", "", "Left ", el("code", "", names.slice(0, 3).join(", ")), `${more} alone: ${pron[0]}. This page never calls ${pron[1]}, and never gives ${pron[1]} to the agent.`));
    } else {
      const noun = writes.length === 1 ? ["action", "it"] : ["actions", "them"];
      steps.append(el("li", "", `Left ${writes.length} other ${noun[0]} alone: this page never calls ${noun[1]}, and never gives ${noun[1]} to the agent.`));
    }
  }
  const labels = el("ul", "partner-labels");
  const list = el("dl", "partner-fields");
  for (const field of fields) {
    const rawName = clip(field.name);
    labels.append(el("li", "", fieldLabel(rawName), field.required ? " (always needed)" : ""));
    list.append(el("div", "", el("dt", "", el("code", "", rawName), field.required ? " (always needed)" : ""), el("dd", "", clip(field.about))));
  }
  const site = el("a", "", `Open ${partner.name}'s site`);
  site.href = partner.base;
  const parts = [el("h3", "", `${partner.name} · Evidence requirements`)];
  if (isSampleCase(caseRef)) {
    const text = typeof note === "string" && note ? clip(note) : `${partner.name} did not share a statement for ${caseRef}.`;
    parts.push(el("section", "partner-note",
      el("h4", "", `${partner.name}'s simulated statement · `, el("code", "", caseRef)),
      el("p", "partner-statement", text),
      el("p", "partner-disclaimer", `Simulated partner statement from ${partner.host}. It changes nothing in Verdict's figures.`)));
  }
  parts.push(el("p", "", "What it can send as evidence:"), labels,
    el("details", "", el("summary", "", "Field names the company publishes"), list),
    el("details", "", el("summary", "", "How this page asked"), steps),
    el("p", "", "It works the other way too: that site can ask Verdict what it is waiting for. ", site, "."));
  return el("div", "partner-card", ...parts);
}

function holdPartners(section) {
  if (typeof location === "undefined" || location.hash !== "#partners") return;
  section.scrollIntoView?.({ behavior: "instant" });
  if (typeof ResizeObserver === "undefined" || typeof addEventListener !== "function") return;
  const main = document.querySelector("main");
  if (!main) return;
  const watch = new ResizeObserver(() => section.scrollIntoView?.({ behavior: "instant" }));
  // shortcut: dragging the scrollbar raises none of these, so the hold also ends after 10 seconds.
  const events = ["wheel", "touchstart", "pointerdown", "keydown", "input"];
  const release = () => {
    clearTimeout(timer);
    watch.disconnect();
    for (const type of events) removeEventListener(type, release, true);
  };
  for (const type of events) addEventListener(type, release, { capture: true, passive: true });
  const timer = setTimeout(release, 10000);
  watch.observe(main);
}

/** Fill #partners on /agent/. It stays hidden when this site has no partner to ask. */
export async function initAskPartner() {
  const section = document.querySelector("#partners");
  if (!section) return;
  const buttons = section.querySelector("#partner-buttons");
  const status = section.querySelector("#partner-status");
  const caseSelect = section.querySelector("#partner-case");
  status.tabIndex = -1;
  const result = document.querySelector("#partner-result");
  let partners = [];
  try {
    const response = await fetch(new URL("verdict_closing_desk.network.json", import.meta.url), { cache: "no-store" });
    partners = partnersFrom(await response.json());
  } catch { /* the rest of the page does not need partners */ }
  if (!partners.length) return;

  if (caseSelect && !caseSelect.options?.length) {
    caseSelect.replaceChildren(...SAMPLE_CASES.map((ref) => {
      const option = el("option", "", ref);
      option.value = ref;
      return option;
    }));
  }

  const setBusy = (busy) => {
    buttons.querySelectorAll("button").forEach((b) => { b.disabled = busy; });
    if (caseSelect) caseSelect.disabled = busy;
  };
  const ask = (partner) => {
    let caseRef = null;
    if (caseSelect) {
      caseRef = caseSelect.value;
      if (!isSampleCase(caseRef)) {
        status.textContent = "Choose one of the four sample cases first.";
        status.focus();
        return;
      }
    }
    status.textContent = "";
    const card = askCard(partner, async (allowed) => {
      result.replaceChildren();
      if (!allowed) {
        status.textContent = `${partner.name} was not contacted.`;
      } else {
        status.textContent = `Asking ${partner.name}…`;
      }
      status.focus();
      if (!allowed) return;
      setBusy(true);
      try {
        const answer = await contact(partner, caseRef);
        status.textContent = `${partner.name} answered from its own site.`;
        result.replaceChildren(answerCard(partner, answer));
      } catch (error) {
        console.warn("Partner contact failed", error);
        const sent = isSampleCase(caseRef)
          ? `Only the reference ${caseRef} may have been sent.`
          : "Nothing about any case was sent.";
        status.textContent = `${partner.name} did not answer. Its site may not be running. ${sent}`;
      } finally {
        setBusy(false);
      }
    }, caseRef);
    result.replaceChildren(card);
    card.focus();
  };
  buttons.replaceChildren(...partners.map((partner) => {
    const askButton = button(`Ask ${partner.name}`, () => ask(partner));
    askButton.append(el("small", "", "Simulated"));
    askButton.setAttribute("aria-controls", "partner-result");
    return askButton;
  }));
  section.hidden = false;
  const link = document.querySelector("#partners-link");
  if (link) link.hidden = false;
  holdPartners(section);
}
