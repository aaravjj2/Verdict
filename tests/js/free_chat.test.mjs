import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { FAST_MODEL, FREE_SETUP, offerFreeChat, pickModel } from "../../frontend/agent/free-chat.js";
import { getSelectedByokProfile, loadTabByokSetup, saveTabByokSetup, upsertByokProfile } from "../../frontend/agent/runtime/byok.js";
import { isPlaceholderModel } from "../../frontend/agent/runtime/model.js";

const storage = () => {
  const items = new Map();
  return { getItem: (k) => items.get(k) ?? null, setItem: (k, v) => items.set(k, String(v)), removeItem: (k) => items.delete(k) };
};

function page() {
  const button = new EventTarget();
  button.textContent = "Chat free, no key";
  const status = { textContent: "" };
  const withoutAi = { hidden: true, scrollIntoView() {} };
  const box = { hidden: true, querySelector: (s) => (s === "#free-chat-status" ? status : s === "#free-chat-without-ai" ? withoutAi : button) };
  const input = { value: "my question" };
  globalThis.document = { querySelector: (s) => ({ "#free-chat": box, "#ns-input": input, "#free-chat-without-ai": withoutAi })[s] || null, cookie: "" };
  globalThis.location = { hostname: "verdict.test", origin: "https://verdict.test", hash: "" };
  globalThis.localStorage = storage();
  globalThis.sessionStorage = storage();
  return { box, button, status, withoutAi };
}

const blockedStorage = () => {
  const fail = () => { throw new DOMException("Storage is blocked", "SecurityError"); };
  return { getItem: fail, setItem: fail, removeItem: fail };
};

