// The actions Keystone shares with other agent sites, through its action bridge.
// The build names this file in bridge/agent-manifest.json. When the lender workspace's
// coordinator calls Keystone's network, the bridge loads this module in a hidden frame
// on Keystone's origin. Only the names in the manifest's "actions.agentTools" reach the
// caller's agents.
import { PortalStore } from "../js/store.js";
import { WriteWindow } from "./write-window.js";

/**
 * Shares one read and one write with the lender workspace.
 *
 * The read runs here, in a hidden frame with no signed-in session: it returns only the
 * public evidence requirements. The write runs in a window on this site, where
 * Keystone's signed-in staff check it (write-window.js).
 */
class BridgeActions {
  /** The sites allowed to call these reads, as exact origins with the port. */
  static CALLERS = [
    "http://127.0.0.1:8010",
  ];

  static registerActions(actions) {
    actions.register(BridgeActions.requirementsAction());
    actions.register(WriteWindow.definition());
  }

  static requirementsAction() {
    return {
      name: "get_fee_revision_requirements",
      description: "Read which fee revision fields Keystone can return for a TITLE_FEE_REVISION task, and what each means. Public metadata; no invoice or loan data. Changes nothing. Call it before submitting.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.CALLERS,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: BridgeActions.requirements,
    };
  }

  static async requirements() {
    const body = await PortalStore.requirements();
    return { title_company: "Keystone Title & Escrow (simulated)", kind: body.kind, fields: body.fields,
      how_to_answer: "To answer a task, call website_submit_fee_revision with its task_id. Keystone's own staff check and send it in Keystone's window." };
  }
}

export const registerActions = BridgeActions.registerActions;
