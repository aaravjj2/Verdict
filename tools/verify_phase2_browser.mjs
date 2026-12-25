#!/usr/bin/env node
// Phase Two real-browser evidence: a separate-origin synthetic insurer is discovered,
// consent is exercised (denial blocks contact, approval instantiates the peer), the
// unresolved binder path is visible, and the $615 cure stays intact.
//
// The model is tools/scripted_router.py, a deterministic TEST router, not a model.
// No provider key and no paid service is used. Chrome and playwright-core are host
// tools, not project dependencies.
//
// Prerequisites: serve_demo.py --port 8010, serve_peers.py,
//                scripted_router.py --port 8790.
//   CHROME_PATH=/path/chrome PLAYWRIGHT_CORE=/path/playwright-core \
//     node tools/verify_phase2_browser.mjs

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.resolve(process.env.OUT_DIR || path.join(REPO, "evidence/interop/phase2-browser"));
const CHROME = process.env.CHROME_PATH || "/home/Aarav/.hermes/tools/chromium-1254/chrome-linux64/chrome";
const PLAYWRIGHT = process.env.PLAYWRIGHT_CORE || "/home/Aarav/DevOS/shared/node_modules/playwright-core";
const LENDER = process.env.MORTGAGE_LENDER || "http://127.0.0.1:8010";
const INSURER = "http://localhost:8082";
const ROUTER = "http://127.0.0.1:8790/v1";
const MODEL = "neuro-san-mock-scripted";
const PLACEHOLDER_KEY = "scripted-test-placeholder-not-a-key";
const PROVIDER_HOSTS = ["otari.ai", "openrouter.ai", "api.openai.com", "api.anthropic.com"];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const { chromium } = require(PLAYWRIGHT);

async function waitText(page, selector, text, timeout = 30000) {
  await page.locator(selector).first().filter({ hasText: text }).first().waitFor({ timeout });
}

async function driveTurn(page, decision, timeout = 120000) {
  const before = await page.locator("#ns-msgs .ns-msg.bot").count();
  const cards = [];
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const card of await page.locator("#ns-msgs .ns-consent:not(.ns-action-window)").all()) {
      const button = card.locator(`button[data-d=${decision}]`);
      if (await button.count() && await button.first().isVisible()) {
        cards.push({ kind: "network", decision, text: (await card.innerText()).slice(0, 400) });
        await button.first().click();
      }
    }
    // The workspace asks its own human before it records a counterparty task. The task
    // only records work for the insurer; it contacts no peer, so QA confirms it even
    // when it then declines the network consent card.
    for (const dialog of await page.locator("dialog[open].assistant-review").all()) {
      const names = (await dialog.locator("button").allInnerTexts()).map((n) => n.trim());
      const wanted = /^(Send the request|Submit for approval)$/;
      const index = names.findIndex((name) => wanted.test(name));
      if (index >= 0) {
        cards.push({ kind: "confirmation", decision: "confirm", text: (await dialog.innerText()).slice(0, 400) });
        await dialog.locator("button").nth(index).click();
      }
    }
    // A write opens the insurer's own window; QA cancels it so nothing is sent.
    for (const card of await page.locator("#ns-msgs .ns-action-window").all()) {
      const button = card.locator("button[data-d=cancel]");
      if (await button.count() && await button.first().isVisible()) {
        cards.push({ kind: "write-window", decision: "cancel", text: (await card.innerText()).slice(0, 400) });
        await button.first().click();
      }
    }
    const bots = await page.locator("#ns-msgs .ns-msg.bot:not(.ns-turn-status)").allInnerTexts();
    const pending = await page.locator("#ns-msgs .ns-consent button[data-d]").count();
    const active = await page.locator(".ns-inputbar").getAttribute("data-turn-active") === "true";
    if (!active && bots.length > before && !pending) return { cards, reply: bots[bots.length - 1].slice(0, 1500) };
    await sleep(400);
  }
  throw new Error(`turn did not finish in ${timeout}ms`);
}

async function noOverflow(page, where) {
  const [inner, scroll, width] = await page.evaluate(() => [innerWidth, document.documentElement.scrollWidth, document.documentElement.clientWidth]);
  assert.ok(inner <= width + 1 && scroll - width <= 1, `${where}: layout ${inner}/${scroll}px for ${width}px viewport`);
}

