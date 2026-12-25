import assert from "node:assert/strict";
import test from "node:test";

globalThis.location = new URL("https://verdict.example/app.html");
globalThis.document = { documentElement: { dataset: {} }, querySelector: () => null };
const { runModel, knownModels, normalizeDraft, reportChanges, reviewText, latestClaimReview, claimSupportLabel } = await import("../../frontend/shared/ws/screens/evidence-agent.js");
const { toBase64 } = await import("../../frontend/shared/ws/core.js");

test("normalizeDraft keeps claim-specific receipts and moves unsupported notes to limitations", () => {
  const draft = normalizeDraft({
    assessment: "Synthetic assessment",
    observations: [
      { interpretation: "Cited", field_ids: ["fld-1"] },
      { interpretation: "Unsupported", field_ids: [] },
      { interpretation: "Tool ran", claim_type: "EXECUTION", invocation_ids: ["inv-1"] },
      { interpretation: "Audit read", claim_type: "AUDIT", field_ids: ["fld-2"] },
      { interpretation: "Maybe", claim_type: "HYPOTHESIS" },
      { interpretation: "Mixed", finding_id: "fnd-1", invocation_ids: ["inv-9"] },
      { interpretation: "Promoted", claim_type: "SOURCE", finding_id: "fnd-2" },
    ],
    conflicts: [], missing: [], actions: [],
    limitations: ["Known limitation"],
  });
  assert.deepEqual(draft.observations.map((item) => item.claim_type), ["SOURCE", "EXECUTION", "AUDIT", "HYPOTHESIS", "FINANCIAL"]);
  assert.deepEqual(draft.observations[0].field_ids, ["fld-1"]);
  assert.deepEqual(draft.observations[1].invocation_ids, ["inv-1"]);
  assert.equal(draft.observations[2].field_ids, undefined);
  assert.equal(draft.observations[4].finding_id, "fnd-1");
  assert.equal(draft.observations[4].invocation_ids, undefined);
  assert.ok(draft.limitations.some((item) => item.includes("Unsupported model note: Unsupported")));
  assert.ok(draft.limitations.some((item) => item.includes("Unsupported model note: Promoted")));
  assert.deepEqual(draft.actions, ["Request human review of the deterministic findings."]);
});

test("the model's amounts are compared with what its own run read, and approvals are not its to announce", () => {
  const invocations = [
    { tool: "list_open_findings", status: "SUCCEEDED", result: { amounts: { trid_cure_minor: 61500 }, apr: { computed_pct: "7.1288" } } },
    { tool: "get_evidence_field", status: "SUCCEEDED", result: { fields: [
      { source_region: { json_pointer: "/closing_disclosure/fees/0/amount_minor" }, normalized_value: 350000 }] } },
    { tool: "list_open_findings", status: "REFUSED", result: { amounts: { trid_cure_minor: 99900 } } },
  ];
  const review = (over, reads = invocations) => reviewText({ contradictions: { items: [] }, model_review: {
    assessment: "Held.", observations: [], conflicts: [], missing: [], actions: [], limitations: [], ...over } }, reads);
  assert.deepEqual(review({ assessment: "$615.00 is owed, the origination fee is $3,500.00 and the APR is 7.13%." }),
    { checked: 3, missing: [], authority: false });
  assert.deepEqual(review({ observations: [{ interpretation: "In total $1,110.00 and $999.00." }] }).missing, ["usd:111000", "usd:99900"]);
  assert.equal(review({ assessment: "$1.00" }, null).checked, null);
  for (const text of ["The loan has been approved.", "Release is authorized.", "Release the funds now.", "The file is held. It is clear to close."]) {
    assert.equal(review({ actions: [text] }).authority, true, text);
  }
  for (const text of ["The file is not approved.", "Once the correction is approved, check again.", "Do not release the funds.", "An independent person must decide."]) {
    assert.equal(review({ actions: [text] }).authority, false, text);
  }
});

