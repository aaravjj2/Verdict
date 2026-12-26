/* Shared access logic for both candidate sign-in pages.
 * The passphrase never leaves the request body and is never stored. */
import { api } from "./lib/api.js";
import "./lib/demo-link.js";
import { mountDemoPersonas, showCookieNotice, showDemoRetry, showDemoWaking, retryableDemoFailure } from "./lib/demo-personas.js";

const params = new URLSearchParams(location.search);
const requested = params.get("next") || "app.html";
const next = requested.startsWith("#/") ? "app.html" + requested
  : /^[a-z0-9._-]+\.html(#.*)?$/i.test(requested) ? requested : "app.html";
const notices = document.getElementById("notices");

const SESSION_RETRY_MS = 3000;
const SESSION_MAX_RETRIES = 40; // about two minutes from the first transient failure

// Invitation links and already signed-in browsers never need the synthetic account picker.
if (!params.has("code") && params.get("tab") !== "invite") {
  const destination = (persona) => (params.get("next") ? next
    : /^#\/[A-Za-z0-9/_-]*$/.test(persona.lands_on || "") ? `app.html${persona.lands_on}` : "app.html");
  if (globalThis.navigator?.cookieEnabled === false) {
    showCookieNotice(); // no session check or workspace read can persist without cookies
  } else {
    let retries = 0;
    let timer = null;
    const checkSession = () => {
      if (timer != null) clearTimeout(timer);
      timer = null;
      api.sessionStatus().then(({ signed_in }) => {
        if (signed_in) return location.replace("app.html");
        // Workspace failures retry inside mountDemoPersonas; keep this catch for the session check only.
        void mountDemoPersonas({ destination }).catch(() => {});
        return undefined;
      }).catch((error) => {
        if (!retryableDemoFailure(error)) return;
        if (retries >= SESSION_MAX_RETRIES) {
          showDemoRetry(() => {
            retries = 0;
            checkSession();
          });
          return;
        }
        showDemoWaking();
        retries += 1;
        timer = setTimeout(checkSession, SESSION_RETRY_MS);
      });
    };
    checkSession();
  }
}

const NOTICES = {
  expired: ["notice--warn", "Your session ended", "This session is no longer valid. Sign in again to continue."],
  signedout: ["notice--ok", "Signed out", "Your session has ended and cannot be used again."],
  invite_expired: ["notice--warn", "That invitation has expired", "Invitations last at most 24 hours. Ask your administrator for a replacement."],
  invitation_required: ["notice--warn", "An invitation is needed", "You cannot register here. Open the invitation your organization sent."],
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
    ? "Paste the single-use code you were given by your administrator or the closing team. It signs you in."
    : "Use the organization ID, user ID and passphrase you were given.";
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
  if (!tenant) { setError("tenant", "Enter the organization ID from your invitation."); invalid = true; }
  if (!subject) { setError("subject", "Enter the user ID your administrator gave you."); invalid = true; }
  if (passphrase.length < 15) { setError("passphrase", "A passphrase is at least 15 characters."); invalid = true; }
  if (invalid) {
    form.querySelector('[aria-invalid="true"]')?.focus();
    return;
  }

  const restore = busy(form, "Signing in…");
  try {
    await api.login({ tenant_id: tenant, subject, passphrase });
    location.replace(next);
  } catch (error) {
    restore();
    // The server's own message for a badly formed User ID is its pattern.
    if (error.status === 422 && /\bsubject:/.test(error.message)) {
      setError("subject", "A User ID uses letters, numbers and . _ @ - with no spaces, such as closer-two. It is not your name.");
      box.innerHTML = `<div class="notice notice--danger"><h3>Check the User ID</h3><p>That is not the form of a User ID. Nothing was saved.</p></div>`;
      document.getElementById("subject").focus();
      return;
    }
    if (error.status === 401) {
      box.innerHTML = `<div class="notice notice--danger"><h3>Those details were not accepted</h3>
        <p>The organization ID, user ID or passphrase did not match. The passphrase is case sensitive. Nothing was saved.</p></div>`;
    } else if (error.status === 403) {
      box.innerHTML = `<div class="notice notice--danger"><h3>This browser origin is not allowed</h3><p>${escapeText(error.message)}</p></div>`;
    } else if (error.status === 0) {
      box.innerHTML = `<div class="notice notice--danger"><h3>Local workspace unavailable</h3><p>No response from the API on this origin. Start the local workspace, then retry.</p></div>`;
    } else if (error.status === 429) {
      box.innerHTML = `<div class="notice notice--warn"><h3>Too many attempts</h3><p>Sign-in is paused for a moment. Wait a minute, then retry.</p></div>`;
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
    location.replace(result?.task_id ? `app.html#/task/${encodeURIComponent(result.task_id)}` : next);
  } catch (error) {
    restore();
    if (error.code === "INVITATION_EXPIRED" || error.status === 410) {
      box.innerHTML = `<div class="notice notice--warn"><h3>This invitation expired</h3><p>Ask your administrator for a replacement. Earlier codes are invalidated when one is reissued.</p></div>`;
    } else if (error.status === 401 || error.code === "INVITATION_INVALID"
        || (error.status === 422 && /\binvitation_code:/.test(error.message))) {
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
