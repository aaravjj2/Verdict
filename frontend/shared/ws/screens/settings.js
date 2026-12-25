/* People and access. Administrator-only mutations, all through documented
 * endpoints: invite, PATCH role/activation/revoke_sessions, and reset. */
import {
  api, comp, esc, me, role, canManage, actions, titleCase, shortDate, dateTime,
  badge, paint, skeleton, errorNotice, wireRetry, sheet, toast, notice, plural, roleLabel, roleName, busy, showing, showTop,
} from "../core.js";

const ROLES = ["closer", "approver", "auditor", "org_admin"];
const SUBJECT = /^[A-Za-z0-9._@-]{1,100}$/; // the server's rule
const subjectField = () => `<div class="field"><label for="invite-subject">User ID</label>
  <input id="invite-subject" name="subject" placeholder="closer-two" autocomplete="off" maxlength="100" aria-describedby="invite-subject-error">
  <span class="hint" id="invite-subject-error" role="alert"></span></div>`;

/** Say what is wrong beside the field, until the person changes it. */
function badSubject(input) {
  if (SUBJECT.test(input.value.trim())) return false;
  const say = (text) => {
    input.parentElement.querySelector('[role="alert"]').textContent = text;
    input.setAttribute("aria-invalid", String(Boolean(text)));
  };
  say("Use letters, numbers and . _ @ - with no spaces.");
  input.addEventListener("input", () => say(""), { once: true });
  input.focus();
  return true;
}

export async function viewSettings() {
  if (!showing("settings")) return;
  paint(skeleton(4));
  try {
    const [organization, members] = await Promise.all([
      api.organization().catch(() => null),
      canManage() ? api.members().catch((error) => ({ error })) : Promise.resolve(null),
    ]);
    const items = members?.items || [];
    if (!showing("settings")) return;
    paint(comp === "ledger" ? ledger(items, organization, members) : instrument(items, organization, members));
    wire();
  } catch (error) {
    if (!showing("settings")) return;
    paint(`<div class="page">${errorNotice(error, { retry: "Try again" })}</div>`);
    wireRetry(() => viewSettings());
  }
}

const memberId = (member) => member.principal_id || member.id || member.member_id;

const noList = () => `<p class="quiet">${canManage() ? "The list of people could not be read." : "Only an administrator can see the list of people."}</p>`;

const hasJoined = (member) => member.registered !== false || member.active !== false;

/** Only what the server will accept: someone who has not joined has no sessions and cannot be activated, a reset
 * needs an active or invited staff account, and an insurer or title agent is asked again from the case. */
function controls(member, last) {
  const id = esc(memberId(member));
  const joined = hasJoined(member);
  const button = (kind, label, extra = "") => `<button class="linkish" type="button" data-${kind}="${id}" data-name="${esc(member.display_name || "")}"${extra}>${label}</button>`;
  const peer = !ROLES.includes(member.role) ? ` data-peer` : "";
  return [
    last ? `<span class="fine">Only active administrator: invite another before deactivating or changing this account.</span>`
      : !joined ? button("active", "Cancel invitation", ` data-value="false" data-invited${peer}`)
      : button("active", member.active === false ? "Activate" : "Deactivate", ` data-value="${member.active === false}"${peer}`),
    joined && member.active !== false ? button("revoke", "Revoke sessions") : "",
    !peer && (!joined || member.active !== false) ? button("reset", joined ? "Reset / recover" : "New invitation code", joined ? "" : " data-invited") : "",
  ].join("\n      ");
}

function memberRows(items) {
  // The server keeps one active administrator, so the only one is not offered what it would refuse.
  const admins = items.filter((member) => member.role === "org_admin" && member.active !== false);
  const sole = admins.length === 1 ? admins[0] : null;
  return items.map((member) => `<tr>
    <td data-label="Member"><span class="who">${esc(member.display_name || "Unnamed")}</span>
      <span class="fine mono">${esc(member.subject || memberId(member) || "")}</span></td>
    <td data-label="Role">
      ${canManage() && ROLES.includes(member.role) && member !== sole ? `<select data-role="${esc(memberId(member))}" data-name="${esc(member.display_name || "this person")}"${hasJoined(member) ? "" : " data-invited"} aria-label="Role for ${esc(member.display_name || "member")}">
        ${ROLES.map((value) => `<option value="${value}"${member.role === value ? " selected" : ""}>${esc(roleName(value))}</option>`).join("")}
      </select>` : esc(roleName(member.role))}
    </td>
    <td data-label="State">${!hasJoined(member) ? badge("Not joined yet", "mute") : badge(member.active === false ? "Inactive" : "Active", member.active === false ? "bad" : "ok")}</td>
    <td data-label="Actions" class="member-actions">
      ${canManage() ? controls(member, member === sole) : `<span class="fine">Read only</span>`}
    </td></tr>`).join("");
}

