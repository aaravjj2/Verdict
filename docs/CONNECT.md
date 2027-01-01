# Call Verdict from your own site or agent

Verdict's public checks are read-only. Any website can call them. There is no account and no key.

Address used below: `https://verdict-closing-1096516352309.us-east4.run.app`. Put your own address there if you run Verdict yourself.

Before you call:

* **Ask your visitor first.** Say which site you will contact and what you will send. Send only after they agree.
* The sample people, loans and fees are made up.
* An answer is not legal advice. No lawyer has reviewed the rules.
* The check covers federal fee limits only, for closed-end US consumer loans on real property or a co-op unit. Not reverse mortgages.
* The fees you send are not stored or logged by Verdict. It counts requests per network address to limit them. The server and its host may keep ordinary request logs, which can include the address.
* No uptime or support is promised.

## Way 1: plain HTTP

CORS is open to every origin on `/v1/public/`. Send no cookies and no `Authorization` header. The only request header allowed across origins is `Content-Type`.

See what is offered:

```sh
curl https://verdict-closing-1096516352309.us-east4.run.app/v1/public/capabilities
```

`items` lists each capability with its `method`, `path` and `input_schema`.

Check fees. This is the request body:

```json
{
  "lines": [
    { "name": "Appraisal fee", "kind": "no_shop", "estimate": "500", "final": "650" }
  ]
}
```

From a web page:

```js
const VERDICT = "https://verdict-closing-1096516352309.us-east4.run.app";

async function checkFees(bill) {
  const sent = JSON.stringify(bill);
  if (!window.confirm(`Send this to ${new URL(VERDICT).host}?\n${sent}`)) return null;
  const response = await fetch(`${VERDICT}/v1/public/bill-check`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "omit",
    body: sent,
  });
  const reply = await response.json();
  if (!response.ok) throw new Error(`${response.status} ${reply.code}: ${reply.message}`);
  return reply; // another site's text: show it with textContent, never as HTML
}
```

Or save the body above as `bill.json` and run:

```sh
curl -H "Content-Type: application/json" -d @bill.json https://verdict-closing-1096516352309.us-east4.run.app/v1/public/bill-check
```

The reply has `answer`, `reasons`, `owed_minor` (US cents), `letter` (or null), `sources` and `caveats`. Three more appear only when they apply: `could_be_rounding` (the amount is small enough to be rounding on the Loan Estimate), `refund_deadline_passed`, and `ask_about` (names of prepaid costs with a final amount but an estimate that is blank or $0; a question for the lender, not part of the amount owed).

A whole page that does this is in [examples/check-a-fee.html](examples/check-a-fee.html). Save it and open it.

### Fields

| Field | Meaning |
| --- | --- |
| `lines` | 1 to 60 fees. Required. |
| `lines[].kind` | Required. One of the kinds below. |
| `lines[].name` | The fee's name, up to 80 characters. |
| `lines[].estimate` | Dollars on the Loan Estimate, before credits. |
| `lines[].final` | The borrower's share on the Closing Disclosure. |
| `lines[].lender_paid` | Dollars the lender paid for this fee. |
| `transaction_type` | Leave it out, or send `closed_end`. Other values are refused. |
| `lender_credit_estimate`, `lender_credit_final` | Lender Credits, Section J of each form. |
| `cure_in_credit` | The part of Section J credited for costs above the limit. |
| `already_refunded` | Other refunds already paid. |
| `closing_date` | `YYYY-MM-DD`. Gives a refund deadline. |

Amounts are strings, such as `"1,234.50"`, not numbers. Each is at most 24 characters. Each fee needs at least one of `estimate`, `final` or `lender_paid`. Send every fee in the 10% group, not only the one that rose. Unknown fields are refused.

| `kind` | Use it for |
| --- | --- |
| `lender` | Lender's own charge |
| `affiliate` | Lender's affiliate or your mortgage broker |
| `no_shop` | Required, could not shop |
| `transfer_tax` | Transfer tax |
| `listed` | Could shop, used the lender's list |
| `recording` | Recording fee |
| `own_choice` | A company you chose, not on the list |
| `optional` | Not required by the lender |
| `prepaid` | Prepaid or escrow |
| `property_tax` | Property tax |

### Limits and errors

* Fee checks: 30 a minute for each network address. A server that calls for many visitors has one allowance for all of them.
* Sample case reads (`GET /v1/public/cases/{case_ref}/{capability}`): 120 a minute for each address.
* `422` means the request was refused. `429` means wait: `details.retry_after_seconds` says how long.
* Refused checks (`422`, `429`) have `code` and `message`. Some also have `details` and `correlation_id`. A wrong path or method may only have `detail`.

