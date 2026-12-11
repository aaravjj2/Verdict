import { api } from "./api.js";

const listeners = new Set();

export const store = {
  me: null,
  organization: null,
  mode: "connecting", // connecting | live | unavailable | signed-out
  theme: "editorial",
  system: "a",
  capabilityNote: "",
  draft: {}, // in-memory only: survives an expired-session re-auth in this tab
  lastError: null,

  set(patch) {
    Object.assign(this, patch);
    listeners.forEach((fn) => fn(this));
  },
  subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  can(action) {
    const actions = this.me?.actions || [];
    return actions.includes(action);
  },
  hasRole(...roles) {
    return roles.includes(this.me?.role);
  },
};

export function themeFromUrl() {
  const value = new URLSearchParams(location.search).get("theme");
  return ["editorial", "architectural", "precision"].includes(value) ? value : null;
}

export function applyTheme(theme) {
  const next = ["editorial", "architectural", "precision"].includes(theme) ? theme : "editorial";
  document.documentElement.dataset.theme = next;
  store.theme = next;
  try {
    const url = new URL(location.href);
    if (next === "editorial") url.searchParams.delete("theme");
    else url.searchParams.set("theme", next);
    history.replaceState(history.state, "", url);
  } catch { /* file:// or sandboxed context */ }
}

export function systemFromUrl() {
  const value = new URLSearchParams(location.search).get("system");
  return ["a", "b", "c"].includes(value) ? value : null;
}

// A layout system selects its natural typographic identity, so the three systems
// read as three products rather than three colour schemes. An explicit ?theme=
// still wins for review purposes.
export function applySystem(system, { keepTheme = false } = {}) {
  const next = ["a", "b", "c"].includes(system) ? system : "a";
  document.documentElement.dataset.system = next;
  store.system = next;
  if (!keepTheme) applyTheme({ a: "editorial", b: "precision", c: "architectural" }[next]);
  try {
    const url = new URL(location.href);
    if (next === "a") url.searchParams.delete("system");
    else url.searchParams.set("system", next);
    history.replaceState(history.state, "", url);
  } catch { /* file:// or sandboxed context */ }
}

export async function loadSession() {
  try {
    const me = await api.me();
    store.set({ me, mode: "live", lastError: null });
    // Only roles that may read the organisation ask for it; a predictable 403
    // would otherwise show up as console noise on every visit.
    if ((me.actions || []).includes("organization.read") || me.role === "org_admin") {
      try {
        const organization = await api.organization();
        store.set({ organization });
      } catch { /* metadata is optional chrome */ }
    }
    return me;
  } catch (error) {
    if (error.status === 401) {
      store.set({ me: null, mode: "signed-out", lastError: error });
      return null;
    }
    store.set({ me: null, mode: "unavailable", lastError: error });
    return null;
  }
}

export async function signOut() {
  try { await api.logout(); } catch { /* the cookie is cleared server-side when possible */ }
  // A model-provider key must never outlive the signed-in principal in this tab.
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i -= 1) {
      const name = sessionStorage.key(i);
      if (name && name.startsWith("verdict.evidence-review.setup")) sessionStorage.removeItem(name);
    }
  } catch { /* storage can be unavailable; the in-memory setup is scoped per principal */ }
  store.set({ me: null, organization: null, mode: "signed-out", draft: {} });
}

// Field-level draft preservation: a recoverable failure must never blank a form.
export function saveDraft(key, values) {
  store.draft[key] = { ...values, at: Date.now() };
}
export function readDraft(key) {
  return store.draft[key] || null;
}
export function clearDraft(key) {
  delete store.draft[key];
}