function accessBlock() {
  return `<section class="panel access">
    <p class="panel__k">Server-reported access</p>
    <p>This account is a <strong>${esc(roleLabel())}</strong> and the server grants ${esc(plural(actions().length, "action"))}.</p>
    <p class="fine">Role changes and activation are enforced by the API; this page cannot widen its own authority.</p>
    <details class="tech"><summary>Granted actions</summary><pre>${esc(JSON.stringify(actions(), null, 2))}</pre></details>
  </section>`;
}

function instrument(items, organization, members) {
  return `<div class="page people people--i">
    <header class="i-head">
      <div><p class="kicker">${esc(organization?.name || "Organization")} · people &amp; access</p>
        <h1>Who can act, and on what.</h1>
        <p class="lede">Closing specialists prepare; independent approvers decide; auditors read. Administrators manage access and never decide a correction.</p></div>
      ${canManage() ? `<div class="i-head__act"><button class="btn btn--primary" type="button" data-invite>Invite a person</button></div>` : ""}
    </header>
    ${members?.error ? errorNotice(members.error, { retry: "Try again" }) : ""}
    <div class="people-grid">
      <section class="panel people-main">
        <div class="panel__head"><h2>People</h2>${items.length ? `<span>${esc(plural(items.filter((m) => m.active !== false).length, "active account"))}</span>` : ""}</div>
        ${items.length ? `<table class="dt"><thead><tr><th>Member</th><th>Role</th><th>State</th><th>Controls</th></tr></thead>
          <tbody>${memberRows(items)}</tbody></table>
        <p class="fine">Changing a role takes effect on the next server request. Revoking sessions ends existing browser sessions; it does not delete the person. An insurer or title agent keeps the role its evidence request gave it.</p>` : noList()}
      </section>
      <aside class="people-side">
        ${canManage() ? `<section class="panel">
          <p class="panel__k">Account recovery</p>
          <p>Reset issues a new single-use invitation and invalidates an unused earlier one. Use it when a person loses access; the code is shown once.</p>
          <p class="fine">The final active administrator cannot be removed; the server refuses it.</p>
        </section>` : ""}
        ${accessBlock()}
        <section class="panel panel--quiet">
          <p class="panel__k">Organization</p>
          <dl class="corr__figs">
            <div><dt>Name</dt><dd>${esc(organization?.name || "—")}</dd></div>
            <div><dt>Organization ID</dt><dd class="mono">${esc(organization?.tenant_id || organization?.organization_id || "—")}</dd></div>
            <div><dt>Your role</dt><dd>${esc(roleLabel())}</dd></div>
          </dl>
        </section>
      </aside>
    </div>
  </div>`;
}

