/* Same-origin by default, portable by configuration.
 *
 * The workspace talks to the server's documented /v1 API. Where that API lives
 * is deployment configuration, never a build assumption:
 *
 *   window.VERDICT_CONFIG = { apiOrigin: "https://api.example.com" }
 *   <meta name="verdict-api-origin" content="https://api.example.com">
 *
 * With neither set, requests go to this origin ("/v1"), which is how the
 * reference server serves the product. A configured origin also enables the
 * HTTP-only session cookie on a cross-origin deployment (credentials include).
 *
 * The browser holds only the server's cookie; no identity or token is stored
 * here, and no financial value is computed in this file.
 */
const CONFIG = (typeof window !== "undefined" && window.VERDICT_CONFIG) || {};
const meta = typeof document !== "undefined" ? document.querySelector('meta[name="verdict-api-origin"]') : null;

export const apiOrigin = String(CONFIG.apiOrigin || (meta && meta.content) || "").trim().replace(/\/+$/, "");
export const crossOrigin = Boolean(apiOrigin) && apiOrigin !== location.origin;
const BASE = `${apiOrigin}/v1`;

/** The absolute URL of a server-supplied path (a receipt_url, for example). */
export function apiUrl(path) {
  if (!path) return BASE;
  if (/^https?:\/\//i.test(path)) return path;
  return `${apiOrigin}${path.startsWith("/") ? path : `/${path}`}`;
}

export class ApiError extends Error {
  constructor(status, payload) {
    super(payload?.message || `Request failed (${status})`);
    this.status = status;
    this.code = payload?.code || (status === 401 ? "UNAUTHENTICATED" : null);
    this.correlation = payload?.correlation_id || null;
    this.details = payload?.details || null;
  }
}

let lastRequestId = 0;

async function request(url, { method = "GET", body, idempotency, headers: extra } = {}) {
  const headers = { Accept: "application/json", ...(extra || {}) };
  if (method !== "GET") headers["X-Verdict-Request"] = "1";
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (idempotency) headers["Idempotency-Key"] = idempotency;
  if (method !== "GET") lastRequestId += 1;

  let response;
  try {
    response = await fetch(url, {
      method,
      credentials: crossOrigin ? "include" : "same-origin",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    });
  } catch (error) {
    const offline = new ApiError(0, {
      code: "WORKSPACE_UNAVAILABLE",
      message: "The workspace API is not reachable from this page.",
    });
    offline.cause = error;
    throw offline;
  }

  const text = await response.text();
  let payload = null;
  if (text) {
    try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
  }
  if (!response.ok) throw new ApiError(response.status, payload);
  return payload;
}

const call = (method, path, options = {}) => request(BASE + path, { method, ...options });

export const api = {
  probe: () => call("GET", "/me"),
  me: () => call("GET", "/me"),
  organization: () => call("GET", "/organization"),
  login: (body) => call("POST", "/session/login", { body }),
  logout: () => call("POST", "/session/logout", { body: {} }),
  acceptInvitation: (body) => call("POST", "/invitations/accept", { body }),
  dashboard: () => call("GET", "/dashboard"),
  loans: ({ q = "", readiness = "", limit = 12, cursor = "" } = {}) => {
    const query = new URLSearchParams();
    if (q) query.set("q", q);
    if (readiness) query.set("readiness", readiness);
    if (cursor) query.set("cursor", cursor);
    query.set("limit", String(limit));
    return call("GET", `/loans?${query.toString()}`);
  },
  loan: (id) => call("GET", `/loans/${id}`),
  loanVersion: (id, version) => call("GET", `/loans/${id}/versions/${version}`),
  contradictions: (id) => call("GET", `/loans/${encodeURIComponent(id)}/contradictions`),
  createLoan: (body) => call("POST", "/loans", { body, idempotency: key("loan") }),
  saveLoanEstimate: (id, body) => call("PATCH", "/loans/" + encodeURIComponent(id), { body, idempotency: key("loan-estimate") }),
  evaluations: (id) => call("GET", `/loans/${id}/evaluations`),
  evaluation: (evaluationId) => call("GET", `/evaluations/${evaluationId}`),
  evaluate: (id, body) => call("POST", `/loans/${id}/evaluations`, { body, idempotency: key("eval") }),
  uploadArtifact: (id, body) => call("POST", `/loans/${id}/artifacts`, { body, idempotency: key("artifact") }),
  artifacts: (id) => call("GET", `/loans/${id}/artifacts`),
  evidence: (artifactId) => call("GET", `/artifacts/${encodeURIComponent(artifactId)}/evidence`),
  requestTask: (id, body) => call("POST", `/loans/${id}/counterparty-invitations`, { body, idempotency: key("task") }),
  taskKind: (kind) => call("GET", `/task-kinds/${kind}`),
  assignedTasks: () => call("GET", "/assigned-tasks"),
  loanStatus: (id) => call("GET", `/loans/${id}/status`),
  portfolio: params => call("GET", `/portfolio?${new URLSearchParams(params)}`),
  scenario: (id, changes) => call("POST", `/loans/${encodeURIComponent(id)}/scenarios`, { body: { changes } }),
  correctionPreview: (id) => call("GET", `/loans/${id}/correction-preview`),
  proposals: (id) => call("GET", `/loans/${id}/proposals`),
  createProposal: (id, body) => call("POST", `/loans/${id}/proposals`, { body, idempotency: key("proposal") }),
  proposal: (proposalId) => call("GET", `/proposals/${proposalId}`),
  decide: (proposalId, body) => call("POST", `/proposals/${proposalId}/decisions`, { body, idempotency: key("decision") }),
  approvals: () => call("GET", "/approvals"),
  tasks: (id) => call("GET", `/loans/${id}/tasks`),
  task: (taskId) => call("GET", `/tasks/${taskId}`),
  submitTask: (taskId, body) => call("POST", `/tasks/${taskId}/submissions`, { body, idempotency: key("submission") }),
  /* The server-owned receipt route. A task list exposes each receipt_url, so a
   * fresh session discovers receipts from the task alone; the url is resolved
   * against the configured API origin rather than rebuilt here. */
  receipt: (url) => request(apiUrl(url)),
  /* Ends one counterparty's access to one request. Closing role only; the
   * server authorizes it (`task.revoke_access`) and the response reports scope. */
  revokeTaskAccess: (taskId, body) => call("POST", `/tasks/${taskId}/access/revoke`, { body: body ?? {}, idempotency: key("revoke") }),
  eventsUrl: (loanId, cursor) => {
    const query = new URLSearchParams({ wait: "25" });
    if (cursor != null) query.set("cursor", String(cursor));
    return `${BASE}/loans/${encodeURIComponent(loanId)}/events?${query.toString()}`;
  },
  audit: (id) => call("GET", `/loans/${id}/audit`),
  verifyAudit: (id) => call("GET", `/loans/${id}/audit/verify`),
  compareDocuments: (loanId, artifact1, artifact2) =>
    call("GET", `/loans/${encodeURIComponent(loanId)}/documents/compare?artifact1=${encodeURIComponent(artifact1)}&artifact2=${encodeURIComponent(artifact2)}`),
  confirmField: (artifactId, fieldId, body) =>
    call("PATCH", `/artifacts/${encodeURIComponent(artifactId)}/fields/${encodeURIComponent(fieldId)}`, { body }),
  createQuestion: (loanId, body) =>
    call("POST", `/loans/${encodeURIComponent(loanId)}/questions`, { body }),
  updateQuestionStatus: (loanId, questionId, body) =>
    call("PATCH", `/loans/${encodeURIComponent(loanId)}/questions/${encodeURIComponent(questionId)}/status`, { body }),
  createExplanation: (loanId, questionId, body) =>
    call("POST", `/loans/${encodeURIComponent(loanId)}/questions/${encodeURIComponent(questionId)}/explanations`, { body }),
  createDiscrepancy: (loanId, body) =>
    call("POST", `/loans/${encodeURIComponent(loanId)}/discrepancies`, { body }),
  getFinancialOutcome: (loanId) =>
    call("GET", `/loans/${encodeURIComponent(loanId)}/financial-outcome`),
  members: () => call("GET", "/organization/members"),
  inviteMember: (body) => call("POST", "/organization/invitations", { body }),
  patchMember: (principalId, body) => call("PATCH", `/organization/members/${principalId}`, { body }),
  resetMember: (principalId) => call("POST", `/organization/members/${principalId}/reset`, { body: {} }),
  /* Governed assistance: the deterministic closing coordinator (no model). The run token in the
   * create response is never kept by the browser; the cookie session resumes the run. */
  createAgentRun: (body) => call("POST", "/agent-runs", { body, idempotency: key("agent-run") }),
  agentRuns: (loanId) => call("GET", `/agent-runs?loan_id=${encodeURIComponent(loanId)}`),
  agentRun: (runId) => call("GET", `/agent-runs/${encodeURIComponent(runId)}`),
  reviewReport: (runId) => call("GET", `/agent-runs/${encodeURIComponent(runId)}` + "/report"),
  claimReviews: (runId) => call("GET", `/agent-runs/${encodeURIComponent(runId)}/claim-reviews`),
  annotateClaim: (runId, body) => call("POST", `/agent-runs/${encodeURIComponent(runId)}/claim-reviews`, { body }),
  saveReview: (runId, body) => call("POST", `/agent-runs/${encodeURIComponent(runId)}` + "/report", { body }),
  automation: (runId) => call("GET", `/agent-runs/${encodeURIComponent(runId)}/automation`),
  resumeAutomation: (runId, body = {}) => call("POST", `/agent-runs/${encodeURIComponent(runId)}/automation/resume`, { body, idempotency: key("automation") }),
  cancelAgentRun: (runId, reason) => call("POST", `/agent-runs/${encodeURIComponent(runId)}/cancel`, { body: { reason }, idempotency: key("agent-cancel") }),
  transitionAgentRun: (runId, state, reason = "") => call("POST", `/agent-runs/${encodeURIComponent(runId)}/transitions`, { body: { state, reason }, idempotency: key("agent-transition") }),
  queue: ({ readiness = "", mine = false, limit = 8 } = {}) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (readiness) query.set("readiness", readiness);
    if (mine) query.set("mine", "true");
    return call("GET", `/queue?${query.toString()}`);
  },
};

export function key(prefix) {
  const random = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${lastRequestId}-${random}`;
}
