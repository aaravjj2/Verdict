#!/usr/bin/env node
// Records a real-browser walkthrough of the public read-only closing desk (/agent/).
//
// It opens the page in Chromium, configures the deterministic test router
// (tools/scripted_router.py) in the runtime's AI model settings, asks three questions about the
// synthetic seeded cases, and saves screenshots, a WebM video and walkthrough.json under
// evidence/cognizant-phase1/walkthrough/.
//
// IMPORTANT: the "model" is the scripted test router, NOT a language model and NOT inference.
// Every reply in the recording is labelled "[scripted test router, not a model]". No provider
// API key is used or available; the key typed is a placeholder the local router ignores.
//
// Requirements (not project dependencies): Chrome and playwright-core.
//   CHROME_PATH=$HOME/chrome-libs/chrome \
//   PLAYWRIGHT_CORE=$HOME/pw/node_modules/playwright-core \
//   node tools/public_agent_walkthrough.mjs
//
// Environment: WALKTHROUGH_URL (default http://127.0.0.1:8100/agent/),
//              SCRIPTED_ROUTER_URL (default http://127.0.0.1:8790/v1),
//              OUT_DIR (default evidence/cognizant-phase1/walkthrough).

import { createRequire } from "node:module";
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const BASE = process.env.WALKTHROUGH_URL || "http://127.0.0.1:8100/agent/";
const CHROME = process.env.CHROME_PATH || path.join(process.env.HOME || "", "chrome-libs/chrome");
const OUT = path.resolve(process.env.OUT_DIR || path.join(REPO, "evidence/cognizant-phase1/walkthrough"));
const ROUTER = process.env.SCRIPTED_ROUTER_URL || "http://127.0.0.1:8790/v1";
const MODEL = "neuro-san-mock-scripted";

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE,
    "playwright-core",
    process.env.HOME ? path.join(process.env.HOME, "pw/node_modules/playwright-core") : null,
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {
      // Try the next candidate.
    }
  }
  throw new Error("playwright-core not found. Install it and set PLAYWRIGHT_CORE (or HOME with pw/node_modules/playwright-core).");
}

const { chromium } = loadPlaywright();

const QUESTIONS = [
  {
    id: "q1",
    screenshot: "03-status-tolerance-evidence.png",
    text: "What is the status of SYN-DEMO-0001 and why is it held? What is the cure amount?",
    waitFor: ["SYN-DEMO-0001", "61500", "49500"],
  },
  {
    id: "q2",
    screenshot: "04-outstanding-evidence.png",
    text: "What evidence is still outstanding on SYN-DEMO-0002?",
    waitFor: ["SYN-DEMO-0002", "Outstanding evidence", "INSURANCE_BINDER"],
  },
  {
    id: "q3",
    screenshot: "05-review-authorization-audit.png",
    text: "Is any proposal on SYN-DEMO-0003 waiting for human approval, and is its audit chain valid?",
    waitFor: ["SYN-DEMO-0003", "await independent human approval", "Audit chain"],
  },
];

