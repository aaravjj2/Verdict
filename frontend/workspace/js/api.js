// Shared API client for the operational workspace, the peer portals and the agent site actions.
// Every response is real server state; nothing here fabricates or caches domain values.

const KIND_BY_STATUS = { 401: "unauthenticated", 403: "forbidden", 404: "not_found", 409: "conflict", 412: "conflict",
  422: "invalid", 429: "rate_limited" };

export class ApiError extends Error {
  constructor({ kind, status = 0, code = "", message = "", correlationId = null, details = {}, maskedLoan = false }) {
    super(message || code || kind);
    this.kind = kind;            // network | unauthenticated | forbidden | not_found | conflict | invalid | rate_limited | server
    this.status = status;
    this.code = code;
    this.correlationId = correlationId;
    this.details = details;
    // A missing loan is masked as 404 by the server, so a plain 404 is not a permission denial.
    this.permissionDenied = kind === "forbidden" || (kind === "not_found" && maskedLoan);
  }
}

export function apiBase() {
  const fromQuery = new URLSearchParams(location.search).get("api");
  if (fromQuery && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(fromQuery)) return fromQuery;
  return document.querySelector('meta[name="mortgage-api"]')?.content || "";
}

export class Api {
  constructor({ base = apiBase(), token = () => null, onAuthLost = () => {} } = {}) {
    this.base = base;
    this.token = token;
    this.onAuthLost = onAuthLost;
    // Served by the API itself: the workspace session is an HttpOnly cookie, and the API rejects a browser
    // write without `X-Verdict-Request: 1`. A peer site or the lab loads us cross-origin and must never send it.
    this.cookies = base === "";
  }

