// The insurer's business code: its session, its policy records and its one write, the
// binder evidence submission. The page, the page's assistant actions and the shared write
// window all use this class, so they apply the same rules.
import { SITE } from "./config.js";
import { validateBinderEvidence } from "../evidence-validation.js";

const RECORDS_URL = new URL("../data/binders.json", import.meta.url).href;

export class PortalStore {
  /** The insurer identity saved on this origin, or null when signed out or expired. */
  static session() {
    try {
      const saved = JSON.parse(localStorage.getItem(SITE.storageKey) || "null");
      if (!saved || !saved.token || Date.parse(saved.expires_at) <= Date.now()) {
        localStorage.removeItem(SITE.storageKey);
        return null;
      }
      return saved;
    } catch {
      return null;
    }
  }

  static signOut() { localStorage.removeItem(SITE.storageKey); }

  /**
   * Accept this site's own insurer credential from the lender workspace that opened this
   * window. Only the exact lender origin, only the opener, and only a credential that the
   * control plane confirms is an insurance-peer identity. The window asks with ?handoff.
   *
   * :return: A promise of the saved session, or null.
   */
  static acceptHandoff() {
    if (!window.opener || !new URLSearchParams(location.search).has("handoff")) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => { window.removeEventListener("message", onMessage); resolve(null); }, 20000);
      async function onMessage(event) {
        if (event.origin !== SITE.lenderOrigin || event.source !== window.opener || event.data?.type !== "mortgage-peer-credential") {
          return;
        }
        window.removeEventListener("message", onMessage);
        clearTimeout(timer);
        const token = String(event.data.token || "");
        const me = await PortalStore.call("GET", "/v1/me", undefined, token).catch(() => null);
        if (!me || me.role !== SITE.role) {
          resolve(null);
          return;
        }
        const saved = { token, principal_id: me.principal_id, display_name: me.display_name, organization_id: me.organization_id,
          expires_at: String(event.data.expires_at || new Date(Date.now() + 3600e3).toISOString()) };
        localStorage.setItem(SITE.storageKey, JSON.stringify(saved));
        history.replaceState(null, "", location.pathname);
        resolve(saved);
      }
      window.addEventListener("message", onMessage);
      window.opener.postMessage({ type: "mortgage-peer-handoff-ready", role: SITE.role, site: SITE.name }, SITE.lenderOrigin);
    });
  }

  /**
   * One call to the lender's control plane as this insurer. Never sends cookies.
   *
   * :return: A promise of the JSON body.
   * :raises Error: With .status and .code when the control plane refuses.
   */
  static async call(method, path, body, token = PortalStore.session()?.token, idempotencyKey = null) {
    const headers = { Accept: "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    const limit = AbortSignal.timeout(20_000);
    let response, data;
    try {
      response = await fetch(`${SITE.apiBase}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        credentials: "omit", cache: "no-store", redirect: "error", signal: limit });
      data = await response.json().catch((error) => { if (limit.aborted) throw error; return {}; });
    } catch (cause) {
      if (!limit.aborted) throw new Error("The lender's control plane could not be reached.", { cause });
      throw Object.assign(new Error(method === "GET"
        ? "The lender's control plane took too long to answer. Try again."
        : "The lender's control plane took too long to answer, so it may have received this. Check the task before sending again."), { code: "TIMEOUT" });
    }
    if (!response.ok) {
      const error = new Error(data.message || `HTTP ${response.status}`);
      error.status = response.status;
      error.code = data.code || "";
      error.details = data.details || {};
      throw error;
    }
    return data;
  }

  /** Why a call failed, for people: the lender's refusal, or that no answer came. */
  static refusal(error) { return error.status ? `The control plane refused: ${error.code || error.message}` : error.message; }

  /** The evidence fields this insurer may be asked for: public task-kind metadata. */
  static requirements() { return PortalStore.call("GET", `/v1/task-kinds/${SITE.taskKind}`, undefined, null); }

  /** The insurer's own synthetic policy records, keyed by the lender's loan reference. */
  static async records() {
    const response = await fetch(RECORDS_URL, { cache: "no-store", credentials: "omit" });
    return (await response.json()).records || {};
  }

  static async assignedTasks() {
    const { items } = await PortalStore.call("GET", "/v1/assigned-tasks");
    return items.filter((task) => task.kind === SITE.taskKind);
  }

  static getTask(taskId) { return PortalStore.call("GET", `/v1/tasks/${encodeURIComponent(taskId)}`); }

  /**
   * Check whether this insurer can answer one task now, and with which fields.
   *
   * :param taskId: The lender's task id.
   * :return: {ok: true, task, record, fields} or {ok: false, reason}.
   */
  static async prepare(taskId) {
    if (typeof taskId !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(taskId)) {
      return { ok: false, reason: "That is not a task id." };
    }
    if (!PortalStore.session()) {
      return { ok: false, reason: `Nobody is signed in to ${SITE.name} in this browser. Open the ${SITE.name} site from the lender workspace as the insurer, then try again.` };
    }
    let task;
    try {
      task = await PortalStore.getTask(taskId);
    } catch (error) {
      return { ok: false, reason: error.status === 404 ? "No task with that id is assigned to this insurer." : PortalStore.refusal(error) };
    }
    if (task.kind !== SITE.taskKind) return { ok: false, reason: `This insurer answers ${SITE.taskKind} tasks only.` };
    if (!["CREATED", "INVITED"].includes(task.state)) return { ok: false, reason: `The task is ${task.state}, so it takes no new evidence.` };
    const record = (await PortalStore.records())[task.loan_ref];
    if (!record) return { ok: false, reason: `This insurer has no policy record for loan reference ${task.loan_ref}.` };
    const checked = validateBinderEvidence(record, task.permitted_fields);
    if (!checked.ok) return { ok: false, reason: checked.reason };
    return { ok: true, task, record, fields: checked.fields };
  }

  /**
   * Submit the binder evidence for one task under this insurer's identity.
   *
   * :return: The control plane's submission receipt, or {ok: false, reason}.
   */
  static async submit(taskId) {
    const ready = await PortalStore.prepare(taskId);
    if (!ready.ok) return ready;
    try {
      const receipt = await PortalStore.call("POST", `/v1/tasks/${encodeURIComponent(taskId)}/submissions`, { fields: ready.fields },
        undefined, `harborline-${taskId}`);
      return { ok: true, ...receipt, fields: ready.fields, loan_ref: ready.task.loan_ref };
    } catch (error) {
      return { ok: false, reason: PortalStore.refusal(error), code: error.code };
    }
  }

  /** Readable lines for a binder record. Display only. */
  static describe(fields) {
    const money = (minor) => Number.isInteger(minor) ? `$${(minor / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}` : "—";
    return [
      ["Binder status", fields.binder_status ?? "—"],
      ["Dwelling coverage", money(fields.coverage_amount_minor)],
      ["Annual premium", money(fields.annual_premium_minor)],
      ["Effective date", fields.effective_date ?? "—"],
      ["Open exception", fields.open_exception ?? "none"],
    ];
  }
}
