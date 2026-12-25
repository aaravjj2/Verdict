// Read-only site actions for the public closing desk.
// agent-manifest.json loads this module through "actions.module". Only the names in
// "actions.agentTools" become model tools, called website_<name>.
//
// Every action is one GET request against FastAPI's /v1/public surface. The backend catalog
// supplies the descriptions and schemas, so nothing about the capabilities is copied here, and
// the allowlist below rejects anything that is not one of the six read-only capabilities.
// There is no write, approval, partner or model call in this module.

/** The six public capabilities this site may register. Anything else is ignored. */
export const READ_CAPABILITIES = Object.freeze([
  "get_case_status",
  "list_evidence_findings",
  "list_outstanding_evidence_requirements",
  "explain_tolerance_findings",
  "get_audit_summary",
  "get_review_authorization_status",
]);

const ALLOWED = new Set(READ_CAPABILITIES);

/** Same-origin API root in a browser; empty in non-browser tests that stub fetch. */
function apiRoot() {
  return typeof location !== "undefined" && /^https?:$/.test(location.protocol || "") ? location.origin : "";
}

export class SiteActions {
  /**
   * Fetch one public JSON resource from this origin.
   *
   * :param path: An absolute path on this origin, starting with /v1/public/.
   * :return: The decoded JSON body; throws an Error with .code on a non-2xx response.
   */
  static async request(path) {
    const limit = AbortSignal.timeout(20_000);
    const checkTime = () => {
      if (limit.aborted) throw Object.assign(new Error("The public case read took too long. Try again."), { code: "TIMEOUT" });
    };
    let response;
    try {
      response = await fetch(`${apiRoot()}${path}`, { cache: "no-store", credentials: "omit", signal: limit });
    } catch (error) {
      checkTime();
      throw error;
    }
    let body = null;
    let badJson = false;
    try {
      body = await response.json();
    } catch {
      checkTime();
      badJson = true;
    }
    if (!response.ok) {
      const error = new Error(body?.message || `The public case read failed (HTTP ${response.status}).`);
      error.code = body?.code || `HTTP_${response.status}`;
      error.status = response.status;
      throw error;
    }
    if (badJson) {
      const error = new Error(`The public case read did not return JSON (HTTP ${response.status}).`);
      error.code = "INVALID_JSON";
      error.status = response.status;
      throw error;
    }
    return body;
  }

  /**
   * Register the catalog's read-only capabilities with the runtime.
   *
   * :param actions: The runtime registry facade with a register(definition) method.
   */
  static async registerActions(actions) {
    const catalog = await SiteActions.request("/v1/public/capabilities");
    for (const cap of catalog.items || []) {
      // Allowlist and effect check: only the six read capabilities can ever be registered.
      if (cap.effect !== "read" || !ALLOWED.has(cap.name)) continue;
      actions.register({
        name: cap.name,
        description: `${cap.description} Read only.`.slice(0, 1000),
        effect: "read",
        inputSchema: cap.input_schema,
        timeoutMs: 20000,
        execute: (args) => SiteActions.request(
          `/v1/public/cases/${encodeURIComponent(args.case_ref)}/${encodeURIComponent(cap.name)}`),
      });
    }
  }
}

export const registerActions = SiteActions.registerActions;
