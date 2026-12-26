/* One-click synthetic roles for the seeded demonstration (`tools/serve.py --demo`) and the hosted showcase.
 *
 * The API publishes GET /v1/demo/workspace only in those two deployments; everywhere else
 * the request answers 404 and this section stays hidden. Choosing a person signs in through the ordinary POST /v1/session/login with that persona's
 * published synthetic passphrase, so the session, cookie and permissions are the real ones. */
import { api, apiOrigin, sessionChanged } from "./api.js";

const ROLE_LABEL = {
  closer: "Closing specialist", approver: "Independent approver", org_admin: "Administrator",
  insurance_peer: "Counterparty · insurer", title_peer: "Counterparty · title", auditor: "Auditor",
};

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const RETRY_MS = 3000;
const MAX_RETRIES = 40; // 40 * 3s = about two minutes from the first transient failure.
const BUSY_RETRY_MS = 30000;
const WAKE_HTML = `<div class="notice"><p>The demonstration is waking up. This can take a few seconds.</p></div>`;
const COOKIE_HTML = `<div class="notice notice--warn"><h3>Cookies are blocked</h3>
  <p>Allow cookies for this site, then reload.</p>
  <p><a class="text-link" href="agent/">Try the public agent meanwhile</a>. It needs no workspace.</p></div>`;
const AGENT_LINK = `<a class="text-link" href="agent/">Try the public agent meanwhile</a>`;
const BUSY_HTML = `<div class="notice"><h3>The demonstration is busy right now</h3>
  <p>Each visitor gets a separate workspace, and no more can open at the moment. This page tries again every 30 seconds.</p>
  <p>${AGENT_LINK}. It needs no workspace.</p></div>`;

let statusMode = "";
let statusTarget = null;
let workspaceTimer = null;
let workspaceRetries = 0;
let workspaceRun = 0;
let activeDestination = null;

/** Network failures (status 0) and HTTP 5xx are the only transient failures retried here. */
export const retryableDemoFailure = (error) => error?.status === 0
  || (typeof error?.status === "number" && error.status >= 500);

