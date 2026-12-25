// Regression tests for the integrated Calibrated Ledger, integer minor-unit money formatting,
// independent approval eligibility, and workspace accessibility/security invariants.
//
// Run: node --test tests/js/workspace_ledger.test.mjs

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { money, signedMoney, who } from "../../frontend/workspace/js/dom.js";
import { fromMinor, percent } from "../../frontend/lib/format.js";
import {
  evaluateDecisionEligibility,
  deriveComplianceSummary,
  buildFeeComparisonRows,
  derivePartyDependencies,
} from "../../frontend/workspace/js/views/ledger-model.js";
import { problemText } from "../../frontend/workspace/js/views/loan.js";

test("percent prints the server's recorded value without client rounding", () => {
  assert.equal(percent("7.1163"), "7.1163%");
  assert.equal(percent("7.1288"), "7.1288%");
  assert.equal(percent("0.0125"), "0.0125%");
  assert.equal(percent(null), "—");
});

const ROOT = new URL("../../", import.meta.url);
const readText = (rel) => readFile(new URL(rel, ROOT), "utf8");

test("money and signedMoney format integer minor units without floating-point drift", () => {
  assert.equal(money(0), "$0.00");
  assert.equal(money(5), "$0.05");
  assert.equal(money(61500), "$615.00");
  assert.equal(money(49500), "$495.00");
  assert.equal(money(12000), "$120.00");
  assert.equal(money(126100), "$1,261.00");
  assert.equal(money(42000000), "$420,000.00");
  assert.equal(money(-46100), "-$461.00");
  assert.equal(money(-1), "-$0.01");
  assert.equal(money(Number.MAX_SAFE_INTEGER), "$90,071,992,547,409.91");
  assert.equal(money(Number.MIN_SAFE_INTEGER), "-$90,071,992,547,409.91");
  assert.equal(fromMinor(Number.MAX_SAFE_INTEGER), "90071992547409.91");
  assert.equal(money(null), "—");
  assert.equal(money(undefined), "—");
  assert.equal(money(Number.NaN), "—");

  assert.equal(signedMoney(0), "$0.00");
  assert.equal(signedMoney(61500), "+$615.00");
  assert.equal(signedMoney(-46100), "−$461.00");
  assert.equal(signedMoney(null), "—");
});

test("evaluateDecisionEligibility enforces segregation of duties, freshness, role, and server authority", () => {
  const proposal = {
    proposal_id: "prop-001",
    status: "PENDING_REVIEW",
    expected_version: 2,
    created_by: "principal:closer-ana@ses-deadbeef",
    can_decide: true,
  };

  // Independent approver on matching version -> allowed
  const ben = { principal_id: "approver-ben@ses-deadbeef", actions: ["proposal.decide"] };
  const ok = evaluateDecisionEligibility(proposal, ben, 2);
  assert.equal(ok.canDecide, true);
  assert.equal(ok.isFresh, true);
  assert.equal(ok.isProposer, false);
  assert.equal(ok.reason, null);

  // Same actor (even if they had proposal.decide) -> blocked by segregation of duties
  const anaAsApprover = { principal_id: "closer-ana@ses-deadbeef", actions: ["proposal.decide"] };
  const selfBlocked = evaluateDecisionEligibility(proposal, anaAsApprover, 2);
  assert.equal(selfBlocked.canDecide, false);
  assert.equal(selfBlocked.isProposer, true);
  assert.match(selfBlocked.reason, /Segregation of duties/i);

  // Stale loan version -> blocked
  const stale = evaluateDecisionEligibility(proposal, ben, 3);
  assert.equal(stale.canDecide, false);
  assert.equal(stale.isFresh, false);
  assert.match(stale.reason, /stale/i);

  // Role without proposal.decide -> blocked
  const closer = { principal_id: "closer-lim@ses-deadbeef", actions: ["proposal.create"] };
  const noRole = evaluateDecisionEligibility(proposal, closer, 2);
  assert.equal(noRole.canDecide, false);
  assert.match(noRole.reason, /cannot decide/i);

  // Server can_decide=false always wins
  const serverDenied = evaluateDecisionEligibility({ ...proposal, can_decide: false }, ben, 2);
  assert.equal(serverDenied.canDecide, false);

  // Agent-created proposal is tagged and approvable by separate human approver
  const agentProp = { ...proposal, created_by: "agent-coord-1@ses-deadbeef" };
  const agentRes = evaluateDecisionEligibility(agentProp, ben, 2);
  assert.equal(agentRes.isAgentCreated, true);
  assert.equal(agentRes.canDecide, true);
  assert.equal(who(agentProp.created_by), "agent-coord-1");
});

