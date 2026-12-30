// One shared read on Verdict's site, by the open route: its published agent file, then its action
// bridge and catalog. ask-lender.js keeps its own copy of this, because both partner sites carry
// that file unchanged.
import { SITE } from "./config.js";

export const LENDER = new URL("/agent/", SITE.lenderOrigin);

/** Run one of Verdict's shared reads once, and give back what it answered. */
export async function readFromVerdict(name, args) {
  const { ActionBridgeClient, sameOriginAsset } = await import("../runtime/action-transport.js");
  // A redirect could lead to a site the visitor did not agree to.
  const response = await fetch(new URL("agent-manifest.json", LENDER), {
    cache: "no-store", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const manifest = await response.json();
  if (manifest.actions?.version !== 1) throw new Error("no shared actions");
  const client = new ActionBridgeClient(sameOriginAsset(LENDER.href, manifest.actions.bridge), "Verdict");
  // Closing the client ends every request that still waits, so a silent site cannot hold the page.
  const limit = setTimeout(() => client.dispose(), 30_000);
  try {
    await client.connect();
    const catalog = await client.request("catalog");
    if (!Array.isArray(catalog) || !catalog.some((a) => a?.name === name && a.effect === "read")) throw new Error("no shared read");
    return await client.request("execute", { name, args, requestId: crypto.randomUUID(), slyData: {} });
  } finally {
    clearTimeout(limit);
    client.dispose();
  }
}
