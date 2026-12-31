// Unit tests for the landing page sample case checker and static page invariants.
// Run: node --test tests/js/landing.test.mjs

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { buildCaseCheck, formatCents } from "../../frontend/lib/case-check.js";

const ROOT = new URL("../../", import.meta.url);
const readText = (rel) => readFile(new URL(rel, ROOT), "utf8");

function heldPayload() {
  return {
    case_ref: "SYN-DEMO-0001",
    capability: "explain_tolerance_findings",
    data: {
      case_ref: "SYN-DEMO-0001",
      evaluation_id: "eval-283b9a2c09cc96c9",
      evaluation_status: "HELD",
      amounts: {
        finance_charge_understatement_minor: 49500,
        trid_cure_minor: 61500,
        trid_cure_shortfall_minor: 61500,
      },
      findings: [
        { finding_id: "fnd-1", rule_id: "TRID_ZERO", status: "FAIL", amount_minor: 49500, summary: "49500 minor units" },
        { finding_id: "fnd-2", rule_id: "TRID_TEN", status: "FAIL", amount_minor: 12000, summary: "12000 minor units" },
        { finding_id: "fnd-3", rule_id: "TRID_CURE", status: "FAIL", amount_minor: 61500, summary: "61500 minor units" },
        { finding_id: "fnd-4", rule_id: "APR_REGULAR", status: "PASS", amount_minor: null, summary: "ok" },
      ],
    },
  };
}

function allText(result) {
  return [
    ...result.rows.flatMap((r) => [r.label, r.value]),
    result.note,
    result.link?.label,
  ].filter(Boolean).join(" ");
}

test("buildCaseCheck turns a held case into three plain rows without codes or ids", () => {
  const result = buildCaseCheck(heldPayload());
  assert.equal(result.state, "held");
  assert.deepEqual(
    result.rows.map((r) => r.value),
    ["$495.00", "$120.00", "$615.00"],
  );
  assert.deepEqual(result.link, { label: "Ask the agent why", href: "agent/?ask=held#assistant" });

  const text = allText(result);
  assert.match(text, /held until a person decides/i);
  assert.doesNotMatch(text, /TRID_ZERO|TRID_TEN|TRID_CURE|APR_REGULAR|FINANCE_CHARGE/);
  assert.doesNotMatch(text, /eval-|fnd-|SYN-DEMO-0001/);
  assert.doesNotMatch(text, /minor units/i);
  assert.doesNotMatch(text, /!/);
});

test("buildCaseCheck shows a row only when its finding has status FAIL", () => {
  const payload = heldPayload();
  payload.data.findings[1].status = "PASS";
  payload.data.findings[2].status = "PASS";

  const result = buildCaseCheck(payload);
  assert.equal(result.state, "held");
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].value, "$495.00");
});

test("buildCaseCheck reports agreement with no owed or held wording when nothing fails", () => {
  const payload = heldPayload();
  payload.data.amounts.trid_cure_shortfall_minor = 0;
  for (const finding of payload.data.findings) finding.status = "PASS";

  const result = buildCaseCheck(payload);
  assert.equal(result.state, "agreed");
  assert.deepEqual(result.rows, []);
  assert.equal(result.link, null);
  const text = allText(result);
  assert.match(text, /figures agree/i);
  assert.doesNotMatch(text, /owed|owes|held|\$/i);
});

test("buildCaseCheck rejects wrong shapes and missing evaluations without amounts", () => {
  const badZero = heldPayload();
  badZero.data.findings[0].amount_minor = 495.5;

  const badCure = heldPayload();
  delete badCure.data.amounts.trid_cure_shortfall_minor;

  const shapes = [
    null,
    undefined,
    [],
    {},
    { data: null },
    { data: { evaluation_id: null, amounts: null, findings: [] } },
    { data: { evaluation_id: "eval-1", amounts: {}, findings: "not-an-array" } },
    { data: { evaluation_id: "eval-1", amounts: {}, findings: [{ rule_id: "TRID_ZERO" }] } },
    badZero,
    badCure,
  ];

  for (const shape of shapes) {
    const result = buildCaseCheck(shape);
    assert.equal(result.state, "error");
    assert.deepEqual(result.rows, []);
    assert.equal(result.link, null);
    assert.equal(result.note, "The check did not run.");
    assert.doesNotMatch(allText(result), /\$/);
  }
});

test("formatCents and buildCaseCheck format large integer cents without floating-point drift", () => {
  assert.equal(formatCents(0), "$0.00");
  assert.equal(formatCents(5), "$0.05");
  assert.equal(formatCents(123456), "$1,234.56");
  assert.equal(formatCents(-505), "-$5.05");
  assert.equal(formatCents(Number.MAX_SAFE_INTEGER), "$90,071,992,547,409.91");
  assert.equal(formatCents(900719925474099312345n), "$9,007,199,254,740,993,123.45");
  assert.equal(formatCents(12.34), null);
  assert.equal(formatCents(Number.NaN), null);
  assert.equal(formatCents("1234"), null);

  const large = heldPayload();
  large.data.findings[0].amount_minor = Number.MAX_SAFE_INTEGER;
  large.data.amounts.trid_cure_shortfall_minor = Number.MAX_SAFE_INTEGER;
  const result = buildCaseCheck(large);
  assert.equal(result.state, "held");
  assert.equal(result.rows[0].value, "$90,071,992,547,409.91");
  assert.equal(result.rows[2].value, "$90,071,992,547,409.91");
});