## Way 2: the open agentic web route

Verdict publishes files that another site's page or browser agent can read:

* [agent-manifest.json](https://verdict-closing-1096516352309.us-east4.run.app/agent/agent-manifest.json): what the site offers
* [action bridge](https://verdict-closing-1096516352309.us-east4.run.app/agent/bridge/action-bridge.html): a page your site loads in a hidden frame to call a read
* [network file](https://verdict-closing-1096516352309.us-east4.run.app/agent/verdict_closing_desk.network.json): Verdict's own agents, for a site that runs them

The bridge shares six sample case reads, `check_closing_bill`, `check_closing_date` (the earliest closing day after a Closing Disclosure arrives, is mailed or is corrected, worked out in the browser) and `explain_closing_rule` (fixed answers on fee limits, a HELOC or reverse mortgage, a cash purchase, a rental or business property, a mobile home without land, a fee charged before the Loan Estimate, the interest rate, an appraisal copy, a complaint, whether it is too late after closing, cancelling after signing and photos or files, also worked out in the browser). It shares no writes.

### Call one read, with no AI model

Your site needs its own copy of the `runtime/` folder from Cognizant's [agentify-website skill](https://github.com/cognizant-ai-labs/agentic-web) (Verdict's copy is [frontend/agent/runtime](../frontend/agent/runtime)). A browser cannot import it from Verdict's address. Save this next to that folder as `ask-verdict.js`:

```js
import { ActionBridgeClient, sameOriginAsset } from "./runtime/action-transport.js";

const VERDICT = "https://verdict-closing-1096516352309.us-east4.run.app/agent/";

export async function checkWithVerdict(bill) {
  // Ask first. Nothing is requested from Verdict until the visitor agrees.
  if (!window.confirm(`Send this to ${new URL(VERDICT).host}?\n${JSON.stringify(bill)}`)) return null;
  const response = await fetch(new URL("agent-manifest.json", VERDICT), { cache: "no-store", credentials: "omit", redirect: "error" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const manifest = await response.json();
  if (manifest.actions?.version !== 1) throw new Error("no shared actions");
  const client = new ActionBridgeClient(sameOriginAsset(VERDICT, manifest.actions.bridge), "Verdict");
  try {
    await client.connect();
    const catalog = await client.request("catalog");
    if (!catalog.some((a) => a.name === "check_closing_bill" && a.effect === "read")) throw new Error("no shared read");
    return await client.request("execute", { name: "check_closing_bill", args: bill, requestId: crypto.randomUUID(), slyData: {} });
  } finally {
    client.dispose();
  }
}
```

Call it from your page with the request body from way 1. The partner sample sites do the same in [lender-bridge.js](../peers/title_escrow/js/lender-bridge.js).

### List Verdict as a partner of your agent

This is for a site already built with the agentify-website skill. In your `agent-manifest.json`, allow Verdict's origin:

```json
{
  "allowed_peers": ["https://verdict-closing-1096516352309.us-east4.run.app"],
  "peer_policy": { "mode": "closed" }
}
```

In your network's `.hocon`, name it and give one of your agents the tool:

```hocon
"link_labels": {
    "https://verdict-closing-1096516352309.us-east4.run.app/agent/verdict_closing_desk": "Verdict (public closing desk)"
}

# in the agent that may ask Verdict:
"tools": ["https://verdict-closing-1096516352309.us-east4.run.app/agent/verdict_closing_desk"]
```

Then rebuild your `.network.json` with the skill's `build_network.mjs`. Do not edit it by hand.

Verdict's agents then run in your visitor's browser, on your visitor's AI provider. The runtime asks the visitor before the contact. Its card also offers "Always allow"; the sample partner sites [remove that choice](../peers/title_escrow/js/partners.js) and you should too. See their [hazard_insurance](../peers/hazard_insurance) and [title_escrow](../peers/title_escrow) files, and [COGNIZANT-PHASE-ONE.md](COGNIZANT-PHASE-ONE.md).

### What your site needs

* If your page has a Content Security Policy, allow Verdict's origin in `connect-src` and `frame-src`.
* The bridge does not answer a page opened from a file or a sandboxed frame (origin `null`). Use way 1 there.
* One `execute` at a time on a bridge connection.
* There is no public MCP server.
