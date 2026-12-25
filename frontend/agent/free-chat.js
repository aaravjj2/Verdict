// Starts the chat on Kilo's free models, which need no account or key. The button only fills in the
// runtime's own saved setup, so the runtime stays unchanged and the settings panel shows what is in use.

import { saveTabByokSetup, upsertByokProfile } from "./runtime/byok.js";

export const FREE_SETUP = Object.freeze({
  id: "kilo-free",
  name: "Kilo free models",
  router: "https://api.kilo.ai/api/gateway",
  model: "kilo-auto/free",
  key: "anonymous", // the runtime wants a key; Kilo treats this word as no account
});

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
  box.querySelector("button").addEventListener("click", () => {
    const { profile } = upsertByokProfile(FREE_SETUP, { select: true });
    saveTabByokSetup(profile);
    location.hash = "assistant";
    reload();
  });
}
