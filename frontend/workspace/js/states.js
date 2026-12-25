// Loading, empty, disconnected, permission-denied, conflict, rate-limit, error and stale states shared by every screen.

import { h, mount, mono } from "./dom.js";
import { formatErrorGuidance } from "./views/ledger-model.js";

export function isPermissionDenial(err) {
  return Boolean(err?.permissionDenied || err?.kind === "forbidden" || err?.status === 403);
}

/**
 * Resolve multiple requests fail-closed: any permission denial triggers `denied` immediately even if
 * a peer request already rejected with a non-denial network/server error or is still pending.
 */
export async function settledFailClosed(promises, opts = {}) {
  let denyErr = null;
  const abortSignal = new Promise((res) => {
    if (!opts.signal) return;
    if (opts.signal.aborted) res();
    else opts.signal.addEventListener?.("abort", () => res(), { once: true });
  });
  const tracked = promises.map((p) =>
    Promise.resolve(p).catch((err) => {
      if (isPermissionDenial(err) && !denyErr) {
        denyErr = err;
        opts.onDenied?.(err);
      }
      throw err;
    }),
  );
  const outcome = await Promise.race([
    Promise.all(tracked).then(
      values => ({ status: "fulfilled", values }),
      error => ({ status: error?.name === "AbortError" ? "aborted" : "rejected", error }),
    ),
    abortSignal.then(() => ({ status: "aborted" })),
  ]);
  return denyErr ? { status: "denied", error: denyErr } : outcome;
}

export function loading(label = "Loading") {
  return h("div", { class: "state state-loading", role: "status", "aria-live": "polite" },
    h("div", { class: "skeleton" }, h("span"), h("span"), h("span")), h("p", { class: "sr-only" }, `${label}…`));
}

export function empty(title, detail, action) {
  return h("div", { class: "state state-empty" }, h("h2", {}, title), detail ? h("p", {}, detail) : null, action || null);
}

export function errorState(err, retry) {
  const g = formatErrorGuidance(err);
  const retryBtn = retry && g.retryLabel
    ? h("button", { type: "button", class: "btn", onclick: retry }, g.retryLabel)
    : null;
  const startBtn = g.showStartSession
    ? h("a", { class: "btn btn-primary", href: "#/start" }, "Start a new session")
    : null;
  const showCode = err?.code && !["network", "unauthenticated", "forbidden", "not_found"].includes(err.kind);

  return h("div", { class: `state state-${g.variant}`, role: "alert" },
    h("h2", {}, g.title),
    h("p", {}, g.message),
    g.hint ? h("p", { class: "hint" }, g.hint) : null,
    showCode ? h("p", { class: "hint" }, "Code ", mono(err.code)) : null,
    err?.correlationId && !isPermissionDenial(err) ? h("p", { class: "hint" }, "Correlation ", mono(err.correlationId)) : null,
    startBtn || retryBtn);
}

/**
 * Load data into a container with consistent state handling.
 * `render(data)` returns nodes; `isEmpty(data)` optionally returns an empty-state node.
 */
export async function load(container, fetcher, render, { label, isEmpty } = {}) {
  mount(container, loading(label));
  const run = async () => {
    try {
      const data = await fetcher();
      const emptyNode = isEmpty ? isEmpty(data) : null;
      mount(container, emptyNode || render(data));
      return data;
    } catch (err) {
      if (err?.name === "AbortError") return null;
      mount(container, errorState(err, () => load(container, fetcher, render, { label, isEmpty })));
      return null;
    }
  };
  return run();
}

/** "As of" indicator that turns into a stale warning when data is older than `maxAgeSec` or marked stale. */
export class Freshness {
  constructor({ maxAgeSec = 90, onRefresh }) {
    this.maxAgeSec = maxAgeSec;
    this.onRefresh = onRefresh;
    this.at = Date.now();
    this.forced = null;
    this.el = h("div", { class: "freshness", role: "status", "aria-live": "polite" });
    this.timer = setInterval(() => this.paint(), 5000);
    this.paint();
  }
  touch() { this.at = Date.now(); this.forced = null; this.paint(); }
  markStale(reason) { this.forced = reason; this.paint(); }
  /** The stream closed cleanly: clear the transport warning but keep the real data age. */
  markLive() { this.forced = null; this.paint(); }
  paint() {
    const age = Math.round((Date.now() - this.at) / 1000);
    const stale = this.forced || age > this.maxAgeSec;
    this.el.className = `freshness${stale ? " is-stale" : ""}`;
    mount(this.el,
      h("span", { class: "dot", "aria-hidden": "true" }),
      stale ? h("span", {}, this.forced || `Data is ${Math.round(age / 60) || 1} min old and may be stale.`)
        : h("span", {}, `Live · updated ${age < 5 ? "just now" : `${age}s ago`}`),
      this.onRefresh ? h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: () => this.onRefresh() }, "Refresh") : null);
  }
  destroy() { clearInterval(this.timer); }
}
