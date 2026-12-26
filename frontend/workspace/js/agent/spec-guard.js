// Checks the shipped runtime does not make, applied by this page to every network it compiles
// (its own and each partner's) before anything in it runs, and to every partner file it fetches.
//
// MVP Profile 0.3 §3.1 asks a runtime to reject duplicate agent definitions or references, an
// invalid front agent and unsupported executable definitions before any model call. §5 makes a
// redirect to another origin a new destination; the runtime cannot ask for consent in the
// middle of a fetch, so partner files are not fetched through redirects at all.

/**
 * Structural errors the runtime's validator lets through.
 *
 * :param network: The compiled AgentNetwork.
 * :param entry: The manifest entry it was compiled from ({name, front_man, hocon}).
 * :param manifest: The publishing site's manifest.
 * :return: One message per problem; empty when the network may run.
 */
export function strictNetworkErrors(network, entry, manifest) {
  const agents = network.config.tools || [];
  const errors = [];
  const names = agents.map((a) => a.name);
  for (const name of new Set(names.filter((n, i) => names.indexOf(n) !== i))) errors.push(`agent '${name}' is defined more than once`);
  for (const agent of agents) {
    const refs = (agent.tools || []).map((r) => (typeof r === "string" ? r : r?.url || JSON.stringify(r)));
    for (const ref of new Set(refs.filter((r, i) => refs.indexOf(r) !== i))) errors.push(`agent '${agent.name}' lists '${ref}' more than once`);
  }
  const front = network.findFrontMan();
  if (entry?.front_man && entry.front_man !== front) {
    errors.push(`the manifest names '${entry.front_man}' as the front agent, but the network's front agent is '${front}'`);
  }
  if (!manifest?.coded_tools?.bundle) {
    for (const agent of agents) {
      if (agent.class || network.classifyTool(agent.name)?.kind === "coded") {
        errors.push(`'${agent.name}' is executable code, but the manifest declares no coded-tool bundle`);
      }
    }
  }
  return errors;
}

/** Whether `url` goes to the chosen AI provider: the same origin, and a path at or below its base address. */
export function isProviderUrl(url, base) {
  try {
    const target = new URL(url), root = new URL(base);
    return target.origin === root.origin && `${target.pathname}/`.startsWith(`${root.pathname.replace(/\/+$/, "")}/`);
  } catch { return false; }
}

export const SpecGuard = {
  /** Make the runtime's compile step, which every top and partner network passes through, strict. */
  guardCompile(Engine) {
    const compile = Engine.prototype._compile;
    if (compile.specGuarded) return;
    async function strictCompile(base, manifest, entry, options) {
      const compiled = await compile.call(this, base, manifest, entry, options);
      const errors = strictNetworkErrors(compiled.network, entry, manifest);
      if (errors.length) throw new Error(`Network '${compiled.network.name}' (${new URL(base).host}) failed validation: ${errors.join("; ")}`);
      return compiled;
    }
    strictCompile.specGuarded = true;
    Engine.prototype._compile = strictCompile;
  },

  /**
   * Fetch cross-origin GETs without following redirects, unless the caller chose a redirect mode
   * or `exempt(url)` says the request is not a partner file (the model router, for one).
   */
  guardFetch(target, pageOrigin, exempt = () => false) {
    if (target.fetch.specGuarded) return;
    const inner = target.fetch.bind(target);
    async function noRedirects(input, init = {}) {
      const raw = typeof input === "string" ? input : input?.url || String(input?.href || input);
      const url = new URL(raw, pageOrigin);
      const method = String(init.method || input?.method || "GET").toUpperCase();
      if (url.origin === pageOrigin || method !== "GET" || init.redirect || exempt(url.href)) return inner(input, init);
      const response = await inner(input, { ...init, redirect: "manual" });
      if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
        throw new Error(`${url.origin} answered ${url.pathname} with a redirect. A redirect can lead to an origin you did not approve, so partner files are not fetched through redirects.`);
      }
      return response;
    }
    noRedirects.specGuarded = true;
    target.fetch = noRedirects;
  },
};
