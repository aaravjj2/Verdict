// Phase Two: the REAL synthetic insurer is served from a separate origin and compiled
// by the caller's browser runtime's own loader. The tests use no model and no provider;
// the only server is a loopback static host for peers/hazard_insurance/.
//
// Run: node --test tests/js/*.test.mjs

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { ActionRegistry } from "../../frontend/workspace/runtime/actions.js";
import { AgentNetwork, redactSlyData, validateNetwork } from "../../frontend/workspace/runtime/kernel.js";
import { Engine, manifestAllowsPeer } from "../../frontend/workspace/runtime/engine.js";
import { dispatchToolCall, requiresThirdPartyApproval } from "../../frontend/workspace/runtime/runner.js";
import { fetchManifest, fetchText, resolveUrl } from "../../frontend/workspace/runtime/remote.js";
import { parseHocon } from "../../frontend/workspace/runtime/hocon.js";
import { TraceBus } from "../../frontend/workspace/runtime/trace.js";
import { validateBinderEvidence } from "../../peers/hazard_insurance/evidence-validation.js";

const ROOT = new URL("../../", import.meta.url);
const PEER_DIR = fileURLToPath(new URL("peers/hazard_insurance/", ROOT));
const LENDER = "http://127.0.0.1:8010";
const json = async (relative) => JSON.parse(await readFile(new URL(relative, ROOT), "utf8"));

const CONTENT_TYPE = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".css": "text/css; charset=utf-8",
};

