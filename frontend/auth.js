/* Shared access logic for both candidate sign-in pages.
 * The passphrase never leaves the request body and is never stored. */
import { api } from "./lib/api.js";
import "./lib/demo-link.js";
import { mountDemoPersonas } from "./lib/demo-personas.js";

const params = new URLSearchParams(location.search);
const requested = params.get("next") || "app.html";
const next = requested.startsWith("#/") ? "app.html" + requested
  : /^[a-z0-9._-]+\.html(#.*)?$/i.test(requested) ? requested : "app.html";
const notices = document.getElementById("notices");

// A seeded synthetic demonstration offers its people here; an explicit ?next= still wins.
mountDemoPersonas({
  destination: (persona) => (params.get("next") ? next
    : /^#\/[A-Za-z0-9/_-]*$/.test(persona.lands_on || "") ? `app.html${persona.lands_on}` : "app.html"),
});

const NOTICES = {
  expired: ["notice--warn", "Your session ended", "The server ended the session after inactivity. Sign in again to continue."],
  signedout: ["notice--ok", "Signed out", "This session was revoked on the server. Nothing remains in the page."],
  invite_expired: ["notice--warn", "That invitation has expired", "Invitations last at most 24 hours. Ask your administrator for a replacement."],
  invitation_required: ["notice--warn", "An invitation is needed", "Verdict has no self-service registration. Open the invitation your organisation sent."],
};
if (params.get("expired")) {
  const [tone, title, body] = NOTICES.expired;
  notices.innerHTML = `<div class="notice ${tone}"><h3>${title}</h3><p>${body}</p></div>`;
}
if (params.get("signedout")) {
  const [tone, title, body] = NOTICES.signedout;
  notices.innerHTML = `<div class="notice ${tone}"><h3>${title}</h3><p>${body}</p></div>`;
}
if (params.get("invite_expired")) {
  const [tone, title, body] = NOTICES.invite_expired;
  notices.innerHTML = `<div class="notice ${tone}"><h3>${title}</h3><p>${body}</p></div>`;
}

function switchTab(name) {
  const chosen = name === "invite" ? "invite" : "signin";
  document.querySelectorAll('[role="tab"]').forEach((tab) => {
    const selected = tab.dataset.tab === chosen;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
  });
  document.getElementById("pane-signin").hidden = chosen !== "signin";
  document.getElementById("pane-invite").hidden = chosen !== "invite";
  document.getElementById("panel-title").textContent = chosen === "invite" ? "Accept an invitation" : "Sign in";
  document.getElementById("panel-eyebrow").textContent = chosen === "invite" ? "Invitation · single use" : "Workspace access";
  document.getElementById("panel-lede").textContent = chosen === "invite"
    ? "Paste the single-use code your administrator or closing team issued. Accepting it starts a session; a counterparty lands on the one request assigned to that account."
    : "Use the organisation identifier, subject and passphrase issued to you. The browser receives a session cookie; no identity is stored in the page.";
  document.getElementById("tab-invite").setAttribute("aria-selected", String(chosen === "invite"));
  document.getElementById("tab-signin").setAttribute("aria-selected", String(chosen === "signin"));
}

document.querySelectorAll('[role="tab"]').forEach((tab) => {
  tab.addEventListener("click", () => switchTab(tab.dataset.tab));
  tab.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const tabs = [...document.querySelectorAll('[role="tab"]')];
    const index = tabs.indexOf(document.activeElement);
    const target = tabs[(index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length];
    target.focus();
    switchTab(target.dataset.tab);
  });
});
if (params.get("tab") === "invite") switchTab("invite");
if (params.get("code")) {
  document.getElementById("invitation_code").value = params.get("code");
  switchTab("invite");
}
if (params.get("tenant")) document.getElementById("tenant_id").value = params.get("tenant");
if (params.get("subject")) document.getElementById("subject").value = params.get("subject");

const FIELDS = { tenant: "tenant_id", subject: "subject", passphrase: "passphrase", code: "invitation_code", newpass: "new_passphrase" };

function setError(fieldId, message) {
  const wrapper = document.getElementById(`f-${fieldId}`);
  if (wrapper) wrapper.classList.toggle("field--error", Boolean(message));
  const node = document.getElementById(`${fieldId}-error`);
  if (node) node.textContent = message || "";
  const control = document.getElementById(FIELDS[fieldId]);
  if (control) {
    if (message) control.setAttribute("aria-invalid", "true");
    else control.removeAttribute("aria-invalid");
  }
}

function busy(form, label) {
  const button = form.querySelector('button[type="submit"]');
  form.setAttribute("aria-busy", "true");
  button.disabled = true;
  button.textContent = label;
  return () => {
    form.removeAttribute("aria-busy");
    button.disabled = false;
    button.textContent = button.dataset.label || "Sign in";
  };
}

document.getElementById("signin-form").dataset.label = "Sign in";
document.getElementById("signin-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  const tenant = document.getElementById("tenant_id").value.trim();
  const subject = document.getElementById("subject").value.trim();
  const passphrase = document.getElementById("passphrase").value;
  const box = document.getElementById("form-error");
  ["tenant", "subject", "passphrase"].forEach((id) => setError(id, ""));
  box.innerHTML = "";
  let invalid = false;
  if (!tenant) { setError("tenant", "Enter the organisation identifier from your invitation."); invalid = true; }
  if (!subject) { setError("subject", "Enter the subject your administrator assigned."); invalid = true; }
  if (passphrase.length < 15) { setError("passphrase", "A passphrase is at least 15 characters."); invalid = true; }
  if (invalid) {
    form.querySelector('[aria-invalid="true"]')?.focus();
    return;
  }

  const restore = busy(form, "Signing in…");
  try {
    await api.login({ tenant_id: tenant, subject, passphrase });
    location.href = next;
  } catch (error) {
    restore();
    if (error.status === 401) {
      box.innerHTML = `<div class="notice notice--danger"><h3>Those details were not accepted</h3>
        <p>The organisation, subject or passphrase did not match. The passphrase is case sensitive. Nothing was saved.</p></div>`;
    } else if (error.status === 403) {
      box.innerHTML = `<div class="notice notice--danger"><h3>This browser origin is not allowed</h3><p>${escapeText(error.message)}</p></div>`;
    } else if (error.status === 0) {
      box.innerHTML = `<div class="notice notice--danger"><h3>Local workspace unavailable</h3><p>No response from the API on this origin. Start the local workspace, then retry.</p></div>`;
    } else if (error.status === 429) {
      box.innerHTML = `<div class="notice notice--warn"><h3>Too many attempts</h3><p>The server is rate limiting sign-in. Wait a minute, then retry.</p></div>`;
    } else {
      box.innerHTML = `<div class="notice notice--danger"><h3>Sign-in failed</h3><p>${escapeText(error.message)}</p></div>`;
    }
    document.getElementById("passphrase").focus();
  }
});

