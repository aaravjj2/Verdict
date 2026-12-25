import { api } from "./api.js";

const listeners = new Set();

export const store = {
  me: null,
  organization: null,
  mode: "connecting", // connecting | live | unavailable | signed-out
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

export async function loadSession() {
  try {
    const me = await api.me();
    store.set({ me, mode: "live", lastError: null });
    // Only roles that may read the organization ask for it; a predictable 403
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
  await api.logout();
  // A model-provider key must never outlive the signed-in principal in this tab.
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i -= 1) {
      const name = sessionStorage.key(i);
      if (name && name.startsWith("verdict.evidence-review.setup")) sessionStorage.removeItem(name);
    }
  } catch { /* storage can be unavailable; the in-memory setup is scoped per principal */ }
  store.set({ me: null, organization: null, mode: "signed-out" });
}
