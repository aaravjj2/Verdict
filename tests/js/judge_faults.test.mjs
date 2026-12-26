// Regression tests for the judge-reported faults in TASKS/judge.md.
// Run: node --test tests/js/judge_faults.test.mjs

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(`../../${path}`, import.meta.url), "utf8");

test("Fault 1: dossier is unlinked from landing/README and marked as an illustration", async () => {
  const [landing, readme, dossier] = await Promise.all([
    read("frontend/index.html"),
    read("README.md"),
    read("frontend/dossier/index.html"),
  ]);
  assert.doesNotMatch(landing, /href="dossier\/"/);
  assert.doesNotMatch(readme, /\|\s*`\/dossier\/`\s*\|/);

  const mainStart = dossier.indexOf("<main>");
  const heroStart = dossier.indexOf('<div class="hero-stack">');
  assert.ok(mainStart !== -1 && heroStart > mainStart);
  const aboveFilm = dossier.slice(mainStart, heroStart);
  assert.match(aboveFilm, /Illustration\. The events, times and hashes on this page are made up\. The working demo is <a href="\.\.\/signin\.html">the workspace<\/a>\./);

  const factsStart = dossier.indexOf('id="film-facts"');
  const factsEnd = dossier.indexOf("</div>", factsStart);
  assert.match(dossier.slice(factsStart, factsEnd), /Illustration\. The events, times and hashes on this page are made up\. The working demo is the workspace\./);

  assert.doesNotMatch(dossier, /verify_receipt\.py/);
  assert.doesNotMatch(dossier, /CHAIN INTEGRITY/);
  assert.match(dossier, /EXAMPLE OF A HASH-CHAINED LOG/);
  assert.match(dossier, /03 · EXAMPLE HASH-CHAINED LOG/);
  assert.match(dossier, /aria-label="Example hash-chained audit journal entries"/);
});

test("Fault 2: REVIEW_READY wording is Ready for independent confirmation in editable files", async () => {
  const [formatJs, frameJs, overviewJs, dashboardJs, demoPy] = await Promise.all([
    read("frontend/lib/format.js"),
    read("frontend/shared/ws/screens/investigation-frame.js"),
    read("frontend/shared/ws/screens/overview.js"),
    read("frontend/workspace/js/views/dashboard.js"),
    read("src/mortgage/demo_workspace.py"),
  ]);
  assert.doesNotMatch(formatJs, /Awaiting independent confirmation/i);
  assert.doesNotMatch(frameJs, /Awaiting independent confirmation/i);
  assert.doesNotMatch(overviewJs, /awaiting independent confirmation/i);
  assert.match(frameJs, /REVIEW_READY:\s*"Ready for independent confirmation"/);
  assert.match(overviewJs, /"REVIEW_READY"\s*\?\s*"ready for independent confirmation"/);
  assert.match(dashboardJs, /REVIEW_READY:\s*"Ready for independent confirmation"/);
  assert.match(demoPy, /"REVIEW_READY":\s*"Ready for independent confirmation"/);
  assert.match(demoPy, /title = "Awaiting independent approval"/);
});

test("Fault 7: landing and agent index link directly to #partners", async () => {
  const [landing, agent] = await Promise.all([
    read("frontend/index.html"),
    read("frontend/agent/index.html"),
  ]);
  assert.match(landing, /<a href="agent\/#partners">It can ask other sites<\/a>/);
  const ledeStart = agent.indexOf('<section class="lede"');
  const ledeEnd = agent.indexOf("</section>", ledeStart);
  assert.match(agent.slice(ledeStart, ledeEnd), /<p class="lede-copy" id="partners-link" hidden><a href="#partners">Ask another company<\/a><\/p>/);
});
