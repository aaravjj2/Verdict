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

/** The fast model while Kilo still lists it, else Kilo's own choice. */
export async function pickModel() {
  try {
    const response = await fetch(`${FREE_SETUP.router}/models`, { credentials: "omit", signal: AbortSignal.timeout(4000) });
    const { data } = await response.json();
    if (data.some((model) => model.id === FAST_MODEL)) return FAST_MODEL;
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
  if (!box || !needsKey()) return;
  box.hidden = false;
  const button = box.querySelector("button");
  const status = box.querySelector("#free-chat-status");
  let connecting = false;
  button.addEventListener("click", async () => {
    if (connecting) return;
    connecting = true;
    button.textContent = "Connecting…";
    let saved = false;
    try {
      // byok.js swallows storage failures, so confirm the setup actually persisted.
      const { profile } = upsertByokProfile({ ...FREE_SETUP, model: await pickModel() }, { select: true });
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
  });
}