async function main() {
  await rm(OUT, { recursive: true, force: true });
  const rawVideoDir = path.join(OUT, "video-raw");
  await mkdir(rawVideoDir, { recursive: true });

  const publicReads = [];
  const modelRequests = [];
  const httpErrors = [];
  const consoleErrors = [];
  const pageErrors = [];
  const steps = [];
  const answers = [];
  let browserLabel = "unknown";
  let failure = null;

  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  browserLabel = await browser.version();
  const context = await browser.newContext({
    viewport: { width: 1320, height: 860 },
    deviceScaleFactor: 1,
    recordVideo: { dir: rawVideoDir, size: { width: 1320, height: 860 } },
  });
  const page = await context.newPage();
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  page.on("request", (request) => {
    const url = request.url();
    if (url.startsWith(ROUTER)) modelRequests.push({ method: request.method(), url });
  });
  page.on("response", (response) => {
    const request = response.request();
    const url = request.url();
    if (url.includes("/v1/public/")) publicReads.push({ method: request.method(), url, status: response.status() });
    if (response.status() >= 400) httpErrors.push({ method: request.method(), url, status: response.status() });
  });

  const step = async (name, fn) => {
    const started = Date.now();
    const detail = await fn();
    const entry = { name, ok: true, ms: Date.now() - started };
    if (detail !== undefined) entry.detail = detail;
    steps.push(entry);
    console.log(`step ok: ${name} (${Date.now() - started} ms)`);
    return detail;
  };

  try {
    await step("open the public closing desk page", async () => {
      await page.goto(BASE, { waitUntil: "load", timeout: 30000 });
      await page.waitForFunction(
        () => /(Choose the free chat|Assistant connected)/.test(document.querySelector("#assistant-status")?.textContent || ""),
        null, { timeout: 20000 });
      await page.waitForFunction(() => document.querySelectorAll("#public-cases li code").length >= 4, null, { timeout: 15000 });
      return {
        title: await page.title(),
        status: (await page.locator("#assistant-status").innerText()).trim(),
        cases: await page.locator("#public-cases li").allInnerTexts(),
        capabilities: await page.locator("#public-capabilities li").allInnerTexts(),
      };
    });
    await page.screenshot({ path: path.join(OUT, "01-landing.png"), fullPage: true });

    await step("configure the deterministic scripted test router (not a model)", async () => {
      const outer = page.locator("details.assistant-settings");
      if (!(await outer.evaluate((el) => el.open))) await outer.locator("> summary").click();
      await page.locator("#ns-key").waitFor({ state: "visible", timeout: 10000 });
      const advanced = page.locator("details.ns-settings-advanced");
      if (!(await advanced.evaluate((el) => el.open))) await advanced.locator("> summary").click();
      await page.locator("#ns-router").fill(ROUTER);
      await page.locator("#ns-model").fill(MODEL);
      await page.locator("#ns-key").fill("scripted-test");
      return {
        router: ROUTER, model: MODEL,
        note: "Placeholder key for the local deterministic test router; not a provider credential.",
      };
    });
    await page.screenshot({ path: path.join(OUT, "02-settings-scripted-router.png"), fullPage: true });

    await step("save settings and start the assistant", async () => {
      await page.locator("#ns-apply").click();
      await page.waitForFunction(() => {
        const root = document.querySelector("#agent-app");
        const badge = root?.querySelector(".ns-llmbadge");
        return Boolean(badge) && !/API key required/i.test(badge.textContent || "");
      }, null, { timeout: 25000 });
      await page.waitForTimeout(600);
      return {
        badge: (await page.locator("#agent-app .ns-llmbadge").first().innerText()).trim(),
        status: (await page.locator("#assistant-status").innerText()).trim(),
      };
    });

    for (const q of QUESTIONS) {
      await step(`ask: ${q.text}`, async () => {
        await page.locator("#ns-input").fill(q.text);
        await page.locator("#ns-send").click();
        const deadline = Date.now() + 90000;
        let text = "";
        while (Date.now() < deadline) {
          text = await page.locator("#ns-msgs").innerText().catch(() => "");
          if (q.waitFor.every((needle) => text.includes(needle))) break;
          await page.waitForTimeout(250);
        }
        if (!q.waitFor.every((needle) => text.includes(needle))) {
          throw new Error(`reply for ${q.id} did not contain ${JSON.stringify(q.waitFor)}; last text: ${text.slice(-700)}`);
        }
        await page.waitForTimeout(1400);
        const botMessages = await page.locator("#ns-msgs .ns-msg.bot:not(.ns-turn-status):not(.ns-linker):not(.ns-consent)").allInnerTexts();
        const reply = (botMessages.at(-1) || "").trim();
        answers.push({ id: q.id, question: q.text, reply });
        // Bring the newest exchange into view, both inside the chat pane and on the page.
        await page.locator("#ns-msgs .ns-msg.bot:not(.ns-turn-status):not(.ns-linker):not(.ns-consent)").last().scrollIntoViewIfNeeded();
        await page.evaluate(() => {
          const chat = document.querySelector("#ns-msgs");
          if (chat) chat.scrollTop = chat.scrollHeight;
        });
        await page.locator("#assistant").scrollIntoViewIfNeeded();
        await page.waitForTimeout(400);
        await page.screenshot({ path: path.join(OUT, q.screenshot) });
        return { question: q.text, reply_excerpt: reply.slice(0, 800) };
      });
    }
  } catch (error) {
    failure = String(error?.message || error);
    steps.push({ name: "failure", ok: false, error: failure });
    await page.screenshot({ path: path.join(OUT, "failure.png"), fullPage: true }).catch(() => {});
    console.error(`WALKTHROUGH FAILED: ${failure}`);
  } finally {
    const video = page.video();
    await page.close();
    await context.close();
    await browser.close();
    let videoInfo = null;
    if (video) {
      try {
        const rawPath = await video.path();
        const target = path.join(OUT, "walkthrough.webm");
        await copyFile(rawPath, target);
        const info = await stat(target);
        videoInfo = { file: "walkthrough.webm", bytes: info.size };
        await rm(rawVideoDir, { recursive: true, force: true });
      } catch (error) {
        console.error(`video copy failed: ${error}`);
      }
    }
    const shots = (await readdir(OUT)).filter((name) => name.endsWith(".png")).sort();
    const record = {
      captured_at: new Date().toISOString(),
      url: BASE,
      browser: browserLabel,
      model: {
        name: MODEL,
        real: false,
        router: ROUTER,
        note: "Deterministic scripted test router (tools/scripted_router.py). It is not a model and does no inference. No provider API key was available, so the real-model request was not exercised.",
      },
      synthetic_only: true,
      read_only_surface: true,
      steps,
      answers,
      public_reads: publicReads,
      http_errors: httpErrors,
      model_requests_count: modelRequests.length,
      model_requests: modelRequests,
      console_errors: consoleErrors,
      page_errors: pageErrors,
      screenshots: shots,
      video: videoInfo,
      ok: failure === null,
      ...(failure === null ? {} : { failure }),
    };
    await writeFile(path.join(OUT, "walkthrough.json"), JSON.stringify(record, null, 2) + "\n", "utf8");
    await writeFile(path.join(OUT, "README.md"), [
      "# Public closing desk walkthrough",
      "",
      `Captured ${record.captured_at} in ${browserLabel} at ${BASE}.`,
      "",
      "The assistant ran in the browser with the runtime copied from the pinned Cognizant",
      "agentify-website skill. Its tools were GET requests from the browser to the FastAPI",
      "`/v1/public` read-only endpoints; `walkthrough.json` lists every request.",
      "",
      "**The model is not a real model.** No provider API key was present in the environment, so the",
      "walkthrough used `tools/scripted_router.py`, a deterministic test router. Every assistant reply",
      "starts with `[scripted test router, not a model]`. The placeholder key typed into the settings",
      "panel is ignored by the local router and never reaches a provider.",
      "",
      "`http_errors` lists one requested 404: the runtime probes `isPublishedMockRouter` at",
      "`<router origin>/agent-manifest.json`. The scripted test router is not an agent site, so it",
      "correctly answers 404; the same probe behaves the same way for any non-agent router origin.",
      "",
      "Files: `01-landing.png`, `02-settings-scripted-router.png`, `03-status-tolerance-evidence.png`,",
      "`04-outstanding-evidence.png`, `05-review-authorization-audit.png`, `walkthrough.webm`, `walkthrough.json`.",
      "",
    ].join("\n"), "utf8");
    console.log(`RESULT ok=${record.ok} video=${videoInfo ? videoInfo.bytes + " bytes" : "none"} screenshots=${shots.length} public_reads=${publicReads.length} model_requests=${modelRequests.length} console_errors=${consoleErrors.length} page_errors=${pageErrors.length}`);
    if (failure) process.exitCode = 1;
  }
}

await main();