async function profile(browser, name, width, height, report) {
  const videoDir = path.join(OUT, "video");
  await mkdir(videoDir, { recursive: true });
  const ctx = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce",
    recordVideo: { dir: videoDir, size: { width, height } } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(20000);
  const requests = [];
  const errors = [];
  ctx.on("request", (r) => requests.push(r.url()));
  page.on("pageerror", (e) => errors.push(String(e)));
  const result = { viewport: `${width}x${height}`, screenshots: [], errors };
  const shot = async (label) => {
    const file = `${name}-${label}.png`;
    await page.screenshot({ path: path.join(OUT, file), fullPage: true });
    result.screenshots.push(file);
  };
  try {
    // 1. The insurer serves its own records from its own origin; one path fails closed.
    await page.goto(`${INSURER}/`);
    await waitText(page, "#records", "SYN-B-0001");
    const records = await page.locator("#records").innerText();
    assert.match(records, /SYN-B-0001/);
    assert.match(records, /UNRESOLVED · ROOF-CONDITION-REINSPECTION · no evidence sent/);
    assert.match(records, /SYN-B-0002/);
    assert.match(records, /BOUND · no open exception/);
    await noOverflow(page, `${name} insurer`);
    result.peerRecords = records.slice(0, 600);
    await shot("01-peer-records");

    // 2. Sign in and point the coordinator at the deterministic test router.
    await page.goto(`${LENDER}/workspace/`);
    await page.getByRole("button", { name: "Start an isolated session" }).click();
    await waitText(page, "main h1", "Closing dashboard");
    await page.goto(`${LENDER}/workspace/#/loans/loan-demo-002/agents`);
    const ai = page.locator("#mode-ai");
    if (await ai.getAttribute("aria-pressed") !== "true") await ai.click();
    const panel = page.locator("details.model-setup");
    if (await panel.getAttribute("open") === null) await panel.locator("summary").click();
    await page.locator("#ms-provider").selectOption("custom");
    await page.locator("#ms-router").fill(ROUTER);
    await page.locator("#ms-model").fill(MODEL);
    await page.locator("#ms-key").fill(PLACEHOLDER_KEY);
    await page.locator("#ms-test").click();
    await waitText(page, ".ms-results", "is listed");
    await page.locator("#ms-apply").click();
    await waitText(page, "#assistant-status", "Coordinator network loaded", 45000);
    await page.getByRole("button", { name: "Authorize coordinator run" }).click();
    const dialog = page.locator("dialog[open]");
    await dialog.locator("#run-consent").check();
    await dialog.getByRole("button", { name: "Authorize run", exact: true }).click();
    await waitText(page, ".run-strip", "Bound to run");
    await noOverflow(page, `${name} agents`);
    await shot("02-coordinator-ready");

    // 3. Denial: the consent card appears before any peer contact; decline sends nothing.
    let before = requests.length;
    await page.locator("#ns-input").fill("Get the hazard insurance binder evidence from the insurer for this loan.");
    await page.locator("#ns-send").click();
    let turn = await driveTurn(page, "decline");
    const denialCard = turn.cards.find((c) => c.kind === "network");
    assert.ok(denialCard, "no consent card was shown");
    const denialRequests = requests.slice(before).filter((u) => u.startsWith(INSURER));
    assert.deepEqual(denialRequests, [], "denial must prevent every request to the peer origin");
    assert.match(denialCard.text, /Harborline|localhost:8082/);
    const denialRequest = denialCard.text.split("“")[1]?.split("”")[0] || "";
    assert.match(denialRequest, /^Task task-[A-Za-z0-9_-]+ for loan SYN-B-0002: submit the INSURANCE_BINDER evidence it asks for\.$/);
    assert.doesNotMatch(denialRequest, /\$|password|token|account|borrower|routing/i);
    result.denied = { consent: turn.cards, peerRequests: denialRequests.length, reply: turn.reply };
    await shot("03-consent-denied-no-peer-contact");

    // 4. Approval: the caller browser fetches and instantiates the peer network.
    before = requests.length;
    await page.locator("#ns-input").fill("Get the hazard insurance binder evidence from the insurer for this loan.");
    await page.locator("#ns-send").click();
    turn = await driveTurn(page, "allow");
    const approvalRequests = requests.slice(before).filter((u) => u.startsWith(INSURER));
    assert.ok(approvalRequests.some((u) => u.endsWith("/agent-manifest.json")), "peer manifest was not fetched");
    assert.ok(approvalRequests.some((u) => u.includes("hazard_insurance_desk.network.json")), "peer network was not fetched");
    const inspector = await page.locator(".agent-inspector").innerText();
    assert.match(inspector, /hazard_insurance_desk/);
    assert.match(inspector, /localhost:8082/);
    result.allowed = { consent: turn.cards, fetched: approvalRequests.filter((u) => u.startsWith(INSURER)).slice(0, 12), reply: turn.reply };
    await shot("04-consent-allowed-peer-instantiated");

    // 5. The $615 cure remains the deterministic result in the review workspace.
    await page.goto(`${LENDER}/workspace/#/loans/loan-demo-001/evidence`);
    await page.getByLabel("Or use a sample document").selectOption("scenario-a-closing-disclosure");
    await page.getByRole("button", { name: "Upload", exact: true }).click();
    await page.locator(".viewer").filter({ hasText: "Extracted fields" }).first().waitFor({ timeout: 30000 });
    await page.goto(`${LENDER}/workspace/#/loans/loan-demo-001/compliance`);
    await waitText(page, "main", "$615.00", 30000);
    result.cure = (await page.locator("main").innerText()).match(/.{0,80}\$615\.00.{0,120}/)?.[0] || "$615.00 shown";
    await noOverflow(page, `${name} evidence`);
    await shot("05-cure-and-review");
    result.providerRequests = requests.filter((u) => PROVIDER_HOSTS.some((h) => u.includes(h)));
    assert.deepEqual(result.providerRequests, [], "no paid provider was contacted");
  } catch (error) {
    result.failure = String(error?.stack || error);
    try { await shot("FAILED"); } catch {}
  } finally {
    const video = page.video();
    await ctx.close();
    if (video) {
      try {
        const file = `${name}-interaction.webm`;
        await rename(await video.path(), path.join(OUT, file));
        result.video = file;
      } catch {}
    }
    report.profiles[name] = result;
  }
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const report = {
    browser: "", inference: { router: ROUTER, model: MODEL, kind: "deterministic TEST router, not a model" },
    origins: { lender: LENDER, insurer: INSURER }, profiles: {},
  };
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  report.browser = browser.version;
  try {
    await profile(browser, "desktop", 1440, 900, report);
    await profile(browser, "mobile", 390, 844, report);
  } finally {
    await browser.close();
  }
  await writeFile(path.join(OUT, "phase2-browser.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  const failed = Object.entries(report.profiles).filter(([, value]) => value.failure);
  if (failed.length) {
    console.error("Phase Two browser QA failed for: " + failed.map(([name]) => name).join(", "));
    for (const [name, value] of failed) console.error(`${name}: ${value.failure}`);
    process.exitCode = 1;
  } else {
    console.log("Phase Two browser QA passed on desktop and mobile: " + OUT);
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