function ledger(items, organization, members) {
  return `<div class="page people people--l">
    <header class="l-folio"><p>Verdict · staff register</p><p>${esc(organization?.name || "Organization")}</p></header>
    <div class="l-lead l-lead--compact">
      <div class="l-lead__copy"><p class="kicker">Administration</p>
        <h1>The register of people, separate from the record of decisions.</h1>
        <p class="deck">Access is granted here and enforced by the server. A closing specialist prepares a correction;
          an independent approver decides it. No single account holds both authorities for the same file.</p></div>
      <aside class="l-lead__figs"><p><span>Active people</span><strong>${esc(items.filter((m) => m.active !== false).length)}</strong></p>
        <p><span>Approvers</span><strong>${esc(items.filter((m) => m.role === "approver" && m.active !== false).length)}</strong></p>
        <p><span>Closers</span><strong>${esc(items.filter((m) => m.role === "closer" && m.active !== false).length)}</strong></p></aside>
    </div>
    ${members?.error ? errorNotice(members.error, { retry: "Try again" }) : ""}
    <section class="l-sheet">
      <div class="l-col__head"><h2>Staff register</h2><span>${canManage() ? "Editable by this administrator" : "Read only"}</span></div>
      ${items.length ? `<table class="dt dt--l"><thead><tr><th>Member</th><th>Role</th><th>State</th><th>Controls</th></tr></thead>
        <tbody>${memberRows(items)}</tbody></table>` : noList()}
    </section>
    <div class="l-forms">
      <section class="l-sheet">
        <h2>Issue an invitation</h2>
        <p>The code is single-use and expires. Verdict does not send it; deliver it through a trusted channel.</p>
        ${canManage() ? `<form data-invite-form class="people-form">
          ${subjectField()}
          <label class="field"><span>Display name</span><input name="display_name" placeholder="Synthetic Closer" required></label>
          <label class="field"><span>Role</span><select name="role">${ROLES.map((value) => `<option value="${value}">${esc(roleName(value))}</option>`).join("")}</select></label>
          <button class="btn btn--primary" type="submit">Create invitation</button>
        </form>` : `<p class="quiet">Only an administrator can invite.</p>`}
      </section>
      <section class="l-sheet">
        <h2>Recovery and revocation</h2>
        <p>“Reset / recover” issues a new invitation and revokes the old one. “Revoke sessions” ends active browser
          sessions without changing the person's role or passphrase.</p>
        ${accessBlock()}
      </section>
    </div>
  </div>`;
}

/* A change offered for someone shown as not joined is refused by the server if they have joined since. */
async function change(id, body, invited, name, done) {
  try {
    await api.patchMember(id, invited ? { ...body, expect_unregistered: true } : body);
    toast(done, "ok");
  } catch (error) {
    if (error.code !== "ALREADY_JOINED") throw error;
    sayJoined(name);
  }
  await viewSettings();
}

const sayJoined = (name) => toast(`${name || "This person"} has joined since this page was read. Nothing was changed.`, "bad");

function wire() {
  wireRetry(() => viewSettings());
  document.querySelector("[data-invite]")?.addEventListener("click", inviteSheet);
  const form = document.querySelector("[data-invite-form]");
  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = form.querySelector("[type=submit]");
    if (badSubject(form.querySelector('[name="subject"]'))) return;
    await busy(button, async () => {
      try {
        const result = await api.inviteMember({
          subject: form.querySelector('[name="subject"]').value.trim(),
          display_name: form.querySelector('[name="display_name"]').value.trim(),
          role: form.querySelector('[name="role"]').value,
        });
        showCode("Invitation created", result, form.querySelector('[name="display_name"]').value.trim(), form.querySelector('[name="role"]').value, form.querySelector('[name="subject"]').value.trim());
      } catch (error) {
        form.insertAdjacentHTML("beforeend", errorNotice(error));
      }
    });
  });

  document.querySelectorAll("[data-role]").forEach((select) => {
    // The list changes under an arrow key, so nothing is sent until the person confirms.
    select.addEventListener("change", () => {
      const next = select.value;
      select.value = select.dataset.previous;
      sheet({
        title: `Make ${select.dataset.name} ${/^[aeiou]/i.test(roleName(next)) ? "an" : "a"} ${roleName(next).toLowerCase()}?`,
        body: `<p>Their role now is ${esc(roleName(select.dataset.previous))}. ${select.dataset.invited != null
          ? "An invitation code they have not used stops working; give them a new one afterwards."
          : "Their open sessions end, and the new role applies when they sign in again."}</p>`,
        confirm: "Change role",
        onConfirm: () => change(select.dataset.role, { role: next }, select.dataset.invited != null,
          select.dataset.name, "Role updated on the server"),
      });
    });
    select.dataset.previous = select.value;
  });

  document.querySelectorAll("[data-active]").forEach((button) => {
    button.addEventListener("click", () => {
      const active = button.dataset.value === "true";
      const { invited, peer } = button.dataset;
      const verb = active ? "Activate" : invited != null ? "Cancel invitation" : "Deactivate";
      sheet({
        title: invited != null ? `Cancel the invitation for ${button.dataset.name || "this person"}?` : `${verb} ${button.dataset.name || "this person"}?`,
        body: `<p>${active ? "They will be able to sign in and use the permissions of their role."
          : invited != null ? "Their code stops working. They stay in the register."
            : "Their account stays in the register. Their open sessions end now and they cannot sign in."}</p>
          ${peer == null ? "" : `<p>${active ? "A request that was closed stays closed; the closing team can send a new one from the case."
            : "Any request still waiting for them is closed, and the closing team can send a new one from the case."}</p>`}`,
        confirm: verb,
        tone: active ? "primary" : "danger",
        onConfirm: () => change(button.dataset.active, { active }, invited != null, button.dataset.name,
          active ? "Member activated" : invited != null ? "Invitation cancelled" : "Member deactivated"),
      });
    });
  });

  document.querySelectorAll("[data-revoke]").forEach((button) => {
    button.addEventListener("click", () => {
      sheet({
        title: "Revoke this person's sessions?",
        body: `<p>Every browser session for this account ends on the next request. The person keeps their role and passphrase.</p>`,
        confirm: "Revoke sessions",
        tone: "danger",
        onConfirm: async () => {
          await api.patchMember(button.dataset.revoke, { revoke_sessions: true });
          toast("Sessions revoked", "ok");
        },
      });
    });
  });

  document.querySelectorAll("[data-reset]").forEach((button) => {
    button.addEventListener("click", () => {
      sheet({
        title: `Reset access for ${button.dataset.name || "this person"}?`,
        body: `<p>A new single-use invitation is issued and any unused earlier invitation is invalidated. Their current sessions are revoked on acceptance.</p>
          <p class="fine">The invitation code is shown once; Verdict does not deliver it.</p>`,
        confirm: "Issue recovery invitation",
        tone: "primary",
        onConfirm: async ({ close }) => {
          let result;
          try {
            result = await api.resetMember(button.dataset.reset, button.dataset.invited != null);
          } catch (error) {
            if (error.code !== "ALREADY_JOINED") throw error;
            sayJoined(button.dataset.name);
            close(); // before the redraw, which removes the button the dialog would return the focus to
            await viewSettings();
            showTop("h1");
            return false;
          }
          showCode("Recovery invitation issued", result, button.dataset.name || "");
        },
      });
    });
  });
}

