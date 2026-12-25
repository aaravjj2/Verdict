// Unit tests for what the chat says when the AI provider sends no answer, or half of one.
// Run: node --test tests/js/answers.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import { TraceBus } from "../../frontend/agent/runtime/trace.js";
let policyEvent;
globalThis.document = { addEventListener: (_name, listener) => { policyEvent = listener; } };
const { blockedHere, watchAnswers } = await import("../../frontend/workspace/js/agent/answers.js");

function engineThatGets(reply, finishReason) {
  const engine = {
    trace: new TraceBus(),
    history: [{ role: "user", content: "earlier" }],
    async runTurn(question) {
      this.trace.end(this.trace.start("model_call"), { finishReason });
      this.history.push({ role: "user", content: question }, { role: "assistant", content: reply.text });
      return { ...reply };
    },
  };
  watchAnswers(engine);
  return engine;
}

test("an empty answer is reported and leaves the history as it was", async () => {
  for (const ending of ["stop", null]) {
    const engine = engineThatGets({ text: " ", presentation: null, privateData: [] }, ending);
    await assert.rejects(engine.runTurn("Why?"), /sent no answer/);
    assert.deepEqual(engine.history, [{ role: "user", content: "earlier" }]);
  }
});

test("an answer made only of a widget or a private note is not empty", async () => {
  for (const reply of [{ text: "", presentation: { title: "x" } }, { text: "", privateData: [{ key: "a", value: 1 }] }]) {
    assert.equal((await engineThatGets(reply, "stop").runTurn("Why?")).text, "");
  }
});

test("a finished answer is untouched, and a cut-off one says so", async () => {
  const reply = { text: "The lender owes" };
  assert.equal((await engineThatGets(reply, "stop").runTurn("Why?")).text, "The lender owes");
  for (const ending of [null, "length"]) {
    const engine = engineThatGets(reply, ending);
    assert.match((await engine.runTurn("Why?")).text, /^The lender owes\n\n\*\*This answer may be cut off/);
    assert.equal(engine.history.at(-1).content, "The lender owes");
  }
});

test("a provider this site blocks is not called unreachable, and only a real block counts", async () => {
  const refused = (blockedURI, over) => policyEvent({ disposition: "enforce", effectiveDirective: "connect-src", blockedURI, ...over });
  refused("https://api.reported.example/v1", { disposition: "report" });
  refused("https://img.example/x.png", { effectiveDirective: "img-src" });
  refused("inline");
  for (const host of ["api.reported.example", "img.example"]) assert.equal(await blockedHere(`https://${host}/v1`), "");
  refused("http://localhost:11434/v1/chat/completions");
  assert.match(await blockedHere("http://localhost:11434/v1"), /localhost:11434 is not one of them/);
  assert.equal(await blockedHere("https://api.openai.com/v1"), "");

  const engine = { trace: new TraceBus(), history: [], runTurn: async () => { throw new Error("Couldn’t connect to the local AI router at localhost:11434."); } };
  watchAnswers(engine);
  await assert.rejects(engine.runTurn("Why?"), /This site only connects to/);
});
