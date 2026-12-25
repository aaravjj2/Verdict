// Mounts the agent runtime inside the workspace's Agents tab (js/agent/console.js calls
// AssistantMount.start once, then moves the mount between route renders, so a running
// turn survives navigation). The mount markup is assistant-section.html's, built in code.
import { watchAnswers } from "./js/agent/answers.js";
import { binding } from "./js/agent/binding.js";
import { Inference } from "./js/agent/inference.js";
import { SpecGuard } from "./js/agent/spec-guard.js";

/**
 * Boots the browser runtime in the workspace.
 *
 * It points the runtime at this folder, so the manifest, network and actions load from the
 * same place as the page. Before each irreversible action, it shows its own confirmation
 * dialog, written for the closer, with a read-only check against the arbiter's preview.
 */
export class AssistantMount {
  /**
   * The first chat message once a model is configured: what the assistant can do here.
   */
  static GREETING = "I can read this loan's findings, get missing evidence from the title and insurance partner sites, and prepare corrections for a human approver. I cannot approve anything or release funds.";

  /**
   * The confirmation dialog's words for each irreversible action.
   */
  static DIALOGS = {
    create_counterparty_task: {
      title: "Send this evidence request?",
      sentence: "The counterparty gets a scoped, expiring task in its simulated inbox. No message leaves the sandbox.",
      confirm: "Send the request",
      decline: "Don't send",
    },
    create_correction_proposal: {
      title: "Submit this proposal for approval?",
      sentence: "The proposal goes to the Decide inbox for a separate human approver. Committed loan values do not change until they approve.",
      confirm: "Submit for approval",
      decline: "Don't submit",
    },
  };

  /** Read-only access to the control plane as the signed-in human, set by the console. */
  static humanApi = null;

  /** Consent answers for partner sites, newest last, for the execution inspector. */
  static consentLog = [];

  /** Called with each consent answer and dialog decision. */
  static onRecord = null;

  /**
   * Boot the runtime in a mount element and report the result in its status line.
   *
   * :param root: The assistant section, with #assistant-status and #agent-app inside.
   * :param options: router and model overrides from the hosting page, if any.
   * :return: The booted runtime ({engine, trace}), or null when boot failed.
   */
  static async start(root, options = {}) {
    const status = root.querySelector("#assistant-status");
    const siteBase = new URL("./", import.meta.url).href;
    try {
      Inference.install();
      SpecGuard.guardFetch(window, location.origin, (url) => Inference.isRouterRequest(url));
      const { boot, Engine } = await import("./runtime/index.js");
      SpecGuard.guardCompile(Engine);
      const booted = await boot(root.querySelector("#agent-app"), {
        originUrl: siteBase,
        sandboxWorkerUrl: new URL("runtime/sandbox-worker.js", siteBase).href,
        ...options,
      });
      AssistantMount.engine = booted.engine;
      watchAnswers(booted.engine);
      Inference.setRouter(() => booted.engine.userRouter?.baseUrl || booted.engine.top?.llm?.baseUrl || "");
      AssistantMount.defaultReview = booted.engine.onActionConfirm;
      booted.engine.onActionConfirm = AssistantMount.review;
      AssistantMount.defaultConsent = booted.engine.onConsent;
      booted.engine.onConsent = AssistantMount.consent;
      const needsKey = !booted.engine.mockLLM
        && (!booted.engine.byokKey || booted.engine.byokKey === "demo");
      status.textContent = needsKey
        ? "The coordinator needs an AI provider. Add your own key in AI model settings below; it stays in this browser and goes only to that provider."
        : "Coordinator network loaded in this browser.";
      if (!needsKey) {
        AssistantMount.greet(root);
      }
      return booted;
    } catch (error) {
      status.textContent = "The agent network could not load. The workspace still works without it.";
      console.error("Assistant startup failed", error);
      return null;
    }
  }

  static greet(root) {
    const first = root.querySelector("#ns-msgs .ns-msg.bot");
    if (first) {
      first.textContent = AssistantMount.GREETING;
    }
  }

