// The coordinator's AI provider: where its key lives in this browser, how a setup is tested
// without inference, and how an in-flight model request is stopped when the run ends.
//
// The key is handed to the runtime's own tab setup (sessionStorage of this origin) and, only
// when the user asks, to its saved profiles (localStorage of this origin). It is never sent to
// the control plane, a partner site or any URL other than the router the user entered.

import { deleteByokProfile, loadByokStore, saveTabByokSetup, upsertByokProfile } from "../../runtime/byok.js";
import { PEER_SITES } from "../peers.js";
import { guardKeyCookie } from "./key-cookie.js";

export const PROVIDERS = [
  { id: "otari", name: "Otari (Mozilla, hosted)", router: "https://api.otari.ai/api/v1", model: "alibaba/qwen3.8-flash",
    keyPrefix: "otk_", keysUrl: "https://otari.ai/dashboard#/keys" },
  { id: "otari-eu", name: "Otari EU (keys starting otk_v1_eu_)", router: "https://eu.api.otari.ai/api/v1", model: "alibaba/qwen3.8-flash",
    keyPrefix: "otk_v1_eu_", keysUrl: "https://otari.ai/dashboard#/keys" },
  { id: "openrouter", name: "OpenRouter", router: "https://openrouter.ai/api/v1", model: "google/gemma-4-31b-it:free",
    keyPrefix: "sk-or-", keysUrl: "https://openrouter.ai/settings/keys", keyCheck: "/key" },
  { id: "custom", name: "Other OpenAI-compatible router", router: "", model: "", keyPrefix: "" },
];

let routerBase = () => "";
let controller = new AbortController();
let stoppedReason = "";
const inFlight = new Set();
let installed = false;
let nativeFetch = null;
let foreignKeyCookie = false;