/** Serve the insurer's actual files, each on its own loopback origin. */
class PeerSite {
  async start() {
    this.server = createServer(async (req, res) => {
      const pathname = decodeURIComponent(new URL(req.url, "http://peer.test").pathname);
      const file = path.resolve(PEER_DIR, "." + pathname);
      if (!file.startsWith(PEER_DIR)) { res.writeHead(403); res.end(); return; }
      try {
        const body = await readFile(file);
        res.writeHead(200, {
          "Content-Type": CONTENT_TYPE[path.extname(file)] || "application/octet-stream",
          "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store",
        });
        res.end(body);
      } catch {
        res.writeHead(404, { "Access-Control-Allow-Origin": "*" });
        res.end();
      }
    });
    await new Promise((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.origin = `http://127.0.0.1:${this.server.address().port}`;
    return this;
  }

  stop() { this.server.close(); }
}

class PhaseTwo {
  static peer = null;
  static async before() { PhaseTwo.peer = await new PeerSite().start(); }
  static after() { PhaseTwo.peer?.stop(); }
}

test.before(PhaseTwo.before);
test.after(PhaseTwo.after);

test("the insurer publishes its own manifest, network and evidence capability from a separate origin", async () => {
  const peer = PhaseTwo.peer;
  const files = ["/agent-manifest.json", "/hazard_insurance_desk.network.json", "/site-actions.js",
    "/evidence-validation.js", "/data/binders.json", "/bridge/agent-manifest.json", "/bridge/bridge-actions.js"];
  for (const file of files) {
    const response = await fetch(`${peer.origin}${file}`);
    assert.equal(response.status, 200, file);
    assert.equal(response.headers.get("access-control-allow-origin"), "*", file);
  }
  const manifest = await json("peers/hazard_insurance/agent-manifest.json");
  assert.equal(manifest.networks[0].name, "hazard_insurance_desk");
  assert.equal(manifest.allowed_peers.length, 1, "the insurer may contact the lender and nobody else");
  assert.ok(JSON.stringify(manifest.allowed_peers).includes(LENDER));
  for (const capability of ["get_binder_evidence", "list_binder_requests"]) {
    assert.ok(manifest.actions.agentTools.includes(capability), capability);
  }
  const bridge = await json("peers/hazard_insurance/bridge/agent-manifest.json");
  assert.equal(bridge.actions.module, "./bridge-actions.js");
});

test("the caller runtime compiles the fetched peer network under its own policy", async () => {
  const { manifest, base } = await fetchManifest(PhaseTwo.peer.origin);
  const entry = manifest.networks.find((n) => n.name === "hazard_insurance_desk");
  assert.ok(entry, "the exact published network must be selectable by name");
  const config = parseHocon(await fetchText(resolveUrl(base, entry.hocon)));
  config.links = { ...(config.links || {}) };
  const network = new AgentNetwork(config, entry.name);
  const validation = validateNetwork(network);
  assert.deepEqual(validation.errors, []);
  assert.equal(network.name, "hazard_insurance_desk");
  assert.equal(network.findFrontMan(), "hazard_insurance_desk");

  const lender = await json("frontend/workspace/agent-manifest.json");
  const declared = { ...lender, allowed_peers: [PhaseTwo.peer.origin] };
  assert.equal(manifestAllowsPeer(`${PhaseTwo.peer.origin}/hazard_insurance_desk`, declared), true);
  assert.equal(manifestAllowsPeer("http://evil.example/hazard_insurance_desk", declared), false);
});

test("an undeclared origin is refused before any request is made", async () => {
  const lender = await json("frontend/workspace/agent-manifest.json");
  const engine = new Engine({ originUrl: LENDER, trace: new TraceBus(), byokKey: "caller-key" });
  engine.top = { manifest: { ...lender, allowed_peers: [PhaseTwo.peer.origin] }, base: LENDER };
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (...args) => { fetches += 1; return realFetch(...args); };
  try {
    await assert.rejects(engine.resolveRemote("http://evil.example/hazard_insurance_desk", [], null), /allowed_peers/);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(fetches, 0, "a disallowed peer must not be contacted at all");
});

test("denial blocks all peer contact and the request carries no borrower context", async () => {
  const url = `${PhaseTwo.peer.origin}/hazard_insurance_desk`;
  assert.equal(requiresThirdPartyApproval(url, LENDER), true);
  assert.equal(requiresThirdPartyApproval(`${LENDER}/workspace/closing_coordinator`, LENDER), false);

  const decisions = [];
  let resolved = 0;
  const ctx = {
    baseOrigin: LENDER, displayOrigin: "127.0.0.1:8010", trace: new TraceBus(), mock: true,
    frontMan: "closing_coordinator", slyData: { run_token: "run-secret", borrower: "Private borrower" },
    composition: { remoteCalls: 0, peerCalls: new Map(), maxRemoteCalls: 4, maxCallsPerPeer: 1, deadline: Date.now() + 90000 },
    requestConsent: async (info) => { decisions.push(info); return "decline"; },
    resolveRemote: async () => { resolved += 1; throw new Error("the peer was contacted"); },
  };
  // Only the task id, loan reference and kind leave the caller, as partner_rules requires.
  const request = "task task-4522ddd5377fef4c ref SYN-DEMO-0001 kind INSURANCE_BINDER";
  const result = await dispatchToolCall(ctx, { kind: "remote", url, label: "Harborline Insurance" }, { request }, null, []);
  assert.match(result, /declined to contact/);
  assert.equal(resolved, 0, "no peer manifest or network was fetched after a denial");
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].kind, "network");
  assert.equal(decisions[0].peerOrigin, new URL(url).host);
  assert.equal(decisions[0].requestText, request);
  assert.match(decisions[0].requestText, /^task task-[A-Za-z0-9_-]+ ref SYN-[A-Z0-9]+-\d{4,} kind INSURANCE_BINDER$/);
  assert.doesNotMatch(decisions[0].requestText, /password|token|account|routing|\$|borrower/i);
  assert.equal(decisions[0].est.costText, "$0.00 (mock)", "no paid inference route is used in the sandbox");

  // Private sly_data never survives a trust-boundary trace, even in approval traces.
  const redacted = redactSlyData(ctx.slyData);
  assert.deepEqual(Object.values(redacted), ["<redacted>", "<redacted>"]);
});

test("returned binder evidence validates deterministically and the unresolved exception fails closed", async () => {
  const records = (await json("peers/hazard_insurance/data/binders.json")).records;
  const permitted = ["binder_status", "coverage_amount_minor", "annual_premium_minor", "effective_date", "open_exception"];
  const good = validateBinderEvidence(records["SYN-B-0002"], permitted);
  assert.equal(good.ok, true);
  assert.equal(good.fields.coverage_amount_minor, 42000000);
  assert.equal(good.fields.open_exception, null);

  const rejected = validateBinderEvidence(records["SYN-B-0001"], permitted);
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason, /ROOF-CONDITION-REINSPECTION/);
  assert.equal(rejected.fields, undefined, "a rejection returns no evidence fields");
  assert.deepEqual(validateBinderEvidence(records["SYN-B-0001"], permitted), rejected, "the gate is deterministic");
  assert.equal(validateBinderEvidence({ ...records["SYN-B-0002"], binder_status: "PENDING" }, permitted).ok, false);

  // The insurer's own store uses this gate; its bridge shares only the exact lender origin.
  const store = await readFile(new URL("peers/hazard_insurance/js/store.js", ROOT), "utf8");
  assert.match(store, /validateBinderEvidence\(record, task\.permitted_fields\)/);
  const registry = new ActionRegistry();
  const { registerActions } = await import(new URL("peers/hazard_insurance/bridge/bridge-actions.js", ROOT));
  registerActions({ register: (definition) => registry.register({ base: PhaseTwo.peer.origin, network: "hazard_insurance_desk" }, definition) });
  const write = [...registry.entries.values()].find((entry) => entry.name === "submit_binder_evidence");
  assert.equal(write.effect, "irreversible");
  assert.deepEqual(write.callerOrigins, [LENDER], "the bridge names the lender origin exactly");
  assert.equal(write.confirmsInWindow, true, "a human on the insurer's own origin authorizes the write");
});