  async request(method, path, { body, headers = {}, signal, auth = true, bearer = null } = {}) {
    const h = { Accept: "application/json", ...headers };
    const tok = bearer || (auth ? this.token() : null);
    if (tok) h.Authorization = `Bearer ${tok}`;
    if (body !== undefined) h["Content-Type"] = "application/json";
    if (this.cookies && method !== "GET" && method !== "HEAD") h["X-Verdict-Request"] = "1";
    let res;
    try {
      // Bearer tokens only for demo sessions; the loopback workspace cookie never reaches a peer origin.
      res = await fetch(this.base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), signal,
        cache: "no-store", credentials: this.cookies ? "same-origin" : "omit" });
    } catch (e) {
      if (e.name === "AbortError") throw e;
      throw new ApiError({ kind: "network", message: "The control plane API is unreachable." });
    }
    const cid = res.headers.get("X-Correlation-ID");
    let data = null;
    try {
      const text = await res.text();
      if (text) {
        try { data = JSON.parse(text); } catch { data = { message: text.slice(0, 200) }; }
      }
    } catch (readErr) {
      // Preserve HTTP error classification (e.g. 403/404) even if the body read fails or aborts.
      if (res.ok) throw readErr;
    }
    if (!res.ok) {
      const err = new ApiError({ kind: KIND_BY_STATUS[res.status] || "server", status: res.status, code: data?.code || "",
        // authorize_loan hides out-of-scope loans behind a 404, even on nested reads.
        maskedLoan: method === "GET" && (data?.message === "loan not found" ||
          /^\/v1\/loans\/[^/?]+(?:\?|$)/.test(path)),
        message: data?.message || res.statusText, correlationId: data?.correlation_id || cid, details: data?.details || {} });
      if (err.kind === "unauthenticated" && auth) this.onAuthLost(err);
      throw err;
    }
    return data;
  }

  get(path, opts) { return this.request("GET", path, opts); }
  post(path, body, opts = {}) { return this.request("POST", path, { ...opts, body }); }

  // ---- typed endpoints -------------------------------------------------------
  health() { return this.request("GET", "/health", { auth: false }); }
  createSession() { return this.request("POST", "/v1/demo/sessions", { auth: false }); }
  /** Demo mode serves no /v1/demo/samples route in a workspace; 404 is the mode signal, 401 means demo + signed out. */
  demoMode() {
    return this.request("GET", "/v1/demo/samples", { auth: false }).then(() => true)
      .catch((err) => err.status !== 404);
  }
  /** Restore a cookie session without firing the auth-lost path. */
  sessionMe() { return this.request("GET", "/v1/me", { auth: false }); }
  login(body) { return this.request("POST", "/v1/session/login", { auth: false, body }); }
  logout() { return this.request("POST", "/v1/session/logout", { auth: false }); }
  acceptInvitation(body) { return this.request("POST", "/v1/invitations/accept", { auth: false, body }); }
  organization() { return this.get("/v1/organization"); }
  members() { return this.get("/v1/organization/members"); }
  inviteStaff(body) { return this.post("/v1/organization/invitations", body); }
  createLoan(body, key) { return this.post("/v1/loans", body, { headers: idem(key) }); }
  saveLoanEstimate(id, body, key) { return this.request("PATCH", "/v1/loans/" + enc(id), { body, headers: idem(key) }); }
  updateLoanDraft(id, body, key) { return this.request("PATCH", `/v1/loans/${enc(id)}`, { body, headers: idem(key) }); }
  receipt(taskId, submissionId) { return this.get(`/v1/tasks/${enc(taskId)}/submissions/${enc(submissionId)}`); }
  me() { return this.get("/v1/me"); }
  dashboard(opts) { return this.get("/v1/dashboard", opts); }
  portfolio(opts) { return this.get("/v1/portfolio", opts); }
  queue(mine = false, opts) { return this.get(`/v1/queue${mine ? "?mine=true" : ""}`, opts); }
  loan(id, opts) { return this.get(`/v1/loans/${enc(id)}`, opts); }
  loanVersion(id, v, opts) { return this.get(`/v1/loans/${enc(id)}/versions/${v}`, opts); }
  artifacts(id) { return this.get(`/v1/loans/${enc(id)}/artifacts`); }
  evidence(artifactId) { return this.get(`/v1/artifacts/${enc(artifactId)}/evidence`); }
  upload(id, body) { return this.post(`/v1/loans/${enc(id)}/artifacts`, body); }
  evaluations(id) { return this.get(`/v1/loans/${enc(id)}/evaluations`); }
  evaluation(evalId) { return this.get(`/v1/evaluations/${enc(evalId)}`); }
  evaluate(id, expectedVersion) { return this.post(`/v1/loans/${enc(id)}/evaluations`, { expected_version: expectedVersion }); }
  proposals(id) { return this.get(`/v1/loans/${enc(id)}/proposals`); }
  correctionPreview(id) { return this.get(`/v1/loans/${enc(id)}/correction-preview`); }
  proposal(pid) { return this.get(`/v1/proposals/${enc(pid)}`); }
  propose(id, body, key) { return this.post(`/v1/loans/${enc(id)}/proposals`, body, { headers: idem(key) }); }
  decide(pid, body, key) { return this.post(`/v1/proposals/${enc(pid)}/decisions`, body, { headers: idem(key) }); }
  approvals(status) { return this.get(`/v1/approvals${status ? `?status=${enc(status)}` : ""}`); }
  loanTasks(id) { return this.get(`/v1/loans/${enc(id)}/tasks`); }
  createTask(id, body) { return this.post(`/v1/loans/${enc(id)}/tasks`, body); }
  /** Workspace counterparties are invited per task: one task, one code, one scoped session. */
  inviteCounterparty(id, body, key) { return this.post(`/v1/loans/${enc(id)}/counterparty-invitations`, body, { headers: idem(key) }); }
  assignedTasks() { return this.get("/v1/assigned-tasks"); }
  task(taskId) { return this.get(`/v1/tasks/${enc(taskId)}`); }
  taskKind(kind) { return this.get(`/v1/task-kinds/${enc(kind)}`); }
  submit(taskId, fields, key) { return this.post(`/v1/tasks/${enc(taskId)}/submissions`, { fields }, { headers: idem(key) }); }
  directory() { return this.get("/v1/directory"); }
  audit(id, cursor = 0) { return this.get(`/v1/loans/${enc(id)}/audit?cursor=${cursor}&limit=500`); }
  verifyAudit(id) { return this.get(`/v1/loans/${enc(id)}/audit/verify`); }
  auditExport(id) { return this.get(`/v1/loans/${enc(id)}/audit/export`); }
  samples() { return this.get("/v1/demo/samples"); }
  sample(sid) { return this.get(`/v1/demo/samples/${enc(sid)}`); }
  capabilities(kind) { return this.request("GET", `/v1/capabilities${kind ? `?agent_kind=${enc(kind)}` : ""}`, { auth: false }); }
  agentRuns(loanId) { return this.get(`/v1/agent-runs${loanId ? `?loan_id=${enc(loanId)}` : ""}`); }
  agentRun(runId) { return this.get(`/v1/agent-runs/${enc(runId)}`); }
  createAgentRun(body) { return this.post("/v1/agent-runs", body); }
  cancelAgentRun(runId, reason) { return this.post(`/v1/agent-runs/${enc(runId)}/cancel`, { reason }); }
  transitionAgentRun(runId, state, reason) { return this.post(`/v1/agent-runs/${enc(runId)}/transitions`, { state, reason }); }
  /** One gateway capability call under a run credential (never the human session token). */
  invokeCapability(runId, runToken, { tool, agent, arguments: args }, key) {
    return this.post(`/v1/agent-runs/${enc(runId)}/invocations`, { tool, agent, arguments: args },
      { bearer: runToken, auth: false, headers: idem(key) });
  }
  /** Offline Automation: the deterministic engine advances the run under its own credential. No model is called. */
  advanceAutomation(runId, runToken, body = {}) {
    return this.post(`/v1/agent-runs/${enc(runId)}/automation`, body, { bearer: runToken, auth: false });
  }
  automationLog(runId) { return this.get(`/v1/agent-runs/${enc(runId)}/automation`); }
  /** Continue an offline run (or answer its pending confirmation) with the authorizing person's own session. */
  resumeAutomation(runId, body = {}) { return this.post(`/v1/agent-runs/${enc(runId)}/automation/resume`, body); }

  /** Server-sent events over fetch (EventSource cannot send Authorization). Calls onEvent per event; resolves when closed. */
  async stream(loanId, { cursor = null, onEvent, signal }) {
    const qs = new URLSearchParams({ wait: "55" });
    if (cursor !== null) qs.set("cursor", String(cursor));
    // A workspace session is cookie-only: any Authorization header makes the API ignore the cookie and answer 401.
    const headers = { Accept: "text/event-stream" };
    const tok = this.token();
    if (tok) headers.Authorization = `Bearer ${tok}`;
    const res = await fetch(`${this.base}/v1/loans/${enc(loanId)}/events?${qs}`, {
      headers, signal, cache: "no-store",
      credentials: this.cookies ? "same-origin" : "omit" });
    if (!res.ok || !res.body) {
      let maskedLoan = false;
      if (res.status === 404 && res.body) {
        try { maskedLoan = (await res.json())?.message === "loan not found"; }
        catch { /* An unavailable stream alone does not establish revoked access. */ }
      }
      throw new ApiError({ kind: KIND_BY_STATUS[res.status] || "server", status: res.status, maskedLoan });
    }
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    let last = cursor;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let idx;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const ev = { id: null, event: "message", data: "" };
        for (const line of block.split("\n")) {
          if (line.startsWith("id: ")) ev.id = line.slice(4);
          else if (line.startsWith("event: ")) ev.event = line.slice(7);
          else if (line.startsWith("data: ")) ev.data += line.slice(6);
        }
        if (ev.data) {
          last = Number(ev.id);
          try { onEvent({ seq: last, type: ev.event, ...JSON.parse(ev.data) }); } catch { /* malformed event ignored */ }
        }
      }
    }
    return last;
  }
}

function enc(v) { return encodeURIComponent(String(v)); }
function idem(key) { return key ? { "Idempotency-Key": key } : {}; }

export function newKey(prefix) {
  const r = crypto.getRandomValues(new Uint8Array(9));
  return `${prefix}-${Array.from(r, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}