  /**
   * Ask the closer to confirm actions before they run. This page's actions in DIALOGS get
   * this page's dialog; anything else gets the runtime's own dialog.
   *
   * :param items: The actions waiting for confirmation, each with action, origin, effect
   *   and arguments.
   * :return: True when the closer confirms.
   */
  static async review(items) {
    let confirmed = false;
    const pageOrigin = new URL(document.URL).origin;
    if (items.length > 1) {
      for (const item of items) {
        if (item.origin === pageOrigin && Object.hasOwn(AssistantMount.DIALOGS, item.action)) {
          throw new Error(`Nothing ran. "${AssistantMount.DIALOGS[item.action].confirm}" needs its own confirmation, so ask the assistant to do that on its own.`);
        }
      }
    }
    const own = items.length === 1 && items[0].origin === pageOrigin;
    if (own && Object.hasOwn(AssistantMount.DIALOGS, items[0].action)) {
      const content = await AssistantMount.dialogContent(items[0]);
      if (content.refusal) {
        throw new Error(content.refusal);
      }
      confirmed = await new Promise(AssistantMount.openDialog.bind(null, content));
    } else {
      confirmed = await AssistantMount.defaultReview(items);
    }
    AssistantMount.record({ kind: "dialog", action: items.map((i) => i.action).join(", "), decision: confirmed ? "confirmed" : "declined" });
    AssistantMount.keepFocusInChat();
    return confirmed;
  }

  /**
   * Ask, with the runtime's consent card, whether to contact a partner site, and record the
   * answer for the execution inspector.
   *
   * :param info: The partner's label and host and the request.
   * :return: "allow", "always" or "decline".
   */
  static async consent(info) {
    const answer = AssistantMount.defaultConsent(info);
    AssistantMount.focusConsentCard();
    const decision = await answer;
    AssistantMount.record({ kind: "consent", peerLabel: info.peerLabel, peerOrigin: info.peerOrigin,
      requestText: String(info.requestText || "").slice(0, 140), decision: decision || "allow" });
    AssistantMount.keepFocusInChat();
    return decision;
  }

  static record(entry) {
    const item = { ...entry, at: Date.now() };
    AssistantMount.consentLog.push(item);
    AssistantMount.onRecord?.(item);
  }

  static focusConsentCard() {
    const cards = document.querySelectorAll("#ns-msgs .ns-consent");
    const card = cards[cards.length - 1];
    const title = card ? card.querySelector(".ns-consent-title") : null;
    if (!title) {
      return;
    }
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", title.textContent);
    const active = document.activeElement;
    if (active && active !== document.body && !active.closest("#agent-app")) {
      return;
    }
    title.tabIndex = -1;
    title.focus();
  }

  /**
   * Work out what the dialog says for one action: its words from DIALOGS, the readable
   * details and the exact call.
   *
   * :param item: An action waiting for confirmation.
   * :return: The title, sentence, button labels, details, exact call text and refusal.
   */
  static async dialogContent(item) {
    let details = {};
    try {
      details = (await AssistantMount.reviewDetails(item.action, item.arguments)) || {};
    } catch (error) {
      console.error("Could not add details to the confirmation dialog", error);
    }
    return {
      ...AssistantMount.DIALOGS[item.action],
      details: details,
      refusal: details.refusal,
      exact: `${item.action} on ${item.origin} (${item.effect})\n${JSON.stringify(item.arguments, null, 2)}`,
    };
  }

