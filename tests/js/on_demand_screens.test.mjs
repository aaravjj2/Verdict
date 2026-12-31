// The workspace fetches a screen when it is first needed, and the page announces the files every visit needs.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

const ROOT = new URL("../../frontend/", import.meta.url).pathname;
const read = (file) => readFileSync(join(ROOT, file), "utf8");
function closure(file, seen = new Set()) {
  if (seen.has(file)) return seen;
  seen.add(file);
  for (const [, to] of read(file).matchAll(/^(?:import|export)\b[^;]*?from\s+"([^"]+)"/gms)) closure(normalize(join(dirname(file), to)), seen);
  return seen;
}

test("the page preloads exactly the files that every visit needs", () => {
  const announced = [...read("app.html").matchAll(/rel="modulepreload" href="([^"]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(announced, [...closure("shared/ws/app.js")].sort());
});

test("a screen download that fails after the visitor has left does not paint over the new route", () => {
  const app = read("shared/ws/app.js");
  const open = app.slice(app.indexOf("async function open("), app.indexOf("\nasync function route("));
  const catchStart = open.indexOf("} catch");
  const catchBody = open.slice(catchStart, open.indexOf("\n  }", catchStart));
  assert.match(catchBody, /if \(location\.hash !== requestedHash\) return;/);
  assert.ok(catchBody.indexOf("if (location.hash !== requestedHash) return;") < catchBody.indexOf("paint("));
});

test("every route names a screen file that exports what the router calls", () => {
  const app = read("shared/ws/app.js");
  const files = Object.fromEntries([...app.match(/const files = \{([\s\S]*?)\}/)[1].matchAll(/(\w+): "(\w+)"/g)].map((m) => [m[1], m[2]]));
  const calls = [...app.matchAll(/case "(\w+)":.*?await view\.(\w+)\(/g)].map((m) => [m[1], m[2]]).concat([["overview", "viewOverview"], ["loan", "leaveInvestigation"]]);
  assert.deepEqual([...new Set(calls.map(([route]) => route))].sort(), Object.keys(files).sort());
  for (const [route, name] of calls) {
    const file = `shared/ws/screens/${files[route]}.js`;
    assert.ok(existsSync(join(ROOT, file)), file);
    assert.match(read(file), new RegExp(`export (async )?function ${name}\\b`), `${file} exports ${name}`);
  }
});