test("deriveComplianceSummary preserves missing values as null and separates TRID cure from FC understatement", () => {
  const unEvaluated = deriveComplianceSummary({ version: 1, snapshot: { cure_credit_minor: 0 }, blocking_reasons: [{ code: "DISCLOSURE_HOLD" }] }, null);
  assert.equal(unEvaluated.hasEvaluation, false);
  assert.equal(unEvaluated.tridCureMinor, null);
  assert.equal(unEvaluated.shortfallMinor, null);
  assert.equal(unEvaluated.fcUnderstatementMinor, null);
  assert.equal(unEvaluated.committedCureMinor, 0);
  assert.equal(unEvaluated.blockingCount, 1);

  const evaluated = deriveComplianceSummary(
    { version: 2, snapshot: { cure_credit_minor: 0 }, blocking_reasons: [{ rule_id: "TRID_CURE" }, { rule_id: "FINANCE_CHARGE" }] },
    {
      evaluation_id: "eval-002",
      status: "HELD",
      is_current: true,
      loan_version: 2,
      rule_pack_id: "trid-2026-v1",
      result_hash: "abcdef1234567890",
      amounts: { trid_cure_minor: 61500, trid_cure_shortfall_minor: 61500, finance_charge_understatement_minor: 49500 },
      apr: { original_pct: "7.1163", computed_pct: "7.1288", delta_pp: "0.0125", regular_check: "PASS" },
      findings: [
        { rule_id: "TRID_CURE", status: "FAIL", blocking: true, intermediates: { zero_tolerance_minor: 49500, ten_percent_excess_minor: 12000, shortfall_minor: 61500 } },
        { rule_id: "FINANCE_CHARGE", status: "FAIL", blocking: true },
      ],
    },
  );
  assert.equal(evaluated.hasEvaluation, true);
  assert.equal(evaluated.tridCureMinor, 61500);
  assert.equal(evaluated.zeroToleranceMinor, 49500);
  assert.equal(evaluated.tenPercentExcessMinor, 12000);
  assert.equal(evaluated.shortfallMinor, 61500);
  assert.equal(evaluated.fcUnderstatementMinor, 49500);
  assert.equal(evaluated.fcStatus, "FAIL");
  assert.equal(evaluated.apr.originalPct, "7.1163");
  assert.equal(evaluated.apr.computedPct, "7.1288");
  assert.equal(evaluated.blockingCount, 2);
});

test("buildFeeComparisonRows computes exact integer minor-unit deltas and never coerces missing fees to $0", () => {
  const noCd = buildFeeComparisonRows({ snapshot: { disclosures: { le: { fees: [{ fee_key: "origination_fee", label: "Origination", amount_minor: 100000 }] } } } });
  assert.equal(noCd.hasCd, false);
  assert.equal(noCd.hasLe, true);
  assert.equal(noCd.rows[0].deltaMinor, null);

  const paired = buildFeeComparisonRows({
    snapshot: {
      disclosures: {
        le: {
          fees: [
            { fee_key: "origination_fee", label: "Origination", section: "A", tolerance_category: "ZERO", amount_minor: 100000 },
            { fee_key: "title_settlement_fee", label: "Title Settlement", section: "C", tolerance_category: "TEN_PERCENT", amount_minor: 126100 },
          ],
        },
        cd: {
          fees: [
            { fee_key: "origination_fee", label: "Origination", section: "A", tolerance_category: "ZERO", amount_minor: 149500 },
            { fee_key: "title_settlement_fee", label: "Title Settlement", section: "C", tolerance_category: "TEN_PERCENT", amount_minor: 80000 },
            { fee_key: "undisclosed_courier", label: "Courier", section: "B", tolerance_category: "ZERO", amount_minor: 5000 },
          ],
        },
      },
    },
  });
  assert.equal(paired.hasCd, true);
  assert.equal(paired.rows[0].deltaMinor, 49500);
  assert.equal(paired.rows[1].deltaMinor, -46100);
  assert.equal(paired.rows[2].leMinor, null);
  assert.equal(paired.rows[2].deltaMinor, null);
});