  /**
   * Give the readable details of one irreversible action. The proposal dialog compares
   * the agent's ops with the arbiter's own read-only preview; it does not refuse a
   * prohibited action, so the policy firewall sees it, refuses it and records a receipt.
   *
   * :param action: The action name.
   * :param args: The action's arguments.
   * :return: Details by label, {refusal: reason}, or {} when the action has none.
   */
  static async reviewDetails(action, args) {
    const run = binding.active;
    if (!run || run.cancelled) {
      return { refusal: "No authorized agent run is active, so nothing would run. Authorize a coordinator run in the Agents tab." };
    }
    const loan = `${run.externalRef || run.loanId} (${run.loanId})`;
    if (action === "create_counterparty_task") {
      return {
        "Loan": loan,
        "Evidence": args.kind,
        "Assigned to": args.assignee_principal_id,
        "Finding": args.finding_id || "none",
        "Instructions": args.instructions || "none",
        "Delivery": "Simulated task inbox only",
      };
    }
    if (action === "create_correction_proposal") {
      const details = {
        "Loan": loan,
        "Action": args.action_type,
        "Expected version": `v${args.expected_version}`,
        "Operations": (args.ops || []).map(AssistantMount.describeOp).join("; ") || "none",
      };
      if (args.action_type === "CHANGE_PAYMENT_DESTINATION" || (args.ops || []).some((op) => op.op === "set_payment_destination")) {
        details["Policy"] = "Payment-destination changes are prohibited. The policy firewall refuses this and records a receipt; nothing changes.";
      } else if (args.action_type === "CORRECTION" && AssistantMount.humanApi) {
        try {
          const preview = await AssistantMount.humanApi.get(`/v1/loans/${encodeURIComponent(run.loanId)}/correction-preview`);
          const same = AssistantMount.canonical(preview.suggested_ops) === AssistantMount.canonical(args.ops)
            && preview.expected_version === args.expected_version;
          details["Arbiter preview"] = same ? "Matches the arbiter's suggested operations exactly." : "Differs from the arbiter's suggested operations. The policy firewall decides.";
        } catch (error) {
          details["Arbiter preview"] = `Not available (${error.code || error.message}).`;
        }
      }
      details["After this"] = "A separate approver decides. You cannot approve your own proposal.";
      return details;
    }
    return {};
  }

  /** JSON text with object keys sorted, so equal values compare equal whatever their key order. */
  static canonical(value) {
    if (Array.isArray(value)) {
      return `[${value.map(AssistantMount.canonical).join(",")}]`;
    }
    if (value && typeof value === "object") {
      return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${AssistantMount.canonical(value[key])}`).join(",")}}`;
    }
    return JSON.stringify(value);
  }

  /** Display text for one proposal op. Formatting only; the backend validates the values. */
  static describeOp(op) {
    const money = (minor) => Number.isInteger(minor) ? `$${(minor / 100).toFixed(2)} (${minor} cents)` : String(minor);
    if (op.op === "set_cure_credit") {
      return `cure credit ${money(op.amount_minor)}`;
    }
    if (op.op === "set_disclosed_terms") {
      return `disclosed APR ${op.apr_pct}%, finance charge ${money(op.finance_charge_minor)}, amount financed ${money(op.amount_financed_minor)}`;
    }
    if (op.op === "set_fee_amount") {
      return `${op.fee_key} ${money(op.amount_minor)} from submission ${op.source_submission_id}`;
    }
    return `${op.op}${op.source_field_id ? ` from field ${op.source_field_id}` : ""}`;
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
    dialog.append(heading, sentence);
    const exact = document.createElement("details");
    const exactLabel = document.createElement("summary");
    exactLabel.textContent = "Technical details";
    const exactText = document.createElement("pre");
    exactText.textContent = content.exact;
    exact.append(exactLabel, exactText);
    const entries = Object.entries(content.details);
    if (entries.length) {
      const list = document.createElement("dl");
      for (const [label, value] of entries) {
        const term = document.createElement("dt");
        term.textContent = label;
        const description = document.createElement("dd");
        description.textContent = String(value);
        list.append(term, description);
      }
      dialog.append(list);
    } else {
      exact.open = true;
    }
    const confirmButton = document.createElement("button");
    confirmButton.textContent = content.confirm;
    confirmButton.addEventListener("click", dialog.close.bind(dialog, "confirm"));
    const declineButton = document.createElement("button");
    declineButton.className = "assistant-decline";
    declineButton.textContent = content.decline;
    declineButton.addEventListener("click", dialog.close.bind(dialog, "decline"));
    dialog.addEventListener("close", AssistantMount.finishDialog.bind(null, dialog, resolve));
    dialog.append(exact, confirmButton, declineButton);
    document.body.append(dialog);
    dialog.showModal();
  }

  static finishDialog(dialog, resolve) {
    dialog.remove();
    resolve(dialog.returnValue === "confirm");
  }

  static keepFocusInChat() {
    if (document.activeElement === document.body || document.activeElement === null) {
      document.querySelector("#ns-input")?.focus();
    }
  }
}
