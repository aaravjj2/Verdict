// The title company's own page: who is signed in, the fee revision tasks assigned to this title company,
// and the evidence it can submit for each. Exports the page object for the assistant.
import { initAskLender } from "./ask-lender.js";
import { initCheckFees } from "./check-fees.js";
import { SITE } from "./config.js";
import { PortalStore } from "./store.js";

function el(tag, text = "", className = "") {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export class App {
  static page = null;

  constructor() {
    this.receipts = [];
    this.who = document.querySelector("#who");
    this.tasks = document.querySelector("#tasks");
    this.detail = document.querySelector("#detail");
    this.receiptList = document.querySelector("#receipts");
  }

  async start() {
    document.querySelector("#brand").textContent = SITE.name;
    document.querySelector("#tagline").textContent = SITE.tagline;
    await PortalStore.acceptHandoff();
    this.paintWho();
    await this.refresh();
  }

  paintWho() {
    const session = PortalStore.session();
    this.who.replaceChildren();
    document.querySelector("#staff").hidden = !session;
    if (!session) {
      this.who.append(el("span", "Staff are signed in from the lender's workspace.", "muted"));
      return;
    }
    const out = el("button", "Sign out", "secondary");
    out.addEventListener("click", () => { PortalStore.signOut(); this.paintWho(); this.refresh(); });
    this.who.append(el("span", `Signed in as ${session.display_name} (${session.organization_id})`), out);
  }

  /** The page's state for the assistant: tasks and their evidence readiness. */
  async getState() {
    if (!PortalStore.session()) return { signed_in: false, tasks: [] };
    const tasks = await PortalStore.assignedTasks();
    return { signed_in: true, title_company: SITE.name, tasks: tasks.map((t) => ({ task_id: t.task_id, loan_ref: t.loan_ref, state: t.state, expires_at: t.expires_at })) };
  }

  async refresh() {
    this.tasks.replaceChildren();
    if (!PortalStore.session()) {
      this.tasks.append(el("p", "Sign in to see assigned fee revision requests.", "muted"));
      return;
    }
    let items = [];
    try {
      items = await PortalStore.assignedTasks();
    } catch (error) {
      this.tasks.append(el("p", error.status ? `Could not load tasks: ${error.code || error.message}` : error.message, "error"));
      return;
    }
    if (!items.length) {
      this.tasks.append(el("p", "No fee revision requests are assigned to this title company.", "muted"));
      return;
    }
    const list = el("ul", "", "task-list");
    for (const task of items) {
      const item = el("li");
      const open = el("button", `${task.loan_ref} · ${task.state}`, "task");
      open.dataset.taskId = task.task_id;
      open.addEventListener("click", () => this.show(task.task_id));
      item.append(open, el("span", ` ${task.task_id} · expires ${new Date(task.expires_at).toLocaleString()}`, "muted"));
      list.append(item);
    }
    this.tasks.append(list);
  }

  async show(taskId) {
    this.detail.replaceChildren(el("p", "Checking the task…", "muted"));
    const ready = await PortalStore.prepare(taskId);
    this.detail.replaceChildren();
    if (!ready.ok) {
      this.detail.append(el("p", ready.reason, "error"));
      return;
    }
    this.detail.append(el("h3", `Fee revision for ${ready.task.loan_ref}`), el("p", `Invoice ${ready.record.invoice_number} · ${ready.record.invoice_note}`, "muted"));
    this.detail.append(App.facts(PortalStore.describe(ready.fields)));
    this.detail.append(el("p", `Fields sent: ${Object.keys(ready.fields).join(", ")}. The lender's control plane validates them as untrusted evidence; nothing in its committed loan changes until its own people review it.`, "muted"));
    const button = el("button", "Submit fee revision");
    button.addEventListener("click", async () => {
      button.disabled = true;
      let result;
      try {
        result = await this.submitEvidence({ task_id: taskId });
      } catch {
        result = { ok: false, reason: "Could not reach the lender's control plane." };
      }
      const note = el("p", result.ok ? `Submitted: ${result.submission_id} (${result.state}).` : result.reason, result.ok ? "ok" : "error");
      if (!result.ok) {
        note.setAttribute("role", "alert");
        button.disabled = false;
      }
      this.detail.append(note);
    });
    this.detail.append(button);
  }

  async submitEvidence({ task_id }) {
    const result = await PortalStore.submit(task_id);
    if (result.ok) {
      this.receipts.unshift({ submission_id: result.submission_id, task_id, state: result.state, at: new Date().toISOString() });
      this.paintReceipts();
      this.refresh();
    }
    return result;
  }

  paintReceipts() {
    this.receiptList.replaceChildren(...this.receipts.map((r) => el("li", `${r.submission_id} · task ${r.task_id} · ${r.state} · ${new Date(r.at).toLocaleTimeString()}`)));
  }

  static facts(rows) {
    const list = el("dl", "", "facts");
    for (const [label, value] of rows) list.append(el("dt", label), el("dd", String(value)));
    return list;
  }
}

App.page = new App();
if (document.querySelector("#tasks")) {
  App.page.start();
  initAskLender();
  initCheckFees();
}
