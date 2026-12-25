// Mounts the assistant inside the insurer's page. Loaded by index.html.
import { PortalStore } from "./js/store.js";
import { watchAnswers } from "./js/answers.js";
import { guardKeyCookie } from "./js/key-cookie.js";
import { limitPartners } from "./js/partners.js";
import { isProviderUrl, SpecGuard } from "./js/spec-guard.js";

/**
 * Boots the browser runtime in the page's assistant section, with this site's own
 * confirmation dialog for its one irreversible action.
 */
export class AssistantMount {
  static GREETING = "I can list Harborline's binder requests and submit binder evidence from our own policy records. I can also ask Verdict's agent which sample closings wait for us. I never see the lender's loan file.";

  static DIALOGS = {
    submit_binder_evidence: {
      title: "Submit this binder evidence?",
      sentence: "Harborline sends these fields from its policy record to the lender's control plane, under Harborline's own identity.",
      confirm: "Submit binder evidence",
      decline: "Don't submit",
    },
  };

  static async start() {
    const status = document.querySelector("#assistant-status");
    const siteBase = new URL("./", import.meta.url).href;
    try {
      guardKeyCookie();
      const { boot, Engine } = await import("./runtime/index.js");
      SpecGuard.guardFetch(window, location.origin,
        (url) => isProviderUrl(url, AssistantMount.engine?.userRouter?.baseUrl));
      SpecGuard.guardCompile(Engine);
      const booted = await boot("#agent-app", {
        originUrl: siteBase,
        sandboxWorkerUrl: new URL("runtime/sandbox-worker.js", siteBase).href,
      });
      AssistantMount.engine = booted.engine;
      watchAnswers(booted.engine);
      limitPartners(booted.engine, location.origin, document.querySelector("#agent-app"));
      AssistantMount.defaultReview = booted.engine.onActionConfirm;
      booted.engine.onActionConfirm = AssistantMount.review;
      const needsKey = !booted.engine.mockLLM
        && (!booted.engine.byokKey || booted.engine.byokKey === "demo");
      status.textContent = needsKey
        ? "Assistant needs your AI provider key. Add it in AI model settings below."
        : "Assistant connected to this page.";
      if (!needsKey) {
        const first = document.querySelector("#ns-msgs .ns-msg.bot");
        if (first) first.textContent = AssistantMount.GREETING;
      }
      return booted.engine;
    } catch (error) {
      status.textContent = "The assistant could not load. You can still use the page directly.";
      console.error("Assistant startup failed", error);
      return null;
    }
  }

  static async review(items) {
    const pageOrigin = new URL(document.URL).origin;
    if (items.length > 1 && items.some((item) => item.origin === pageOrigin && Object.hasOwn(AssistantMount.DIALOGS, item.action))) {
      throw new Error("Nothing ran. Submitting binder evidence needs its own confirmation, so ask the assistant to do that on its own.");
    }
    const own = items.length === 1 && items[0].origin === pageOrigin;
    if (!(own && Object.hasOwn(AssistantMount.DIALOGS, items[0].action))) {
      return AssistantMount.defaultReview(items);
    }
    const content = await AssistantMount.dialogContent(items[0]);
    if (content.refusal) {
      throw new Error(content.refusal);
    }
    return new Promise(AssistantMount.openDialog.bind(null, content));
  }

  static async dialogContent(item) {
    let details = {};
    try {
      details = (await AssistantMount.reviewDetails(item.action, item.arguments)) || {};
    } catch (error) {
      console.error("Could not add details to the confirmation dialog", error);
    }
    return {
      ...AssistantMount.DIALOGS[item.action],
      details,
      refusal: details.refusal,
      exact: `${item.action} on ${item.origin} (${item.effect})\n${JSON.stringify(item.arguments, null, 2)}`,
    };
  }

  /** The store's own read-only check of the submission; refuses when it would fail. */
  static async reviewDetails(action, args) {
    if (action !== "submit_binder_evidence") return {};
    const ready = await PortalStore.prepare(args.task_id);
    if (!ready.ok) return { refusal: ready.reason };
    return { "Task": ready.task.task_id, "Loan reference": ready.task.loan_ref, "Policy": ready.record.policy_number,
      ...Object.fromEntries(PortalStore.describe(ready.fields)) };
  }

  static openDialog(content, resolve) {
    const dialog = document.createElement("dialog");
    dialog.className = "assistant-review";
    dialog.setAttribute("aria-labelledby", "assistant-review-title");
    const heading = document.createElement("h2");
    heading.id = "assistant-review-title";
    heading.textContent = content.title;
    heading.tabIndex = -1;
    heading.autofocus = true;
    const sentence = document.createElement("p");
    sentence.textContent = content.sentence;
    const list = document.createElement("dl");
    for (const [label, value] of Object.entries(content.details)) {
      const term = document.createElement("dt");
      term.textContent = label;
      const description = document.createElement("dd");
      description.textContent = String(value);
      list.append(term, description);
    }
    const exact = document.createElement("details");
    const exactLabel = document.createElement("summary");
    exactLabel.textContent = "Technical details";
    const exactText = document.createElement("pre");
    exactText.textContent = content.exact;
    exact.append(exactLabel, exactText);
    const confirmButton = document.createElement("button");
    confirmButton.textContent = content.confirm;
    confirmButton.addEventListener("click", dialog.close.bind(dialog, "confirm"));
    const declineButton = document.createElement("button");
    declineButton.className = "assistant-decline";
    declineButton.textContent = content.decline;
    declineButton.addEventListener("click", dialog.close.bind(dialog, "decline"));
    dialog.addEventListener("close", () => { dialog.remove(); resolve(dialog.returnValue === "confirm"); });
    dialog.append(heading, sentence, list, exact, confirmButton, declineButton);
    document.body.append(dialog);
    dialog.showModal();
  }
}

if (typeof window !== "undefined" && document.querySelector("#agent-app")) {
  await AssistantMount.start();
}
