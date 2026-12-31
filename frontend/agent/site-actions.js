// Read-only site actions for the public closing desk.
// agent-manifest.json loads this module through "actions.module". Only the names in
// "actions.agentTools" become model tools, called website_<name>.
//
// Every action is one request against FastAPI's /v1/public surface. The backend catalog
// supplies the descriptions and schemas, so nothing about the capabilities is copied here, and
// the allowlist below rejects anything that is not one of the capabilities listed. All are reads;
// check_closing_bill is a POST only so that a person's figures stay out of addresses and logs.
// There is no write, approval, partner or model call in this module.

/** The public capabilities this site may register. Anything else is ignored. */
export const READ_CAPABILITIES = Object.freeze([
  "get_case_status",
  "list_evidence_findings",
  "list_outstanding_evidence_requirements",
  "explain_tolerance_findings",
  "get_audit_summary",
  "get_review_authorization_status",
]);

/** The one capability that takes a person's own figures instead of a demo case. */
import { money } from "../lib/format.js";
import { findingsOnly, privateBill } from "./private-bill.js";

export const BILL_CHECK = "check_closing_bill";

const ALLOWED = new Set([...READ_CAPABILITIES, BILL_CHECK]);

/** Same-origin API root in a browser; empty in non-browser tests that stub fetch. */
function apiRoot() {
  return typeof location !== "undefined" && /^https?:$/.test(location.protocol || "") ? location.origin : "";
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Whether the text names this day and month, in any usual form: December 18, 18-Dec-26, 12/18, 2026-12-18. */
export function namesDate(text, date) {
  const [, month, day] = String(date).split("-").map(Number);
  if (!month || !day) return false;
  const said = String(text || "").replace(/\$\s*\d[\d,]*(?:\.\d+)?/g, " ");
  const has = (n) => new RegExp(`(?<!\\d)0?${n}(?:st|nd|rd|th)?(?!\\d)`, "i").test(said);
  const digits = new RegExp(`(?<!\\d)(?:0?${month}[/.-]0?${day}|0?${day}[/.-]0?${month})(?!\\d)`);
  return digits.test(said) || (has(day) && new RegExp(`(?<![a-z])${MONTHS[month - 1]}[a-z]*`, "i").test(said));
}

/** The visitor's own messages in this chat. Empty when there is no document (tests stub fetch). */
function visitorSaid() {
  try {
    if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return "";
    return [...document.querySelectorAll("#ns-msgs .ns-msg.user")].map((node) => node.textContent || "").join("\n");
  } catch {
    return "";
  }
}

/** Drop a closing_date the visitor never gave. */
export function withoutGuessedDate(args) {
  if (!args || typeof args !== "object" || !args.closing_date) return args;
  if (namesDate(visitorSaid(), args.closing_date)) return args;
  const { closing_date: _dropped, ...rest } = args;
  return rest;
}

// Either guess can be wrong by the whole fee increase: a company the visitor found has no limit, a listed one has.
const WHO_CHOSE = /\b(?:own|chose|chosen|choose|picked|found|selected|shop|shopped|hired|myself|ourselves|list)\b/i;
let askedAfter = null;

/**
 * Refuse a check in which the model guessed who chose a company, so that it asks.
 * shortcut: any reply after the question is taken as the answer; go per fee if visitors ask about several.
 */
export function askWhoChose(args) {
  const guessed = (Array.isArray(args?.lines) ? args.lines : []).find((line) => line?.kind === "own_choice" || line?.kind === "listed");
  if (!guessed || typeof document === "undefined") return;
  const said = visitorSaid();
  if (WHO_CHOSE.test(said) || (askedAfter !== null && said !== askedAfter)) return;
  askedAfter = said;
  throw new Error("Nothing was checked: the visitor has not said who chose the company. Do not guess or give a result. Ask them now: "
    + `did the company for "${guessed.name || "this fee"}" come from the lender's list, or did you find it yourself?`);
}

/** Add why a fee from the visitor's own company is within the rules: a model once put it down to the 10% group. */
export function withNoLimitReason(result, args) {
  const own = (Array.isArray(args?.lines) ? args.lines : []).filter((line) => line?.kind === "own_choice");
  if (!own.length || !Array.isArray(result?.reasons)) return result;
  const amount = (value) => Number(String(value ?? "").replace(/[$,\s]/g, "") || NaN);
  return { ...result, reasons: [...result.reasons, ...own.map((line) => {
    const rise = Math.round((amount(line.final) - amount(line.estimate)) * 100);
    return `${line.name || "This fee"}${rise > 0 ? ` rose ${money(rise)}. It` : ""} has no limit, because the visitor found this company themselves. It is not in the 10% group.`;
  })] };
}

/** The same result with each amount in cents also written in dollars: a model once turned 12000 into $12.00. */
export function withDollars(value) {
  if (Array.isArray(value)) return value.map(withDollars);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => /_minor$/.test(key) && Number.isSafeInteger(item)
    ? [[key, item], [key.replace(/_minor$/, "_usd"), money(item)]]
    : [[key, withDollars(item)]]));
}

