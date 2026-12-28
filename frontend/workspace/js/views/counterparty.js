import { h, mount, pill, section, table, titleCase, when, mono, toast, field, kv } from "../dom.js";
import { Freshness, errorState, loading } from "../states.js";
import { newKey } from "../api.js";
import { PEER_SITES, openPeerSite } from "../peers.js";
import { session } from "../session.js";
import { receiptButton } from "../receipts.js";

export async function render({ api, me, outlet, params, onCleanup, go }) {
  const body = h("div", { class: "stack" });
  const fresh = new Freshness({ maxAgeSec: 60, onRefresh: () => go(location.hash) });
  onCleanup(() => fresh.destroy());
  mount(outlet, h("div", { class: "page" },
    h("div", { class: "page-head" },
      h("div", {}, h("p", { class: "eyebrow" }, "Counterparty portal · simulated organization"), h("h1", {}, params[0] ? "Document request" : "Requests for you"),
        h("p", { class: "lede-sm" }, `You act for ${me.organization_id}. You see only requests assigned to your organization and only the fields they permit. You cannot see or change the lender's loan file.`)),
      fresh.el),
    body));
  if (!me.peer) {
    mount(body, h("div", { class: "state state-denied" }, h("h2", {}, "Counterparty identities only"),
      h("p", {}, "Switch to the simulated title/escrow or insurance identity to use this portal.")));
    return;
  }
  const site = PEER_SITES[me.role];
  if (site && session.data?.mode === "demo" && !params[0]) {
    const status = h("p", { class: "muted", "aria-live": "polite" });
    const open = h("button", { class: "btn", type: "button", onclick: async () => {
      open.disabled = true;
      status.textContent = `Waiting for ${site.name} to ask for this identity's credential…`;
      const ok = await openPeerSite(session.active, session.data?.expires_at);
      status.textContent = ok ? `${site.name} is signed in as ${me.display_name}. Only this identity's credential was sent, to ${site.origin} only.`
        : `${site.name} did not ask for a credential. Check that it is running (tools/serve_peers.py) and allow the popup.`;
      open.disabled = false;
    } }, `Open ${site.name}'s site`);
    outlet.querySelector(".page").insertBefore(section(`${site.name}'s own agent site`,
      h("p", {}, `${site.name} runs its own site and assistant on ${site.origin}. Opening it hands that site this simulated identity's credential and nothing else: no lender credential, no model key, no loan data. The lender's coordinator can then ask ${site.name}'s assistant for evidence, and ${site.name}'s staff confirm each submission on their own site.`),
      h("div", { class: "form-actions" }, open), status), body);
  }
  mount(body, loading("Loading tasks"));
  try {
    if (params[0]) await detail(params[0]); else await inbox();
    fresh.touch();
  } catch (err) { mount(body, errorState(err, () => go(location.hash))); }

  async function inbox() {
    const { items } = await api.assignedTasks();
    mount(body, section("Assigned to your organization", table({ caption: "Assigned tasks", columns: [
      { label: "Request", render: (t) => h("a", { href: `#/counterparty/${t.task_id}`, class: "strong" }, titleCase(t.kind)) },
      { label: "Loan reference", render: (t) => t.loan_ref },
      { label: "State", render: (t) => pill(t.state) },
      { label: "Fields", render: (t) => t.permitted_fields.join(", ") },
      { label: "Expires", render: (t) => when(t.expires_at) },
      { label: "Submissions", num: true, render: (t) => String(t.submissions.length) },
    ], rows: items, empty: "No requests are assigned to your organization. When a lender's closer or coordinator agent asks for evidence, it appears here." })));
  }

  async function detail(taskId) {
    const { items } = await api.assignedTasks();
    const t = items.find((x) => x.task_id === taskId) || await api.task(taskId);
    const kind = await api.taskKind(t.kind);
    const open = t.state === "INVITED" || t.state === "CREATED";
    const inputs = {};
    const form = h("form", { class: "form-grid", onsubmit: submit });
    for (const [name, spec] of Object.entries(kind.fields)) {
      if (!t.permitted_fields.includes(name)) continue;
      let input;
      if (spec.enum) input = h("select", { class: "select", required: spec.required || null }, h("option", { value: "" }, "Choose…"), spec.enum.map((v) => h("option", { value: v }, titleCase(v))));
      else if (name.endsWith("_minor")) input = h("input", { class: "input", inputmode: "decimal", pattern: "^\\d+(\\.\\d{1,2})?$", placeholder: "0.00", required: spec.required || null });
      else if (name.endsWith("_date")) input = h("input", { class: "input", type: "date", required: spec.required || null });
      else input = h("input", { class: "input", maxlength: "200", required: spec.required || null });
      inputs[name] = { input, spec };
      // The API schema describes *_minor fields in cents, while this form accepts USD dollars and multiplies by 100 on submit.
      const hint = name.endsWith("_minor") ? spec.description?.replace(/\bin cents\b/gi, "in dollars") : spec.description;
      form.append(field({ label: `${titleCase(name.replace(/_minor$/, ""))}${name.endsWith("_minor") ? " (USD)" : ""}${spec.required ? " *" : ""}`, id: `f-${name}`, input, hint }));
    }
    const out = h("div", { "aria-live": "polite" });
    const btn = h("button", { class: "btn btn-primary", type: "submit", disabled: !open || null }, "Submit evidence");
    form.append(h("div", { class: "form-actions" }, btn), out);

    mount(body,
      h("nav", { class: "crumbs", "aria-label": "Breadcrumb" }, h("a", { href: "#/counterparty" }, "Requests for you"), " / ", titleCase(t.kind)),
      section(titleCase(t.kind), kv([["Task", mono(t.task_id)], ["State", pill(t.state)], ["Loan reference", t.loan_ref], ["Expires", when(t.expires_at)],
        ["Instructions", t.instructions || "—"], ["Permitted fields", t.permitted_fields.join(", ")]]),
      h("p", { class: "notice notice-info" }, "Your submission is recorded as untrusted counterparty evidence. The lender's deterministic arbiter re-evaluates the loan; you cannot change committed values.")),
      open ? section("Submit evidence", form) : h("p", { class: "notice notice-ok" }, `This request is ${titleCase(t.state).toLowerCase()} and no longer accepts submissions.`),
      t.submissions?.length ? section("Your submissions",
        h("p", { class: "hint" }, "Each submission has a server receipt. It stays readable after this request closes, after you sign out and in another browser, for you and the lender's staff."),
        table({ caption: "Submissions", columns: [
          { label: "Submission", render: (s) => mono(s.submission_id) }, { label: "State", render: (s) => pill(s.state) },
          { label: "Notes", render: (s) => (s.reasons || []).join(", ") || "—" }, { label: "At", render: (s) => when(s.created_at) },
          { label: "Receipt", render: (s) => receiptButton(api, t.task_id, s.submission_id) },
        ], rows: t.submissions })) : null);

    async function submit(e) {
      e.preventDefault();
      const fields = {};
      for (const [name, { input, spec }] of Object.entries(inputs)) {
        const raw = input.value.trim();
        if (!raw) { if (spec.type === "string|null") fields[name] = null; continue; }
        if (name.endsWith("_minor")) {
          const [d, c = ""] = raw.split(".");
          fields[name] = Number(d) * 100 + Number((c + "00").slice(0, 2));
        } else fields[name] = raw;
      }
      btn.disabled = true;
      try {
        const r = await api.submit(t.task_id, fields, newKey("sub"));
        toast(`Submission ${titleCase(r.state).toLowerCase()}.`, r.state === "VALIDATED" ? "ok" : "warn");
        go(`#/counterparty/${t.task_id}`);
      } catch (err) {
        mount(out, h("p", { class: "t-block", role: "alert" }, err.code === "SCOPE_VIOLATION" ? "A field outside this request's scope was rejected." : err.message));
        btn.disabled = false;
      }
    }
  }
}
