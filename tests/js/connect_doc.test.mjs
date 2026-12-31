// docs/CONNECT.md and docs/examples/check-a-fee.html are copied by other sites. What they name must
// exist in the code, so they cannot drift silently.
// Run: node --test tests/js/connect_doc.test.mjs

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { BILL_CHECK, READ_CAPABILITIES } from "../../frontend/agent/site-actions.js";
import { manifestAllowsPeer } from "../../frontend/agent/runtime/engine.js";

const read = (path) => readFile(new URL(`../../${path}`, import.meta.url), "utf8");
const doc = await read("docs/CONNECT.md");
const page = await read("docs/examples/check-a-fee.html");
const openapi = JSON.parse(await read("docs/openapi.json"));
const service = await read("src/mortgage/services/bill_check.py");
const routes = await read("src/mortgage/api/public_site.py");

const LIVE = "https://verdict-closing-1096516352309.us-east4.run.app";
const kinds = [...service.slice(service.indexOf("\nKINDS"), service.indexOf("\n_DOLLARS")).matchAll(/^    "(\w+)": \(/gm)].map((m) => m[1]);
const { BillRequest, BillLine } = openapi.components.schemas;
const blocks = (language) => [...doc.matchAll(new RegExp("```" + language + "\\n([\\s\\S]*?)```", "g"))].map((m) => m[1]);
const known = (names, schema) => names.forEach((name) => assert.ok(name in schema.properties, `${name} is not a field`));

test("every Verdict address in the two files is a route or a published file", async () => {
  const urls = [...`${doc}\n${page}`.matchAll(/(?:\$\{(?:VERDICT|verdict)\}|run\.app)(\/[\w./{}-]+)/g)].map((m) => m[1].replace(/\.$/, ""));
  const paths = [...urls, ...[...doc.matchAll(/`GET (\/v1\/[^`]+)`/g)].map((m) => m[1])];
  assert.ok(paths.includes("/v1/public/bill-check") && paths.includes("/v1/public/capabilities"));
  for (const path of paths) {
    if (path.startsWith("/v1/")) assert.ok(openapi.paths[path] || path === "/v1/public/", `no route ${path}`);
    else if (path === "/agent/verdict_closing_desk") await read("frontend/agent/verdict_closing_desk.network.json");
    else if (path !== "/agent/") await read(`frontend${path}`);
  }
  assert.ok(openapi.paths["/v1/public/bill-check"].post);
  assert.ok(openapi.paths["/v1/public/capabilities"].get);
});

test("the documented request body, field names, kinds and limits are the code's", () => {
  assert.equal(kinds.length, 10);
  assert.deepEqual(BillLine.properties.kind.enum, kinds);
  const [bill] = blocks("json").map((b) => JSON.parse(b)).filter((b) => b.lines);
  known(Object.keys(bill), BillRequest);
  for (const line of bill.lines) {
    known(Object.keys(line), BillLine);
    assert.ok(kinds.includes(line.kind));
  }
  const fields = doc.slice(doc.indexOf("### Fields"), doc.indexOf("Amounts are strings"));
  const cells = fields.split("\n").filter((l) => l.startsWith("| `")).flatMap((l) => [...l.split("|")[1].matchAll(/`([\w[\].]+)`/g)].map((m) => m[1]));
  known(cells.filter((c) => !c.startsWith("lines[]")), BillRequest);
  known(cells.filter((c) => c.startsWith("lines[].")).map((c) => c.slice(8)), BillLine);
  assert.deepEqual([...doc.slice(doc.indexOf("| `kind` |")).split("\n\n")[0].matchAll(/^\| `(\w+)` \|/gm)].map((m) => m[1]).slice(1), kinds);
  const reply = doc.slice(doc.indexOf("The reply has")).split("\n\n")[0];
  for (const [, field] of reply.matchAll(/`([a-z]+(?:_[a-z]+)*)`/g)) assert.match(service, new RegExp(`"${field}"`), `${field} is not in the reply`);
  assert.ok(doc.includes(`1 to ${BillRequest.properties.lines.maxItems} fees`));
  assert.match(routes, /"public:bill-check", 30\)/);
  assert.match(routes, /"public:case-read", 120\)/);
  assert.match(doc, /30 a minute/);
  assert.match(doc, /120 a minute/);
});

test("the example page sends real fields and kinds, to the live site, on a press", () => {
  const names = [...page.matchAll(/<(?:input|select) name="(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(names, ["name", "kind", "estimate", "final"]);
  known(names, BillLine);
  known(["lines"], BillRequest);
  assert.deepEqual([...page.matchAll(/<option value="(\w+)"/g)].map((m) => m[1]), kinds);
  assert.ok(page.includes(`const LIVE = "${LIVE}";`));
  assert.equal(page.match(/fetch\(/g).length, 1);
  assert.ok(page.indexOf('addEventListener("submit"') < page.indexOf("fetch("));
  assert.doesNotMatch(page, /innerHTML|src="http/);
  for (const field of ["answer", "reasons"]) assert.match(service, new RegExp(`"${field}":`));
});

test("way 2 names real actions, bridge files and runtime exports", async () => {
  const script = blocks("js").find((b) => b.includes("ActionBridgeClient"));
  const transport = await import("../../frontend/agent/runtime/action-transport.js");
  for (const name of script.match(/import \{ (.+) \} from "\.\/runtime\/action-transport\.js"/)[1].split(", ")) assert.ok(name in transport, name);
  assert.ok(script.includes(`name: "${BILL_CHECK}"`));
  assert.ok(script.indexOf("window.confirm") < script.indexOf("fetch("), "ask before contacting");
  assert.equal(READ_CAPABILITIES.length, 6);
  const manifest = JSON.parse(await read("frontend/agent/agent-manifest.json"));
  assert.equal(manifest.actions.version, 1);
  await read(`frontend/agent/${manifest.actions.bridge}`);
  assert.ok(manifest.networks.some((n) => n.name === "verdict_closing_desk"));
  const listing = blocks("json").map((b) => JSON.parse(b)).find((b) => b.allowed_peers);
  assert.ok(manifestAllowsPeer(`${LIVE}/agent/verdict_closing_desk`, listing));
});
