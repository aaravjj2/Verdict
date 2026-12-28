// The actions Keystone shares with other agent sites, through its action bridge.
// The build names this file in bridge/agent-manifest.json. When the lender workspace's
// coordinator calls Keystone's network, the bridge loads this module in a hidden frame
// on Keystone's origin. Only the names in the manifest's "actions.agentTools" reach the
// caller's agents.
import { PortalStore } from "../js/store.js";
import { SAMPLE_CASE_REFS, sampleCaseNote } from "./sample-cases.js";
import { WriteWindow } from "./write-window.js";

/**
 * Shares public reads with any site and one write with the lender workspace.
 *
 * The reads run here, in a hidden frame with no signed-in session: they return only the
 * public evidence requirements and simulated sample-case notes. The write runs in a window
 * on this site, where Keystone's signed-in staff check it (write-window.js).
 */
class BridgeActions {
  static registerActions(actions) {
    actions.register(BridgeActions.requirementsAction());
    actions.register(BridgeActions.sampleCaseAction());
    actions.register(WriteWindow.definition());
  }

  static sampleCaseAction() {
    return {
      name: "get_sample_case_note",
      description: "Read Keystone's simulated invoice note for one of the four made-up sample cases. No real invoice or loan data; changes nothing.",
      effect: "read",
      availability: "bridge",
      callerOrigins: ["*"],
      inputSchema: {
        type: "object",
        properties: { case_ref: { type: "string", enum: [...SAMPLE_CASE_REFS] } },
        required: ["case_ref"],
        additionalProperties: false,
      },
      execute: sampleCaseNote,
    };
  }

  static requirementsAction() {
    return {
      name: "get_fee_revision_requirements",
      description: "Read which fee revision fields Keystone can return for a TITLE_FEE_REVISION task, and what each means. Public metadata; no invoice or loan data. Changes nothing. Call it before submitting.",
      effect: "read",
      availability: "bridge",
      callerOrigins: ["*"],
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
