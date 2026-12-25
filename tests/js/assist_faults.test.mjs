// Assisted closing messages, the busy button and the review's Stop control.
// Run: node --test tests/js/assist_faults.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

globalThis.location = new URL("https://verdict.example/app.html");
globalThis.document = { documentElement: { dataset: {} }, querySelector: () => null };
const { decisionToast, normalizeRun } = await import("../../frontend/shared/ws/screens/investigation-record.js");
const { evidenceAgent } = await import("../../frontend/shared/ws/screens/evidence-agent.js");
const { busy } = await import("../../frontend/shared/ws/core.js");

test("the toast says what the server says happened to this click", () => {
  const said = (verb, outcome, status = "NEEDS_CONFIRMATION") => decisionToast(verb, "d1",
    { status, decisions: outcome ? [{ digest: "d1", kind: "write", outcome }] : [{ digest: "d2", kind: "write", outcome: "NEEDS_CONFIRMATION" }] })[0];
  const moved = "The case moved on. Nothing was changed by this click.";
  assert.equal(said("confirm", "SUCCEEDED"), "Step confirmed and written by the server");
  assert.equal(said("decline", "DECLINED", "HANDED_OFF"), "Step declined");
  assert.equal(said("decline", null, "WAITING_FOR_EVIDENCE"), moved);
  assert.equal(said("confirm", null), moved);
  assert.equal(said("confirm", "SUCCEEDED (replayed)"), moved);
  assert.equal(said("confirm", "STALE"), moved);
  assert.match(said("confirm", "FAILED"), /could not confirm/);
  assert.equal(said("confirm", null, "FAILED"), "This run has ended. Nothing was changed by this click.");
});

test("a repaint keeps the run's step limit", () => {
  const first = normalizeRun({ state: { status: "NEEDS_CONFIRMATION", steps_used: 12, max_steps: 60 } }, { run_id: "r" });
  assert.equal(first.max, 60);
  assert.equal(normalizeRun({ run_id: "r", steps_used: 13 }, first).max, 60);
});

test("a busy button keeps the focus and ignores a second press", async () => {
  const attrs = new Map();
  const button = { disabled: false, textContent: "Go", getAttribute: (n) => attrs.get(n) ?? null,
    setAttribute: (n, v) => attrs.set(n, v), removeAttribute: (n) => attrs.delete(n) };
  let runs = 0, release;
  const first = busy(button, () => new Promise((done) => { runs++; release = done; }));
  assert.equal(button.disabled, false);
  assert.equal(attrs.get("aria-disabled"), "true");
  await busy(button, () => runs++);
  assert.equal(runs, 1);
  release();
  await first;
  assert.equal(attrs.size, 0);
  assert.equal(button.textContent, "Go");
});

test("Stop is not inside the closed Advanced section", () => {
  const html = evidenceAgent({ loan: { loan_id: "l", version: 1, external_ref: "S", snapshot: {} }, findings: [], tasks: [], artifacts: [] });
  assert.ok(html.indexOf("data-ea-stop") > html.lastIndexOf("</details>", html.indexOf("data-ea-output")));
});
