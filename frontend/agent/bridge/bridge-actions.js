// The reads Verdict shares with other agent sites, through its action bridge.
// The bridge loads this module in a hidden frame on this origin when another site's agent, or its page,
// asks. They are the same six reads this site's own agent has, of synthetic cases that /v1/public already
// gives to any site (CORS *), so every site may call them. Nothing here writes, and nothing is private.
import { SiteActions } from "../site-actions.js";

export const EVERY_SITE = Object.freeze(["*"]);

export function registerActions(actions) {
  return SiteActions.registerActions({
    register: (read) => actions.register({ ...read, availability: "bridge", callerOrigins: [...EVERY_SITE] }),
  });
}