test("the free chat is chosen only by a click, and only without another provider", async () => {
  globalThis.fetch = async () => Response.json({ data: [{ id: FAST_MODEL }] });
  const { box, button, withoutAi } = page();
  let reloads = 0;
  offerFreeChat(() => false, () => { reloads += 1; });
  assert.equal(box.hidden, true, "someone with a key keeps it");

  offerFreeChat(() => true, () => { reloads += 1; });
  assert.equal(box.hidden, false);
  assert.equal(withoutAi.hidden, true, "the first offer does not mention the no-AI paths");
  assert.equal(getSelectedByokProfile(), null, "showing the offer saves nothing");

  button.dispatchEvent(new Event("click"));
  button.dispatchEvent(new Event("click"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(reloads, 1);
  const setup = loadTabByokSetup();
  assert.deepEqual([setup.router, setup.model, setup.key], [FREE_SETUP.router, FAST_MODEL, FREE_SETUP.key]);
  assert.equal(isPlaceholderModel(setup.model), false);
  assert.equal(sessionStorage.getItem("verdict-agent-question"), "my question", "the question waits out the reload");
});

test("the free option replaces only the initial key prompt and keeps connection errors visible", () => {
  const setup = "Connect your provider.";
  for (const error of ["", "Sign-in failed", "LLM ERROR — not verified"]) {
    const { box } = page();
    const settings = { open: true };
    const badge = { textContent: error.startsWith("LLM") ? error : "API key required", title: setup, classList: { remove() {} } };
    const welcome = { textContent: "Welcome. " + setup };
    const nodes = {
      "#free-chat": box, ".assistant-settings": settings, "#agent-app .ns-llmbadge": badge,
      "#ns-msgs > .ns-msg.bot:first-child": welcome, "#ns-profile-hint": { textContent: error || setup },
    };
    document.querySelector = (selector) => nodes[selector];
    offerFreeChat(() => true);
    assert.equal(settings.open, Boolean(error));
    assert.equal(badge.textContent, error.startsWith("LLM") ? error : "Choose how to chat");
    assert.equal(nodes["#ns-profile-hint"].textContent, error || setup);
    if (!error) assert.doesNotMatch(welcome.textContent, /Connect your provider/);
  }
});

test("the page may contact the free provider and says where messages go", async () => {
  const config = await readFile(new URL("../../src/mortgage/config.py", import.meta.url), "utf8");
  assert.ok(config.includes(`"${new URL(FREE_SETUP.router).origin}"`));
  const html = await readFile(new URL("../../frontend/agent/index.html", import.meta.url), "utf8");
  assert.match(html, /id="free-chat"[\s\S]{0,800}go to Kilo[\s\S]{0,200}nothing private/);
  assert.match(html, /id="free-chat"(?:(?!<\/div>)[\s\S])*id="free-chat-status"[^>]*role="status"/);
  assert.match(html, /id="examples"[\s\S]*data-ns-slot="chat"[\s\S]*data-ns-slot="settings"/);
  const withoutAi = html.match(/<p id="free-chat-without-ai"[^>]*>[\s\S]*?<\/p>/)?.[0] || "";
  assert.match(withoutAi, /<p id="free-chat-without-ai" class="figure-check" hidden>/);
  assert.doesNotMatch(withoutAi, /role="status"/);
  assert.match(withoutAi, /<a href="\.\.\/check\/">check your own bill<\/a>/);
  assert.match(withoutAi, /<a href="#guided">run the guided check<\/a>/);
  assert.match(html, /<button type="button" aria-describedby="free-chat-notice">Chat free, no key<\/button>\s*<p id="free-chat-without-ai" class="figure-check" hidden>/);
});

test("the no-AI note stays hidden on the first offer and shows after a provider failure", async () => {
  const { box, button, status, withoutAi } = page();
  offerFreeChat(() => true);
  assert.equal(box.hidden, false);
  assert.equal(withoutAi.hidden, true);

  const messages = { textContent: "", added: [], append(node) { this.added.push(node); } };
  const query = document.querySelector;
  document.querySelector = (selector) => (selector === "#ns-msgs" ? messages : query(selector));
  let observe;
  globalThis.MutationObserver = class { constructor(callback) { observe = callback; } observe() {} disconnect() {} };
  upsertByokProfile({ ...FREE_SETUP }, { select: true });
  saveTabByokSetup(getSelectedByokProfile());
  offerFreeChat(() => false);
  assert.equal(withoutAi.hidden, true, "connecting a free model does not show the note");
  messages.textContent = "The model at api.kilo.ai did not answer.";
  observe();
  assert.equal(box.hidden, false);
  assert.equal(button.textContent, "Try another free model");
  assert.equal(withoutAi.hidden, false);
  assert.deepEqual(messages.added, [withoutAi], "it sits under the failed answer");
  assert.equal(status.textContent, "The free model did not answer. The bill check and the guided check still work.");
});

test("blocked storage restores the free-chat button and says why instead of staying on Connecting…", async () => {
  globalThis.fetch = async () => Response.json({ data: [{ id: FAST_MODEL }] });
  const { button, status } = page();
  globalThis.localStorage = blockedStorage();
  globalThis.sessionStorage = blockedStorage();
  let reloads = 0;
  offerFreeChat(() => true, () => { reloads += 1; });
  button.dispatchEvent(new Event("click"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(button.textContent, "Chat free, no key");
  assert.match(status.textContent, /blocks storage/i);
  assert.equal(globalThis.location.hash, "");
  assert.equal(reloads, 0);
});

test("when the fast model is gone or Kilo's list fails, Kilo chooses the model", async () => {
  for (const answer of [async () => Response.json({ data: [{ id: "other" }] }), async () => new Response("x", { status: 503 }),
    async () => { throw new TypeError("offline"); }]) {
    globalThis.fetch = answer;
    assert.equal(await pickModel(), FREE_SETUP.model);
  }
});

test("a listed model that refuses requests is passed over, and so is one that has just failed", async () => {
  const provider = (status) => async (url) => (url.endsWith("/models") ? Response.json({ data: [{ id: FAST_MODEL }] })
    : new Response("{}", { status }));
  globalThis.fetch = provider(200);
  assert.equal(await pickModel(), FAST_MODEL);
  assert.equal(await pickModel(FAST_MODEL), FREE_SETUP.model);
  globalThis.fetch = provider(422);
  assert.equal(await pickModel(), FREE_SETUP.model);
});

test("when no other free model answers, Try another free model stays put and says so", async () => {
  globalThis.fetch = async () => Response.json({ data: [{ id: "other" }] });
  const { box, button, status } = page();
  const messages = { textContent: "", added: [], append(node) { this.added.push(node); } };
  const query = document.querySelector;
  document.querySelector = (selector) => (selector === "#ns-msgs" ? messages : query(selector));
  let observe;
  globalThis.MutationObserver = class { constructor(callback) { observe = callback; } observe() {} disconnect() {} };
  upsertByokProfile({ ...FREE_SETUP }, { select: true });
  saveTabByokSetup(getSelectedByokProfile());
  let reloads = 0;
  offerFreeChat(() => false, () => { reloads += 1; });
  messages.textContent = "The model at api.kilo.ai did not answer.";
  observe();
  assert.equal(box.hidden, false);
  assert.equal(button.textContent, "Try another free model");

  button.dispatchEvent(new Event("click"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(reloads, 0);
  assert.equal(button.textContent, "Try another free model");
  assert.equal(status.textContent, "No other free model is answering now. Try again in a few minutes, or connect your own provider in AI model settings.");
  assert.equal(loadTabByokSetup().model, FREE_SETUP.model);
  assert.equal(getSelectedByokProfile()?.model, FREE_SETUP.model);

  button.dispatchEvent(new Event("click"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(reloads, 0);
  assert.equal(button.textContent, "Try another free model");
});