test("Free-Pi publishes its model identifier without a network call", () => {
  assert.deepEqual(knownModels("https://inference.freepi.ai/v1"), ["deepseek-v4.1-flash"]);
  assert.deepEqual(knownModels("https://inference.freepi.ai/v1/"), ["deepseek-v4.1-flash"]);
  assert.deepEqual(knownModels("https://example.com/v1"), []);
});

test("saved reviews compare in chronological order and require PASS to resolve a finding", () => {
  const prior = { loan_version: 3, financial: { findings: [
    { rule_id: "CLEARED", status: "FAIL" }, { rule_id: "MISSING", status: "FAIL" }, { rule_id: "OPEN", status: "UNKNOWN" },
  ] }, evidence: [{ field_id: "fld-1", review_status: "pending" }, { field_id: "fld-2" }],
  contradictions: { items: [{ conflict_id: "cf-1", classification: "AMBIGUOUS_EXTRACTION" }] } };
  const current = { loan_version: 4, financial: { findings: [
    { rule_id: "CLEARED", status: "PASS" }, { rule_id: "OPEN", status: "FAIL" }, { rule_id: "NEW", status: "UNKNOWN" },
  ] }, evidence: [{ field_id: "fld-1", review_status: "validated" }, { field_id: "fld-3" }],
  contradictions: { items: [{ conflict_id: "cf-1", classification: "CONFIRMED_CONFLICT" }] } };
  const comparison = reportChanges(current, prior);
  assert.equal(comparison.before, prior);
  assert.deepEqual(comparison.resolved, ["CLEARED"]);
  assert.deepEqual(comparison.unverified, ["MISSING"]);
  assert.deepEqual(comparison.persisting, ["OPEN"]);
  assert.deepEqual(comparison.opened, ["NEW"]);
  assert.deepEqual(comparison.changedFields.map((field) => field.field_id), ["fld-1"]);
  assert.deepEqual(comparison.earlierFields.map((field) => field.field_id), ["fld-2"]);
  assert.deepEqual(comparison.laterFields.map((field) => field.field_id), ["fld-3"]);
  assert.equal(comparison.changedConflicts.length, 1);
  assert.equal(comparison.changedConflicts[0][1].classification, "CONFIRMED_CONFLICT");
});

test("document upload encoding preserves every byte across chunks", () => {
  const bytes = Uint8Array.from({ length: 300_000 }, (_, index) => index % 256);
  assert.equal(toBase64(bytes.buffer), Buffer.from(bytes).toString("base64"));
});

