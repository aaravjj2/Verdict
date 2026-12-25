// The binder evidence submission Harborline shares with the lender workspace.
// bridge-actions.js registers it.
//
// It runs in a window on Harborline's origin that the user sees, not in the lender's page.
// The window uses Harborline's own signed-in insurer identity, saved on this origin. It
// shows the policy record and the exact fields, and sends them only when Harborline's
// staff confirm. The calling assistant gets back only the receipt: the submission id, the
// task and its state, never a credential.
import { PortalStore } from "../js/store.js";

export class WriteWindow {
  /** The sites allowed to make this write, as exact origins with the port. Never "*". */
  static CALLERS = [
    "http://127.0.0.1:8010",
  ];

  static SITE_NAME = "Harborline Insurance (simulated)";

  static CONFIRM_LABEL = "Submit binder evidence";

  static definition() {
    return {
      name: "submit_binder_evidence",
      description: "Answer one INSURANCE_BINDER task with Harborline's binder evidence, in one call. Pass the lender's task_id. A window opens on Harborline's site, where Harborline's signed-in staff check the policy record and send it under Harborline's own identity; never ask for credentials or personal details. It returns once they submit or cancel there: the submission id, the task's state and the binder status, or ok false with Harborline's reason.",
      effect: "irreversible",
      availability: "bridge",
      callerOrigins: WriteWindow.CALLERS,
      confirmsInWindow: true,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["task_id"],
        properties: {
          task_id: {
            type: "string",
            minLength: 1,
            maxLength: 80,
            description: "The lender's task id for the binder request.",
          },
        },
      },
      execute: WriteWindow.start,
    };
  }

  /**
   * Check the request with Harborline's rules, then ask in this window.
   *
   * :param args: The validated request.
   * :param context: The bridge's call details, with the calling site's origin.
   * :return: A promise of the result, the refusal, or the cancel.
   */
  static async start(args, context) {
    const ready = await PortalStore.prepare(args.task_id);
    WriteWindow.addStyles();
    document.title = WriteWindow.SITE_NAME;
    if (!ready.ok) {
      document.body.append(WriteWindow.header(), WriteWindow.notice("Nothing was sent", ready.reason));
      return { ok: false, reason: ready.reason };
    }
    const state = { ready, request: args, caller: WriteWindow.hostOf(context?.callerOrigin), done: false };
    return new Promise(WriteWindow.showForm.bind(null, state));
  }

  static showForm(state, resolve) {
    state.resolve = resolve;
    const box = WriteWindow.element("main", "");
    box.append(WriteWindow.intro(state), WriteWindow.summaryCard(state), WriteWindow.form(state, box));
    document.body.append(WriteWindow.header(), box);
    state.form.querySelector("button[type=submit]").focus();
  }

  static addStyles() {
    if (document.querySelector("link[data-site-styles]")) return;
    const sheet = document.createElement("link");
    sheet.rel = "stylesheet";
    sheet.dataset.siteStyles = "";
    sheet.href = new URL("../styles.css", import.meta.url).href;
    document.head.append(sheet);
  }

  static header() {
    const header = document.createElement("header");
    header.className = "top";
    header.append(WriteWindow.element("span", WriteWindow.SITE_NAME, "brand"));
    const session = PortalStore.session();
    header.append(WriteWindow.element("span", session ? `Signed in as ${session.display_name}` : "Not signed in", "who"));
    return header;
  }

  static intro(state) {
    const intro = WriteWindow.element("section", "", "intro panel");
    intro.append(
      WriteWindow.element("h1", `Binder evidence for ${state.ready.task.loan_ref}`),
      WriteWindow.element("p", `The assistant on ${state.caller} asked Harborline to answer task ${state.ready.task.task_id}. Check the record below. When you submit, Harborline sends these fields under its own identity, and the assistant gets only the receipt.`),
    );
    return intro;
  }

  static summaryCard(state) {
    const card = WriteWindow.element("section", "", "panel");
    card.setAttribute("aria-label", "What you are submitting");
    card.append(WriteWindow.element("p", `Policy ${state.ready.record.policy_number} · ${state.ready.record.underwriting_note}`, "muted"));
    const list = document.createElement("dl");
    list.className = "facts";
    for (const [label, value] of PortalStore.describe(state.ready.fields)) {
      list.append(WriteWindow.element("dt", label), WriteWindow.element("dd", String(value)));
    }
    card.append(list, WriteWindow.element("p", `Fields sent: ${Object.keys(state.ready.fields).join(", ")}.`, "muted"));
    return card;
  }

  static form(state, box) {
    const form = WriteWindow.element("form", "", "panel");
    form.noValidate = true;
    state.form = form;
    state.message = WriteWindow.element("p", "", "field-error");
    state.message.setAttribute("role", "alert");
    state.message.hidden = true;
    const confirmButton = WriteWindow.element("button", WriteWindow.CONFIRM_LABEL);
    confirmButton.type = "submit";
    const cancelButton = WriteWindow.element("button", "Cancel", "secondary");
    cancelButton.type = "button";
    const actions = WriteWindow.element("div", "", "actions");
    actions.append(confirmButton, cancelButton);
    form.append(state.message, actions);
    form.addEventListener("submit", WriteWindow.submit.bind(null, state, box));
    cancelButton.addEventListener("click", WriteWindow.cancel.bind(null, state, box));
    return form;
  }

  static async submit(state, box, event) {
    event.preventDefault();
    if (state.done) return;
    const submitButton = state.form.querySelector("button[type=submit]");
    submitButton.disabled = true;
    let done;
    try {
      done = await PortalStore.submit(state.request.task_id);
    } catch {
      done = { ok: false, reason: "Could not reach the lender's control plane." };
    }
    if (!done.ok) {
      state.message.textContent = done.reason;
      state.message.hidden = false;
      submitButton.disabled = false;
      return;
    }
    state.done = true;
    box.replaceChildren(WriteWindow.notice("Submitted", `Receipt ${done.submission_id}: the lender's control plane recorded the evidence as ${done.state}. This window closes now; the chat on ${state.caller} shows the receipt too.`));
    state.resolve(WriteWindow.result(done, state.request.task_id));
  }

  static cancel(state, box) {
    if (state.done) return;
    state.done = true;
    box.replaceChildren(WriteWindow.notice("Cancelled", `Nothing was sent. This window closes now, and the chat on ${state.caller} carries on.`));
    state.resolve({ ok: false, reason: "Harborline's staff cancelled in Harborline's window. Nothing was sent." });
  }

  /** The receipt for the calling assistant: references and status only. */
  static result(done, taskId) {
    return {
      ok: true,
      reference: done.submission_id,
      task_id: taskId,
      state: done.state,
      binder_status: done.fields.binder_status,
      evidence_applied_to_version: done.evidence_applied_to_version ?? null,
      note: "Submitted by Harborline under its own identity after its staff checked it in Harborline's window.",
    };
  }

  static notice(title, text) {
    const panel = WriteWindow.element("section", "", "panel confirmation");
    panel.append(WriteWindow.element("h2", title), WriteWindow.element("p", text));
    return panel;
  }

  static hostOf(origin) {
    try {
      return new URL(origin).host;
    } catch {
      return "another site";
    }
  }

  static element(tag, text, className = "") {
    const element = document.createElement(tag);
    element.textContent = text;
    if (className) element.className = className;
    return element;
  }
}