test("derivePartyDependencies reflects server state and locks Funding permanently unavailable", () => {
  const parties = derivePartyDependencies(
    { loan_id: "loan-demo-001", version: 2, readiness: "HELD", latest_evaluation_id: "eval-2", blocking_reasons: [{ rule_id: "TRID_CURE" }] },
    [{ kind: "TITLE_FEE_REVISION", state: "VALIDATED" }],
    [{ status: "PENDING_REVIEW" }],
    [{ run_id: "run-1" }],
    [{ artifact_id: "art-1" }, { artifact_id: "art-2" }],
  );

  const byId = Object.fromEntries(parties.map((p) => [p.id, p]));
  assert.equal(byId.lender.state, "HELD");
  assert.equal(byId.title.state, "VALIDATED");
  assert.equal(byId.hazard.state, "NOT_APPLICABLE");
  assert.equal(byId.hazard.label, "Not requested");
  assert.equal(byId.arbiter.state, "HELD");
  assert.equal(byId.human.state, "PENDING_REVIEW");
  assert.equal(byId.funding.state, "BLOCKED");
  assert.equal(byId.funding.label, "NEVER AVAILABLE");
  assert.equal(byId.funding.href, null);
});

test("workspace ledger and decision modules preserve security, accessibility, and mobile invariants", async () => {
  const [ledgerJs, ledgerCss, decideJs, domJs] = await Promise.all([
    readText("frontend/workspace/js/views/ledger.js"),
    readText("frontend/workspace/css/ledger.css"),
    readText("frontend/workspace/js/views/decide.js"),
    readText("frontend/workspace/js/dom.js"),
  ]);

  // No unsafe HTML injection sinks
  for (const [name, src] of [["ledger.js", ledgerJs], ["decide.js", decideJs], ["dom.js", domJs]]) {
    assert.equal(/\binnerHTML\b/.test(src), false, `${name} must not use innerHTML`);
  }

  // No invalid top-level tabpanel role on ledger page; funding lock preserved
  assert.equal(/role:\s*"tabpanel"/.test(ledgerJs), false, "ledger.js must not put role=tabpanel on top-level page");
  assert.match(ledgerJs, /NEVER AVAILABLE/);
  assert.match(ledgerJs, /release_allowed/);

  // No mobile 640px table min-width overflow regression
  assert.equal(/min-width:\s*640px/.test(ledgerCss), false, "ledger.css must not force 640px table width on mobile");

  // Modal focus restoration in dom.js
  assert.match(domJs, /prevFocus/);
});

test("a blocker states a result only when the check gave that result", () => {
  const fc = (status, amount_minor, extra = {}) => [{ rule_id: "FINANCE_CHARGE", status, amount_minor, ...extra }];
  const say = (findings, amount) => problemText({ rule_id: "FINANCE_CHARGE" }, { finance_charge_understatement_minor: amount }, null, findings);
  assert.match(say(fc("FAIL", 49500, { inputs: { threshold_minor: 10000 } }), 49500), /understated by \$495\.00/);
  const financed = say(fc("FAIL", 4000, { inputs: { threshold_minor: 10000, disclosed_amount_financed_minor: 0 }, intermediates: { amount_financed_minor: 40850000 } }), 4000);
  assert.equal(financed, "The disclosure shows an amount financed of $0.00; the loan's figures give $408,500.00.");
  assert.equal(say(fc("UNKNOWN", null), null), "The finance charge could not be checked: information is missing.");
  assert.match(problemText({ rule_id: "TRID_ZERO" }, {}, null, [{ rule_id: "TRID_ZERO", status: "UNKNOWN" }]), /could not be checked/);
});