function inviteSheet() {
  sheet({
    title: "Invite a person",
    body: `<p>The server issues a single-use code. Deliver it yourself; nothing is emailed by this workspace.</p>
      ${subjectField()}
      <label class="field"><span>Display name</span><input name="display_name" placeholder="Synthetic Closer" autocomplete="off"></label>
      <label class="field"><span>Role</span><select name="role">${ROLES.map((value) => `<option value="${value}">${esc(roleName(value))}</option>`).join("")}</select></label>
      <p class="fine">A person holds one role per organization. The administrator role manages access and cannot decide a correction.</p>`,
    confirm: "Create invitation",
    onConfirm: async ({ dialog }) => {
      const subject = dialog.querySelector('[name="subject"]').value.trim();
      const display_name = dialog.querySelector('[name="display_name"]').value.trim();
      const roleValue = dialog.querySelector('[name="role"]').value;
      if (!subject || !display_name) throw new Error("A user ID and display name are required.");
      if (badSubject(dialog.querySelector('[name="subject"]'))) return false;
      const result = await api.inviteMember({ subject, display_name, role: roleValue });
      showCode("Invitation created", result, display_name, roleValue, subject);
    },
  });
}

function showCode(title, result, name, roleValue = "", subjectValue = "") {
  sheet({
    title: `${title} — record the code now`,
    body: `<p>Give this single-use code to ${esc(name || "the person")} through a trusted channel. It is not delivered by Verdict and will not be shown again.</p>
      <p class="invite-code mono">${esc(result.invitation_code || "—")}</p>
      <dl class="corr__figs">
        <div><dt>User ID</dt><dd class="mono">${esc(result.subject || subjectValue || "—")}</dd></div>
        <div><dt>Role</dt><dd>${esc(roleName(result.role || roleValue))}</dd></div>
        <div><dt>Expires</dt><dd>${esc(result.expires_at ? dateTime(result.expires_at) : "at most 24 hours")}</dd></div>
        <div><dt>Organization ID</dt><dd class="mono">${esc(result.tenant_id || "—")}</dd></div>
      </dl>
      <p class="fine">The person accepts it on the sign-in page, choosing their own passphrase.</p>`,
    confirm: "I have recorded the code",
    cancel: "Close",
    keep: true,
    onConfirm: async () => { await viewSettings(); },
    onCancel: () => viewSettings(),
  });
}
