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

async function readWorkspace() {
  const response = await fetch(`${apiOrigin}/v1/demo/workspace`, { headers: { Accept: "application/json" }, credentials: "include", cache: "no-store" });
  if (response.status === 429) return { synthetic: true, status: "full" }; // the hosted visitor limits
  if (response.status >= 500) throw new Error(`HTTP ${response.status}`);
  return response.ok ? response.json() : null;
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
    const error = new Error(payload?.message || "This demonstration refused the sign-in.");
    error.status = response.status;
    throw error;
  }
  sessionChanged();
  return response.json();
}

/** Mounts the persona picker. `destination(persona)` returns the page to open after sign-in. */
export async function mountDemoPersonas({ destination, waiting = false }) {
  const section = document.getElementById("demo-personas");
  if (!section) return;
  const again = (ms) => setTimeout(() => mountDemoPersonas({ destination, waiting: true }), ms);
  let workspace;
  try {
    workspace = await readWorkspace();
  } catch {
    if (waiting) again(3000); // One failed read must not leave the page preparing for ever.
    return; // No demonstration on this origin: the ordinary sign-in stands alone.
  }
  if (!workspace?.synthetic) return;
  section.hidden = false;
  document.body.classList.add("has-demo");
  const status = document.getElementById("demo-status");
  const list = document.getElementById("demo-people");
  document.getElementById("demo-lede").hidden = workspace.status === "full";

  if (workspace.status === "full") {
    list.innerHTML = "";
    status.innerHTML = `<div class="notice"><h3>The demonstration is busy right now</h3>
      <p>Each visitor gets a separate workspace, and no more can open at the moment. This page tries again every 30 seconds.</p>
      <p><a class="text-link" href="agent/">Try the public agent meanwhile</a>. It needs no workspace.</p></div>`;
    again(30000);
    return;
  }

  if (workspace.status !== "ready") {
    list.innerHTML = "";
    status.innerHTML = workspace.status === "failed"
      ? `<div class="notice notice--danger"><h3>The demonstration could not be prepared</h3><p>${esc(workspace.error || "Seeding stopped.")}</p>
          ${workspace.hosted ? "<p>Wait half a minute, then reload the page to start a fresh demonstration.</p>"
            : `<p>Restart it with <span class="mono">tools/serve.py --demo --reset</span>.</p>`}</div>`
      : `<p class="demo__wait"><span class="demo__pulse" aria-hidden="true"></span>Preparing the synthetic cases through the API… This usually takes a few seconds.</p>`;
    if (workspace.status !== "failed") again(1500);
    return;
  }

  status.innerHTML = "";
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
        status.innerHTML = `<div class="notice notice--danger"><h3>${esc(persona.display_name)} could not sign in</h3>
          <p>${esc(error.status === 429 ? "Too many sign-ins at once. Wait a minute, then retry." : error.message || "The server refused the sign-in.")}</p></div>`;
      }
    });
  });
}