test("the three product destinations stay in the header and secondary navigation follows the case", async () => {
  const html = await readText("frontend/index.html");
  const [header, main] = html.split("<main>");
  const nav = header.match(/<nav[^>]*>([\s\S]*?)<\/nav>/)[1];
  assert.deepEqual([...nav.matchAll(/href="([^"]+)"/g)].map((match) => match[1]), ["agent/", "check/", "app.html"]);
  const [hero, below] = main.split('<nav class="explore"');
  assert.match(hero.replace(/<\/?em>/g, ""), /Did your closing costs go up more than allowed\?/);
  assert.match(hero, /href="check\/">Check my own forms</);
  assert.match(hero, /href="check\/\?sample=1">Try a sample</);
  assert.match(below, /id="case-result"/);
  assert.match(hero, /href="intro3d\/"/, "the 3D introduction stays on the first screen");
  assert.doesNotMatch(hero, /href="(signin\.html|app\.html|agent\/)/);
  for (const href of ["#instrument", "#agents", "#method", "signin.html?tab=invite"]) {
    assert.ok(below.split("</nav>")[0].includes(`href="${href}"`));
  }
  assert.match(below, /data-enter href="app\.html"/);
});

test("landing page plays the film once and loads the sample from the cookie-free API", async () => {
  const [html, js, css] = await Promise.all([
    readText("frontend/index.html"),
    readText("frontend/landing.js"),
    readText("frontend/landing.css"),
  ]);

  assert.match(html, /<video[^>]*id="film"[^>]*preload="none"/);
  assert.doesNotMatch(html, /<video[^>]*\bposter=/);
  assert.match(html, /<div id="case-result"[^>]*role="status"[^>]*><\/div>/);
  assert.match(html, /<div class="hero__controls"[^>]*\bhidden\b/);
  assert.match(html, /href="#instrument"/);
  assert.match(html, /href="app\.html"/);
  assert.match(html, /href="intro3d\/"/);
  assert.match(html, /href="agent\/"/);
  assert.match(html, /href="signin\.html\?tab=invite"/);
  // The one typed-in result is the example card, checked against the sample forms below.
  assert.doesNotMatch(html.replace(/<div class="hero__example"[\s\S]*?<\/div>/, ""), /\$495\.00|\$120\.00|\$615\.00/);

  assert.match(js, /film-seen/); // the film opens a visit once
  assert.match(js, /credentials:\s*"omit"/);
  assert.match(js, /explain_tolerance_findings/);
  assert.match(js, /watchBtn\.focus\(\)/);

  assert.match(css, /@media \(scripting: none\)/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.doesNotMatch(css, /hero__index|\.archive/);
});

test("fees that could not be checked are never called agreeing", () => {
  const fee = (rule_id, status) => ({ rule_id, status, amount_minor: null });
  const answer = (...findings) => buildCaseCheck({ data: { evaluation_id: "e", amounts: {}, findings } });
  const passed = ["TRID_ZERO", "TRID_TEN", "TRID_CURE"].map((rule) => fee(rule, "PASS"));
  assert.equal(answer(...passed).state, "agreed");
  assert.equal(answer(...passed.slice(1), fee("TRID_ZERO", "UNKNOWN")).state, "error");
  assert.equal(answer(...passed.slice(1)).state, "error", "a check that is missing did not pass");
});

test("the sample waits for the opening film to end, times out after 20 seconds and can be retried", async () => {
  const el = (extra = {}) => Object.assign(new EventTarget(), {
    textContent: "", className: "", dataset: {}, hidden: false, attrs: new Map(), children: [],
    setAttribute(k, v) { this.attrs.set(k, v); },
    removeAttribute(k) { this.attrs.delete(k); },
    append(...kids) { this.children.push(...kids); },
    replaceChildren(...kids) { this.children = kids; },
    querySelectorAll() { return []; },
    ...extra,
  });
  let plays = 0;
  const film = el({ paused: true, ended: false, readyState: 0, play: async () => { plays++; }, pause() {}, load() {}, querySelector: () => el() });
  const checkBtn = el();
  const caseResult = el();
  const bySelector = {
    ".hero__film": el(), ".hero__controls": el({ contains: () => false }), '[data-film="open"]': el(),
    '[data-film="toggle"]': el(), '[data-film="replay"]': el(), '[data-film="skip"]': el(),
    "[data-check-case]": checkBtn,
  };
  globalThis.document = {
    body: { dataset: {} }, documentElement: {},
    getElementById: (id) => (id === "film" ? film : id === "case-result" ? caseResult : null),
    querySelector: (s) => bySelector[s] || null,
    createElement: () => el(),
    addEventListener() {},
  };
  globalThis.window = { matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {}, scrollTo() {} };
  globalThis.matchMedia = window.matchMedia;
  globalThis.location = { hash: "", origin: "https://verdict.test", protocol: "https:" };
  const store = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
  globalThis.sessionStorage = store();
  globalThis.localStorage = store();

  const previousSignal = globalThis.AbortSignal;
  const previousFetch = globalThis.fetch;
  const timeouts = [];
  globalThis.AbortSignal = {
    timeout: (ms) => {
      timeouts.push(ms);
      const ac = new AbortController();
      setTimeout(() => ac.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), 0);
      return ac.signal;
    },
  };
  globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
    if (init.signal.aborted) return reject(init.signal.reason);
    init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
  });
  try {
    await import("../../frontend/landing.js");
    assert.equal(plays, 1);
    assert.equal(document.body.dataset.intro, "playing");
    assert.deepEqual(timeouts, [], "nothing competes with the film while it plays");
    film.dispatchEvent(new Event("ended"));
    assert.equal(document.body.dataset.intro, undefined);
    assert.deepEqual(timeouts, [20_000]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(checkBtn.textContent, "Check the final bill");
    assert.equal(checkBtn.attrs.has("aria-disabled"), false);
    const text = caseResult.children[0].children.map((c) => c.textContent).join(" ");
    assert.match(text, /The check did not run\./);
    // The visitor can try again after the timeout.
    checkBtn.dispatchEvent(new Event("click"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(timeouts, [20_000, 20_000]);
    assert.equal(checkBtn.textContent, "Check the final bill");
  } finally {
    globalThis.AbortSignal = previousSignal;
    globalThis.fetch = previousFetch;
  }
});

test("every film states its average bitrate, which WebKit needs to play it", async () => {
  for (const file of [
    "frontend/media/film/desktop.mp4", "frontend/media/film/mobile.mp4",
    "frontend/dossier/assets/film/desktop.mp4", "frontend/dossier/assets/film/mobile.mp4",
  ]) {
    const bytes = await readFile(new URL(file, ROOT));
    const box = bytes.indexOf("btrt");
    assert.ok(box > 0, `${file} has no bitrate box`);
    assert.ok(bytes.readUInt32BE(box + 12) > 0, `${file} says its average bitrate is 0`);
  }
});

test("while the film plays, the skip link is hidden with the rest of the page", async () => {
  const css = await readText("frontend/landing.css");
  const rule = css.split("\n").find((line) => line.includes('body[data-intro="playing"] :is(') && line.includes("visibility: hidden"));
  assert.ok(rule, "the playing film hides the rest of the page");
  assert.match(rule, /\.skip/);
});

test("when the opening film ends, focus returns to Watch only if a film control had it", async () => {
  const js = await readText("frontend/landing.js");
  const showPage = js.match(/const showPage = \(\) => \{[\s\S]*?\n  \};/)[0];
  const activeAt = showPage.indexOf("document.activeElement");
  const hideAt = showPage.indexOf("controls.hidden = true");
  assert.ok(activeAt >= 0 && hideAt > activeAt, "read focus before the controls are hidden");
  assert.match(showPage, /if \(openedByVisitor \|\| onControls\) watchBtn\.focus\(\)/);
});

test("the film Pause button changes its name and does not carry aria-pressed", async () => {
  const [html, js] = await Promise.all([
    readText("frontend/index.html"),
    readText("frontend/landing.js"),
  ]);
  assert.match(html, /<button type="button" data-film="toggle">Pause<\/button>/);
  assert.doesNotMatch(html, /aria-pressed/);
  assert.doesNotMatch(js, /aria-pressed/);
  assert.match(js, /toggle\.textContent = playing \? "Pause" : "Play"/);
});

test("the example card states what the sample forms give", async () => {
  const { EXAMPLE } = await import("../../frontend/check/check.js");
  const card = (await readText("frontend/index.html")).match(/<div class="hero__example"[\s\S]*?<\/div>/)[0];
  const cents = (text) => Math.round(Number(text.replace(/,/g, "") || 0) * 100);
  const sum = (kinds, key) => EXAMPLE.lines.filter((l) => kinds.includes(l.kind)).reduce((n, l) => n + cents(l[key]), 0);
  const [estimate, final] = [sum(["listed", "recording"], "estimate"), sum(["listed", "recording"], "final")];
  const added = sum(["lender", "no_shop"], "final") - sum(["lender", "no_shop"], "estimate");
  const limit = estimate * 1.1;
  const dollars = (n) => `$${(n / 100).toLocaleString("en-US")}`;
  for (const figure of [dollars(added), dollars(estimate), dollars(final), dollars(limit)]) assert.ok(card.includes(figure), figure);
  assert.ok(card.includes(`${dollars(added + final - limit)}.00`), "the refund");
});
