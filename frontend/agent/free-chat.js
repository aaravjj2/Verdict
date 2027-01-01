// Starts the chat on Kilo's free models, which need no account or key. The button only fills in the
// runtime's own saved setup, so the runtime stays unchanged and the settings panel shows what is in use.

import { DRAFT_KEY } from "./examples.js";
import { getSelectedByokProfile, loadTabByokSetup, saveTabByokSetup, upsertByokProfile } from "./runtime/byok.js";

export const FREE_SETUP = Object.freeze({
  id: "kilo-free",
  name: "Kilo free models",
  router: "https://api.kilo.ai/api/gateway",
  model: "kilo-auto/free", // Kilo picks a free model; some take most of a minute to answer
  key: "anonymous", // the runtime wants a key; Kilo treats this word as no account
});

/** Answered in about 10 seconds and got the amounts right on 25 December 2026. Free models come and go. */
export const FAST_MODEL = "upstage/solar-mini-4-5-free";

/** Whether the model takes a request now. A listed model can still refuse: its free allowance runs out daily. */
async function answers(model) {
  const response = await fetch(`${FREE_SETUP.router}/chat/completions`, {
    method: "POST", credentials: "omit", signal: AbortSignal.timeout(8000),
    headers: { "content-type": "application/json", authorization: `Bearer ${FREE_SETUP.key}` },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], max_tokens: 1 }),
  });
  return response.ok;
}

/**
 * The fast model while Kilo lists it and it takes requests, else Kilo's own choice.
 *
 * :param skip: A model that has just failed, so it is not picked again.
 */
export async function pickModel(skip = "") {
  try {
    const response = await fetch(`${FREE_SETUP.router}/models`, { credentials: "omit", signal: AbortSignal.timeout(4000) });
    const { data } = await response.json();
    if (skip !== FAST_MODEL && data.some((model) => model.id === FAST_MODEL) && await answers(FAST_MODEL)) return FAST_MODEL;
  } catch { /* Kilo's own choice still works. */ }
  return FREE_SETUP.model;
}

/**
 * Offer the free chat while the visitor has not connected a provider.
 *
 * :param needsKey: Function that says whether the visitor still has to connect an AI provider.
 * :param reload: Starts the page again, because the runtime reads its setup when it starts.
 */
export function offerFreeChat(needsKey, reload = () => location.reload()) {
  const box = document.querySelector("#free-chat");
  if (!box) return;
  const button = box.querySelector("button");
  const status = box.querySelector("#free-chat-status");
  let failed = "";
  if (!needsKey()) {
    offerAnotherModel(box, button, (model) => { failed = model; connect(); });
  } else {
    box.hidden = false;
    button.addEventListener("click", () => connect());
  }
  const badge = document.querySelector("#agent-app .ns-llmbadge");
  if (needsKey() && badge?.textContent === "API key required") {
    // A failed provider sign-in replaces the setup hint and must stay open.
    if (document.querySelector("#ns-profile-hint")?.textContent === badge.title) {
      document.querySelector(".assistant-settings").open = false;
    }
    const welcome = document.querySelector("#ns-msgs > .ns-msg.bot:first-child");
    if (welcome?.textContent.endsWith(badge.title)) {
      welcome.textContent = "Tell me which fee went up, with the estimated and final amounts. I may ask who chose the company, because the federal limit can depend on it. I can also explain why a made-up sample closing is on hold.";
    }
    badge.classList.remove("error");
    badge.textContent = "Choose how to chat";
    badge.title = "Choose free chat or connect your provider in AI model settings. Your key is saved in this browser.";
  }
  let connecting = false;
  async function connect() {
    if (connecting) return;
    connecting = true;
    button.textContent = "Connecting…";
    let saved = false;
    try {
      // byok.js swallows storage failures, so confirm the setup actually persisted.
      const model = await pickModel(failed);
      // After a failure, Kilo's own choice can be the model that just failed.
      if (failed && model === failed) {
        connecting = false;
        button.textContent = "Try another free model";
        if (status) status.textContent = "No other free model is answering now. Try again in a few minutes, or connect your own provider in AI model settings.";
        return;
      }
      const { profile } = upsertByokProfile({ ...FREE_SETUP, model }, { select: true });
      saveTabByokSetup(profile);
      saved = Boolean(profile) && getSelectedByokProfile()?.id === profile.id
        && loadTabByokSetup().router === profile.router;
    } catch { /* blocked storage */ }
    if (!saved) {
      connecting = false;
      button.textContent = "Chat free, no key";
      if (status) status.textContent = "This browser blocks storage, so the free chat cannot be connected.";
      return;
    }
    try {
      sessionStorage.setItem(DRAFT_KEY, document.querySelector("#ns-input")?.value || "");
    } catch { /* blocked storage: the question is not kept */ }
    location.hash = "assistant";
    reload();
  }
}

/** A saved free model can run out later. When the chat reports that, offer to switch. */
function offerAnotherModel(box, button, choose) {
  const messages = document.querySelector("#ns-msgs");
  const profile = getSelectedByokProfile();
  if (!messages || profile?.id !== FREE_SETUP.id || typeof MutationObserver !== "function") return;
  const observer = new MutationObserver(() => {
    if (!/api\.kilo\.ai/.test(messages.textContent)) return;
    observer.disconnect();
    button.textContent = "Try another free model";
    box.hidden = false;
    const withoutAi = document.querySelector("#free-chat-without-ai");
    if (withoutAi) {
      withoutAi.hidden = false;
      messages.append(withoutAi); // under the failed answer, where the visitor is looking
      withoutAi.scrollIntoView({ block: "nearest" });
      const status = box.querySelector("#free-chat-status");
      if (status) status.textContent = "The free model did not answer. The bill check and the guided check still work.";
    }
    button.addEventListener("click", () => choose(profile.model));
  });
  observer.observe(messages, { childList: true, subtree: true, characterData: true });
}