export class SiteActions {
  /**
   * Fetch one public JSON resource from this origin.
   *
   * :param path: An absolute path on this origin, starting with /v1/public/.
   * :param input: When given, the JSON body to POST.
   * :return: The decoded JSON body; throws an Error with .code on a non-2xx response.
   */
  static async request(path, input) {
    const send = input === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) };
    const limit = AbortSignal.timeout(20_000);
    const checkTime = () => {
      if (limit.aborted) throw Object.assign(new Error("The public case read took too long. Try again."), { code: "TIMEOUT" });
    };
    let response;
    try {
      response = await fetch(`${apiRoot()}${path}`, { ...send, cache: "no-store", credentials: "omit", signal: limit });
    } catch (error) {
      checkTime();
      if (error instanceof TypeError) {
        throw Object.assign(new Error("Could not reach the server. Check your connection and try again."), { code: "NETWORK_ERROR" });
      }
      throw error;
    }
    let body = null;
    let badJson = false;
    try {
      body = await response.json();
    } catch {
      checkTime();
      badJson = true;
    }
    if (!response.ok) {
      const error = new Error(body?.message || `The public case read failed (HTTP ${response.status}).`);
      error.code = body?.code || `HTTP_${response.status}`;
      error.status = response.status;
      throw error;
    }
    if (badJson) {
      const error = new Error(`The public case read did not return JSON (HTTP ${response.status}).`);
      error.code = "INVALID_JSON";
      error.status = response.status;
      throw error;
    }
    return body;
  }

  /**
   * Register the catalog's read-only capabilities with the runtime.
   *
   * :param actions: The runtime registry facade with a register(definition) method.
   */
  static async registerActions(actions) {
    const catalog = await SiteActions.request("/v1/public/capabilities");
    for (const cap of catalog.items || []) {
      // Allowlist and effect check: only the six read capabilities can ever be registered.
      if (cap.effect !== "read" || !ALLOWED.has(cap.name)) continue;
      // With a bill handed over privately, the check takes no arguments: the figures arrive as sly_data.
      if (cap.name === BILL_CHECK && privateBill()) {
        actions.register({
          name: cap.name,
          description: "Check the visitor's own closing bill, which this page already holds privately. Takes no "
            + "arguments: do not ask for figures. Returns only which limits were broken, by how much, and what is owed.",
          effect: "read",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          slyData: { reads: ["private_bill"] },
          timeoutMs: 20000,
          execute: async (_args, { slyData }) => {
            if (!slyData?.private_bill) throw new Error("The private bill is no longer held. Check it again on the bill check page.");
            return findingsOnly(await SiteActions.request("/v1/public/bill-check", slyData.private_bill));
          },
        });
        continue;
      }
      actions.register({
        name: cap.name,
        description: `${cap.description} Read only.`.slice(0, 1000),
        effect: "read",
        inputSchema: cap.input_schema,
        timeoutMs: 20000,
        execute: async (args) => {
          if (cap.method !== "POST") {
            return withDollars(await SiteActions.request(`/v1/public/cases/${encodeURIComponent(args.case_ref)}/${encodeURIComponent(cap.name)}`));
          }
          askWhoChose(args);
          return withDollars(withNoLimitReason(await SiteActions.request("/v1/public/bill-check", withoutGuessedDate(args)), args));
        },
      });
    }
  }
}

export const registerActions = SiteActions.registerActions;