function formatWait(seconds) {
  if (seconds < 90) {
    const whole = Math.ceil(seconds);
    return `${whole} ${whole === 1 ? "second" : "seconds"}`;
  }
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

function clientNoticeHtml(seconds) {
  return `<div class="notice notice--warn"><h3>The demonstration is full for now</h3>
    <p>Too many people on this network have opened the demonstration. You can try again in ${esc(formatWait(seconds))}.</p>
    <p>${AGENT_LINK}. It needs no workspace.</p></div>`;
}

function setDemoStatus(html, mode, { force = false } = {}) {
  const section = document.getElementById("demo-personas");
  const status = document.getElementById("demo-status");
  if (!section || !status) return;
  if (statusTarget !== status) {
    statusTarget = status;
    statusMode = "";
  }
  section.hidden = false;
  document.body.classList.remove("has-demo");
  document.body.classList.add("demo-status-only");
  // Waking text is written once on entering the waiting state, not on every retry.
  if (force || statusMode !== mode || !status.innerHTML) status.innerHTML = html;
  statusMode = mode;
}

export function showDemoWaking() {
  setDemoStatus(WAKE_HTML, "waking");
}

export function showCookieNotice() {
  setDemoStatus(COOKIE_HTML, "cookies");
}

export function showDemoRetry(retry) {
  const html = `<div class="notice notice--warn"><h3>The demonstration is not answering yet</h3>
    <p>You can still sign in with your own account.</p>
    <button type="button" class="button button--retry" data-demo-retry>Try again</button></div>`;
  setDemoStatus(html, "error", { force: true });
  const status = document.getElementById("demo-status");
  status?.querySelector?.("[data-demo-retry]")?.addEventListener("click", retry, { once: true });
}

function clearTimer() {
  if (workspaceTimer != null) clearTimeout(workspaceTimer);
  workspaceTimer = null;
}

function schedule(ms, destination, waiting = true) {
  clearTimer();
  workspaceTimer = setTimeout(() => {
    workspaceTimer = null;
    mountDemoPersonas({ destination, waiting });
  }, ms);
}

function hideDemo() {
  clearTimer();
  workspaceRetries = 0;
  const section = document.getElementById("demo-personas");
  const status = document.getElementById("demo-status");
  if (section) section.hidden = true;
  if (status) status.innerHTML = "";
  statusMode = "";
  document.body.classList.remove("has-demo", "demo-status-only");
}

async function readWorkspace() {
  let response;
  try {
    response = await fetch(`${apiOrigin}/v1/demo/workspace`, { headers: { Accept: "application/json" }, credentials: "include", cache: "no-store" });
  } catch (cause) {
    const error = new Error("The demonstration did not answer.");
    error.status = 0;
    error.cause = cause;
    throw error;
  }
  if (response.status === 0) {
    const error = new Error("The demonstration did not answer.");
    error.status = 0;
    throw error;
  }
  if (response.status === 429) {
    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    const details = payload && typeof payload === "object" ? payload.details : null;
    const seconds = details?.retry_after_seconds;
    const validWait = details?.scope === "client" && typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0;
    return validWait
      ? { synthetic: true, status: "client", retryAfterSeconds: seconds }
      : { synthetic: true, status: "full" };
  }
  if (response.status >= 500) {
    const error = new Error(`HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  if (!response.ok) return null;
  return response.json();
}

function caseFor(workspace, persona) {
  return (workspace.cases || []).find((item) => item.persona === persona.key);
}

/* The local demonstration signs in with each persona's published passphrase. The hosted showcase
 * never publishes one: the server mints a session for the person of this browser's own visit. */
export async function enterPersona(workspace, persona) {
  if (!workspace.hosted) {
    return api.login({ tenant_id: workspace.tenant_id, subject: persona.subject, passphrase: persona.passphrase });
  }
  const response = await fetch(`${apiOrigin}/v1/showcase/enter`, {
    method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json", "X-Verdict-Request": "1" },
    body: JSON.stringify({ persona: persona.key }),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const error = new Error(response.status === 404
      ? "Allow cookies for this site, then reload."
      : payload?.message || "This demonstration refused the sign-in.");
    error.status = response.status;
    throw error;
  }
  sessionChanged();
  return response.json();
}

/** Mounts the persona picker. `destination(persona)` returns the page to open after sign-in. */
export async function mountDemoPersonas({ destination, waiting = false } = {}) {
  const section = document.getElementById("demo-personas");
  if (!section) return;
  activeDestination = destination;
  const run = ++workspaceRun;
  if (globalThis.navigator?.cookieEnabled === false) {
    clearTimer();
    workspaceRetries = 0;
    showCookieNotice();
    return;
  }
  if (!waiting) {
    clearTimer();
    workspaceRetries = 0;
  }
  let workspace;
  try {
    workspace = await readWorkspace();
  } catch (error) {
    if (run !== workspaceRun) return;
    if (!retryableDemoFailure(error)) {
      hideDemo();
      return;
    }
    if (workspaceRetries >= MAX_RETRIES) {
      clearTimer();
      showDemoRetry(() => {
        workspaceRetries = 0;
        mountDemoPersonas({ destination: activeDestination });
      });
      return;
    }
    showDemoWaking();
    workspaceRetries += 1;
    schedule(RETRY_MS, destination, true);
    return;
  }
  if (run !== workspaceRun) return;
  if (!workspace?.synthetic) {
    hideDemo();
    return;
  }
  workspaceRetries = 0;
  section.hidden = false;
  const status = document.getElementById("demo-status");
  const list = document.getElementById("demo-people");

  if (workspace.status === "full") {
    list.innerHTML = "";
    setDemoStatus(BUSY_HTML, "full");
    schedule(BUSY_RETRY_MS, destination, true);
    return;
  }
  if (workspace.status === "client") {
    list.innerHTML = "";
    setDemoStatus(clientNoticeHtml(workspace.retryAfterSeconds), `client:${workspace.retryAfterSeconds}`);
    schedule(workspace.retryAfterSeconds * 1000, destination, true);
    return;
  }

  if (workspace.status !== "ready") {
    list.innerHTML = "";
    const failed = workspace.status === "failed";
    const html = failed
      ? `<div class="notice notice--danger"><h3>The demonstration could not be prepared</h3><p>${esc(workspace.error || "Seeding stopped.")}</p>
          ${workspace.hosted ? "<p>Wait half a minute, then reload the page to start a fresh demonstration.</p>"
            : `<p>Restart it with <span class="mono">tools/serve.py --demo --reset</span>.</p>`}</div>`
      : `<p class="demo__wait"><span class="demo__pulse" aria-hidden="true"></span>Preparing the synthetic cases through the API… This usually takes a few seconds.</p>`;
    setDemoStatus(html, failed ? "failed" : "preparing");
    if (!failed) schedule(1500, destination, true);
    return;
  }

  const lede = document.getElementById("demo-lede");
  clearTimer();
  statusMode = "ready";
  document.body.classList.remove("demo-status-only");
  document.body.classList.add("has-demo");
  status.innerHTML = "";
  if (lede) lede.hidden = false;
  document.getElementById("demo-org").textContent = workspace.organization || "";
  list.innerHTML = workspace.personas.map((persona, index) => {
    const stage = caseFor(workspace, persona);
    return `<li>
      <button type="button" class="persona" data-persona="${esc(persona.key)}" aria-describedby="persona-${index}-what">
        <span class="persona__n">${String(index + 1).padStart(2, "0")}</span>
        <span class="persona__who"><b>${esc(persona.display_name)}</b><small>${esc(ROLE_LABEL[persona.role] || persona.role)}</small></span>
        <span class="persona__what" id="persona-${index}-what">${esc(stage ? `${stage.external_ref} · ${stage.title}` : persona.purpose)}</span>
        <span class="persona__go" aria-hidden="true">Enter →</span>
      </button>
    </li>`;
  }).join("");

  list.querySelectorAll("[data-persona]").forEach((button) => {
    button.addEventListener("click", async () => {
      const persona = workspace.personas.find((item) => item.key === button.dataset.persona);
      list.querySelectorAll("button").forEach((other) => { other.disabled = true; });
      button.classList.add("is-busy");
      button.querySelector(".persona__go").textContent = "Signing in…";
      try {
        await enterPersona(workspace, persona);
        location.replace(destination(persona));
      } catch (error) {
        list.querySelectorAll("button").forEach((other) => { other.disabled = false; });
        button.classList.remove("is-busy");
        button.querySelector(".persona__go").textContent = "Enter →";
        statusMode = "persona-error";
        status.innerHTML = error.status === 404
          ? `<div class="notice notice--danger"><h3>${esc(persona.display_name)} could not sign in</h3>
              <p>Allow cookies for this site, then reload. ${AGENT_LINK}.</p></div>`
          : `<div class="notice notice--danger"><h3>${esc(persona.display_name)} could not sign in</h3>
              <p>${esc(error.status === 429 ? "Too many sign-ins at once. Wait a minute, then retry." : error.message || "The server refused the sign-in.")}</p></div>`;
      }
    });
  });
}