document.getElementById("invite-form").dataset.label = "Accept and enter workspace";
document.getElementById("invite-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  const code = document.getElementById("invitation_code").value.trim();
  const passphrase = document.getElementById("new_passphrase").value;
  const box = document.getElementById("invite-error");
  setError("code", ""); setError("newpass", "");
  box.innerHTML = "";
  let invalid = false;
  if (!code) { setError("code", "Paste the invitation code you received."); invalid = true; }
  if (passphrase.length < 15) { setError("newpass", "Choose at least 15 characters."); invalid = true; }
  if (invalid) {
    form.querySelector('[aria-invalid="true"]')?.focus();
    return;
  }
  const restore = busy(form, "Accepting…");
  try {
    const result = await api.acceptInvitation({ invitation_code: code, passphrase });
    if (result?.task_id) location.href = `app.html#/task/${encodeURIComponent(result.task_id)}`;
    else location.href = next;
  } catch (error) {
    restore();
    if (error.code === "INVITATION_EXPIRED" || error.status === 410) {
      box.innerHTML = `<div class="notice notice--warn"><h3>This invitation expired</h3><p>Ask your administrator for a replacement. Earlier codes are invalidated when one is reissued.</p></div>`;
    } else if (error.status === 401 || error.code === "INVITATION_INVALID") {
      box.innerHTML = `<div class="notice notice--danger"><h3>That code is not valid</h3><p>Check for a missing character, or ask for a new invitation. A code works once.</p></div>`;
    } else if (error.status === 0) {
      box.innerHTML = `<div class="notice notice--danger"><h3>Local workspace unavailable</h3><p>No response from the API on this origin.</p></div>`;
    } else {
      box.innerHTML = `<div class="notice notice--danger"><h3>Invitation not accepted</h3><p>${escapeText(error.message)}</p></div>`;
    }
  }
});

function escapeText(value) {
  const node = document.createElement("span");
  node.textContent = value ?? "";
  return node.innerHTML;
}