export const Inference = {
  /**
   * Install before the runtime loads. Afterwards the runtime cannot write its key cookie,
   * cannot read one another app on this host planted, and every request to the active
   * router carries a signal that stopInference() aborts.
   */
  install() {
    if (installed) return;
    installed = true;
    foreignKeyCookie = guardKeyCookie();
    nativeFetch = window.fetch.bind(window);
    window.fetch = (input, init = {}) => {
      if (!Inference.isRouterRequest(input)) return nativeFetch(input, init);
      if (stoppedReason) return Promise.reject(new DOMException(stoppedReason, "AbortError"));
      const signals = [controller.signal, init.signal, input instanceof Request ? input.signal : null].filter(Boolean);
      const request = nativeFetch(input, { ...init, signal: AbortSignal.any(signals) });
      inFlight.add(request);
      const done = () => inFlight.delete(request);
      request.then(done, done);
      return request;
    };
    // A new message from the user starts a new turn, which may call the model again.
    document.addEventListener("click", (e) => { if (e.target.closest?.("#ns-send")) Inference.allow(); }, true);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && e.target.closest?.("#ns-input")) Inference.allow();
    }, true);
  },

  /** True when another app on this loopback host has left the runtime's key cookie here. */
  get foreignKeyCookie() { return foreignKeyCookie; },

  setRouter(fn) { routerBase = fn; },

  isRouterRequest(input) {
    const base = String(routerBase() || "").replace(/\/$/, "");
    if (!base || !/^https?:/.test(base)) return false;
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input?.href || input || "");
    return url === base || url.startsWith(`${base}/`);
  },

  /**
   * Abort every model request in flight and refuse new ones until the user sends a message.
   * Returns how many requests were in flight.
   */
  stop(reason = "The agent run ended, so its model request was stopped.") {
    const count = inFlight.size;
    stoppedReason = reason;
    controller.abort(new DOMException(reason, "AbortError"));
    controller = new AbortController();
    return count;
  },

  allow() { stoppedReason = ""; },

  get stopped() { return stoppedReason; },

  provider(id) { return PROVIDERS.find((p) => p.id === id) || PROVIDERS[PROVIDERS.length - 1]; },

  guessProvider(router) {
    const base = String(router || "").replace(/\/$/, "");
    return PROVIDERS.find((p) => p.router && p.router === base) || PROVIDERS[PROVIDERS.length - 1];
  },

  /** Why a router URL must not receive the key, or "" when it may. */
  routerRefusal(router) {
    let url;
    try { url = new URL(router); } catch { return "Enter the router's full base URL, such as https://api.otari.ai/api/v1."; }
    const loopback = ["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return "The router must use https (plain http only on this computer).";
    if (url.username || url.password || url.search || url.hash) return "The router URL must not carry credentials, a query or a fragment.";
    const banned = [location.origin, ...Object.values(PEER_SITES).map((s) => s.origin)];
    if (banned.includes(url.origin)) return `${url.origin} is this workspace or a partner site, not an AI provider. The key is never sent there.`;
    return "";
  },

  /**
   * Check a setup without inference: the router answers from this page (CORS), lists the
   * model, and accepts the key where the provider has a free way to check one.
   */
  async test({ router, model, key }) {
    const base = router.replace(/\/$/, "");
    const checks = [];
    const get = async (path, withKey) => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 10000);
      try {
        const r = await (nativeFetch || fetch)(`${base}${path}`, {
          cache: "no-store", credentials: "omit", signal: ctl.signal,
          headers: withKey && key ? { Authorization: `Bearer ${key}` } : {},
        });
        let body = null;
        try { body = await r.json(); } catch { body = null; }
        return { status: r.status, body };
      } catch (err) {
        return { status: 0, error: err.name === "AbortError" ? "timed out after 10 s" : "no answer the browser could read (network or CORS)" };
      } finally { clearTimeout(timer); }
    };
    const anon = await get("/models", false);
    const authed = key ? await get("/models", true) : anon;
    if (!authed.status) {
      checks.push({ ok: false, text: `Router ${new URL(base).host}: ${authed.error}.` });
      return checks;
    }
    checks.push({ ok: authed.status === 200, text: `Router ${new URL(base).host} answered GET /models from this page: HTTP ${authed.status}.` });
    const models = Array.isArray(authed.body?.data) ? authed.body.data : [];
    const entry = models.find((m) => m?.id === model);
    if (!model) checks.push({ ok: false, text: "No model entered." });
    else if (!models.length) checks.push({ ok: null, text: `The router lists no models, so "${model}" cannot be checked here.` });
    else if (!entry) checks.push({ ok: false, text: `"${model}" is not in this router's ${models.length} published models.` });
    else {
      const params = entry.supported_parameters;
      const tools = Array.isArray(params) ? params.includes("tools") : null;
      checks.push({ ok: tools !== false, text: `"${model}" is listed${tools === true ? " and supports tool calls" : tools === false ? ", but the router says it does not support tool calls; the coordinator needs them" : ""}.` });
    }
    const provider = Inference.guessProvider(base);
    if (!key) checks.push({ ok: false, text: "No key entered." });
    else if (provider.keyCheck) {
      const k = await get(provider.keyCheck, true);
      checks.push({ ok: k.status === 200, text: k.status === 200 ? `${provider.name} accepted the key (GET ${provider.keyCheck}, no inference).`
        : `${provider.name} refused the key: HTTP ${k.status || k.error}.` });
    } else if ([401, 403].includes(anon.status) && authed.status === 200) {
      checks.push({ ok: true, text: "The router requires a key for /models and accepted this one." });
    } else if ([401, 403].includes(authed.status)) {
      checks.push({ ok: false, text: `The router refused the key: HTTP ${authed.status}.` });
    } else {
      checks.push({ ok: null, text: "This router's model list is public, so the key is first checked by the first chat request." });
    }
    return checks;
  },

  /** One short chat request with a test tool. This is inference: the user's provider may charge for it. */
  async testToolCall({ router, model, key }) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 30000);
    try {
      const r = await (nativeFetch || fetch)(`${router.replace(/\/$/, "")}/chat/completions`, {
        method: "POST", cache: "no-store", credentials: "omit", signal: ctl.signal,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, max_tokens: 64, temperature: 0, stream: false,
          messages: [{ role: "user", content: "Call the report_ready tool with status set to ok. Do not write any text." }],
          tools: [{ type: "function", function: { name: "report_ready", description: "Report that the model can call tools.",
            parameters: { type: "object", properties: { status: { type: "string" } }, required: ["status"], additionalProperties: false } } }] }),
      });
      const body = await r.json().catch(() => null);
      if (!r.ok) return { ok: false, text: `HTTP ${r.status}: ${String(body?.error?.message || "").slice(0, 200)}` };
      const call = body?.choices?.[0]?.message?.tool_calls?.[0];
      return call?.function?.name === "report_ready"
        ? { ok: true, text: `${body.model || model} returned a tool call (${body.usage?.total_tokens ?? "?"} tokens).` }
        : { ok: false, text: `${body?.model || model} answered without a tool call; the coordinator needs a model that calls tools.` };
    } catch (err) {
      return { ok: false, text: err.name === "AbortError" ? "Timed out after 30 s." : "No answer the browser could read (network or CORS)." };
    } finally { clearTimeout(timer); }
  },

  /** Hand the setup to the runtime for this tab, and remember it for this site only if asked. */
  apply({ router, model, key, remember, name }) {
    saveTabByokSetup({ key, router, model });
    if (remember) upsertByokProfile({ name, key, router, model, runner: false }, { select: true });
  },

  /** Remove every key this site's runtime keeps: saved setups and this tab's setup. */
  forget() {
    for (const profile of loadByokStore().profiles) deleteByokProfile(profile.id);
    saveTabByokSetup(null);
  },

  savedSetups() { return loadByokStore().profiles.length; },
};