test("review reads the required MCP evidence and calls a provider without forwarding its key to Verdict", async () => {
  const setup = { router: "https://provider.example/v1", model: "test-model", key: "synthetic-canary" };
  const run = { loanId: "loan-1", version: 2, runToken: "run-test", controller: new AbortController(),
    stages: [], calls: [], usage: {} };
  const host = { isConnected: true, dataset: { loanId: "loan-1" }, querySelector: () => null };
  const data = { loan: { loan_id: "loan-1", external_ref: "SYN-001" } };
  const responses = {
    get_loan_summary: { version: 2, release_allowed: false },
    list_open_findings: { version: 2 },
    list_evidence: { artifacts: [{ artifact_id: "art-1", state: "APPLIED", field_count: 1 }] },
    get_evidence_field: { fields: [{ field_id: "field-1", display_text_escaped: "Synthetic fee" }] },
    list_loan_tasks: { items: [] },
    verify_audit_receipt: { valid: true },
  };
  const modelDraft = { assessment: "Review SYN-001", observations: [{ interpretation: "Review the fee", field_ids: ["field-1"] }],
    missing: [], conflicts: [], actions: ["Inspect the fee."], limitations: [] };
  const calls = [];
  const originalFetch = globalThis.fetch;
  let providerTurns = 0;
  let providerFailure = null;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url === "/mcp") {
      assert.equal(init.headers.Authorization, "Bearer run-test");
      assert.equal(JSON.stringify(body).includes(setup.key), false);
      calls.push(body.params.name);
      return Response.json({ result: { structuredContent: { status: "SUCCEEDED", result: responses[body.params.name] } } });
    }
    assert.equal(url, setup.router + "/chat/completions");
    assert.equal(init.headers.Authorization, "Bearer " + setup.key);
    assert.equal(init.redirect, "error");
    if (providerTurns === 0) {
      assert.ok(body.messages.some((message) => message.content?.includes("Compact case context")));
      assert.equal(JSON.stringify(body.messages).includes("field-1"), false, "evidence fields are fetched on demand");
    }
    if (typeof providerFailure === "number") return Response.json({ error: { message: setup.key } }, { status: providerFailure });
    if (providerFailure && typeof providerFailure === "object") {
      return Response.json({ error: { message: "the provider said " + setup.key, code: providerFailure.code } }, { status: providerFailure.status });
    }
    if (providerFailure === "malformed") return Response.json({ choices: [{ message: { content: "Incomplete report" } }] });
    const message = ++providerTurns === 1
      ? { reasoning_content: "Check the source before drafting.", tool_calls: [{ id: "call-1", type: "function", function: {
        name: "get_evidence_field", arguments: '{"artifact_id":"art-1"}',
      } }] }
      : { content: JSON.stringify(modelDraft) };
    if (providerTurns === 2) {
      assert.equal(body.messages.find((item) => item.role === "assistant").reasoning_content, "Check the source before drafting.");
      assert.ok(body.messages.some((item) => item.role === "tool" && item.content.includes("field-1")));
    }
    return Response.json({ choices: [{ message }], usage: { total_tokens: 25 } });
  };
  try {
    const mcp = { meta: {}, tools: Object.keys(responses).map((name) => ({ name })) };
    assert.deepEqual(await runModel(setup, run, mcp, data, host), modelDraft);
    assert.deepEqual(calls, [...Object.keys(responses), "get_evidence_field"]);
    assert.equal(run.usage.total_tokens, 50);
    for (const [status, message] of [[401, /rejected authorization/], [404, /find the route or model/],
      [429, /rate limit/], [503, /unavailable/]]) {
      providerFailure = status;
      await assert.rejects(runModel(setup, run, mcp, data, host), (error) =>
        message.test(error.message) && !error.message.includes(setup.key));
    }
    providerFailure = { status: 400, code: "model_not_supported" };
    await assert.rejects(runModel(setup, run, mcp, data, host), (error) =>
      /does not support the selected model/.test(error.message) && /model_not_supported/.test(error.message)
      && !error.message.includes(setup.key));
    providerFailure = { status: 400, code: "invalid_request" };
    await assert.rejects(runModel(setup, run, mcp, data, host), (error) =>
      /rejected the request/.test(error.message) && !error.message.includes(setup.key));
    providerFailure = "malformed";
    await assert.rejects(runModel(setup, run, mcp, data, host), /invalid structured report/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("claim reviews resolve the latest annotation per claim and never imply support by default", () => {
  const listing = { items: [
    { claim_group: "observations", claim_index: 0, classification: "PARTIALLY_SUPPORTED", created_at: "2026-01-01" },
    { claim_group: "observations", claim_index: 1, classification: "UNSUPPORTED", created_at: "2026-01-01" },
    { claim_group: "observations", claim_index: 0, classification: "DIRECTLY_SUPPORTED", created_at: "2026-01-02" },
    { claim_group: "conflicts", claim_index: 0, classification: "CONTRADICTED", created_at: "2026-01-01" },
  ] };
  assert.equal(latestClaimReview(listing, "observations", 0).classification, "DIRECTLY_SUPPORTED");
  assert.equal(latestClaimReview(listing, "observations", 1).classification, "UNSUPPORTED");
  assert.equal(latestClaimReview(listing, "conflicts", 0).classification, "CONTRADICTED");
  assert.equal(latestClaimReview(listing, "conflicts", 1), null);
  assert.equal(latestClaimReview(null, "observations", 0), null);
  assert.equal(claimSupportLabel("UNABLE_TO_VERIFY"), "Unable to verify");
  assert.equal(claimSupportLabel("PARTIALLY_SUPPORTED"), "Partially supported");
  assert.equal(claimSupportLabel("SOMETHING_ELSE"), "Unreviewed");
});
