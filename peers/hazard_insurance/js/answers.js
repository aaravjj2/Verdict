// Says so when the visitor's AI provider sends no answer, stops in the middle of one, or may not be asked from this site.
// The runtime shows nothing for the first, half a sentence for the second, and blames the provider for the third.

const NO_ANSWER = "The AI provider sent no answer. Send your question again. If this keeps happening, check the address and model in AI model settings.";
const CUT_OFF = "**This answer may be cut off.** The AI provider stopped before it marked the answer as finished. Ask again before you rely on it.";

// Hosts that this page's own security policy kept the browser from asking. The policy cannot change while the page is open.
const blockedHosts = new Set();
globalThis.document?.addEventListener?.("securitypolicyviolation", ({ disposition, effectiveDirective, blockedURI }) => {
  if (disposition !== "enforce" || effectiveDirective !== "connect-src") return;
  try { blockedHosts.add(new URL(blockedURI).host); } catch { /* not an address */ }
});

/** Why the server does not let anyone use this AI provider. */
export const notAllowed = (host) => `This site only connects to the AI providers its operator has listed, and ${host} is not one of them. `
  + "Usually listed: OpenAI, Anthropic, Google, Groq, OpenRouter and Otari. Choose one of these, or ask the operator to add yours "
  + "(the MODEL_ROUTER_ORIGINS setting). This also applies to a model running on your own computer.";

/**
 * After a failed request: was it this site, not the provider, that stopped it?
 *
 * :param mentions: The provider's address, or an error message that contains its host.
 * :return: The reason, or "" when the site did not block it.
 */
export async function blockedHere(mentions) {
  await new Promise((resolve) => setTimeout(resolve, 50)); // the browser reports the block just after the request fails
  const host = [...blockedHosts].find((blocked) => String(mentions).includes(blocked));
  return host ? notAllowed(host) : "";
}

/**
 * Watch every turn of one engine.
 *
 * :param engine: The booted runtime engine.
 */
export function watchAnswers(engine) {
  let ending = null;
  engine.trace.addEventListener("event", ({ detail }) => {
    if (detail.kind === "model_call" && detail.phase === "end") ending = detail.finishReason ?? null;
  });
  const runTurn = engine.runTurn.bind(engine);
  engine.runTurn = async (...args) => {
    const history = [...engine.history];
    const result = await runTurn(...args).catch(async (error) => {
      const reason = await blockedHere(error?.message);
      throw reason ? new Error(reason) : error;
    });
    // The front agent's own call is the last one to end, so `ending` is how this answer ended.
    if (!result.text?.trim() && !result.presentation && !result.privateData?.length) {
      engine.history = history; // an empty reply in the history can make the next request fail
      throw new Error(NO_ANSWER);
    }
    if (ending === null || ending === "length") result.text = `${result.text || ""}\n\n${CUT_OFF}`;
    return result;
  };
}
