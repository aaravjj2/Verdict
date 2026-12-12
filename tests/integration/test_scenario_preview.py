"""Read-only hypothetical financial scenario analysis (Track B).

Builds on the pure arbiter: deep-copies the committed snapshot, applies changes,
re-runs evaluate() against the same rule pack, and compares current vs proposed.
Nothing is committed.
"""

from __future__ import annotations

import pytest

from tests.conftest import CLOSER


def load_cd(env) -> dict:
    env.upload("loan-demo-001", "scenario_a/closing_disclosure.json", "closing_disclosure")
    env.worker.run_until_idle()  # ingest -> v2 -> auto-evaluation job
    loan = env.loan("loan-demo-001")
    assert loan["version"] == 2 and loan["readiness"] == "HELD"
    return env.evaluate("loan-demo-001")


def test_scenario_preview_is_read_only_and_recalculates(env):
    ev = load_cd(env)
    assert ev["status"] == "HELD"
    assert ev["amounts"]["trid_cure_shortfall_minor"] == 61500
    assert ev["amounts"]["finance_charge_understatement_minor"] == 49500
    assert ev["apr"]["computed_pct"] == "7.1288"
    f = {x["rule_id"]: x for x in ev["findings"]}
    assert f["TRID_CURE"]["status"] == "FAIL"
    assert f["FINANCE_CHARGE"]["status"] == "FAIL"

    # Commit is untouched before the scenario.
    committed = env.loan("loan-demo-001")
    assert committed["snapshot"]["cure_credit_minor"] == 0

    r = env.client.post("/v1/loans/loan-demo-001/scenarios", headers=CLOSER, json={
        "changes": {
            # Full tolerance cure removes the shortfall; TRID_CURE flips to PASS.
            "cure_credit_minor": 61500,
            # Zeroing the origination fee shrinks prepaid finance charges, raising
            # amount financed and lowering the finance charge.
            "origination_fee_minor": 0,
        },
    })
    assert r.status_code == 200, r.text
    scen = r.json()

    assert scen["loan_id"] == "loan-demo-001"
    assert scen["loan_version"] == 2
    assert scen["release_allowed"] is False
    # _apply_change applies fields in a fixed canonical order.
    assert scen["applied_changes"] == ["cd.fees.origination_fee.amount_minor", "cure_credit_minor"]

    # Current values are the committed ones.
    assert scen["current_amounts"]["trid_cure_shortfall_minor"] == 61500
    assert scen["current_amounts"]["finance_charge_understatement_minor"] == 49500
    assert scen["current_apr"]["computed_pct"] == "7.1288"

    # Proposed values are recomputed by the arbiter against the modified snapshot.
    assert scen["proposed_amounts"]["trid_cure_shortfall_minor"] == 0
    assert scen["proposed_amounts"]["finance_charge_understatement_minor"] == 0
    charge = next(row for row in scen["line_items"] if row["label"] == "Computed finance charge")
    assert charge["current"] == 56318128
    assert charge["proposed"] == 55968128
    assert charge["change"] == -350000
    assert scen["status"] == "REVIEW_READY"
    assert scen["proposed_findings"] and not any(f["blocking"] for f in scen["proposed_findings"])
    assert scen["evaluation_id"] == ev["evaluation_id"]
    assert "FINANCE_CHARGE" in scen["affected_findings"]
    # Affected findings reflect the status changes.
    assert "TRID_CURE" in scen["affected_findings"]
    assert "TRID_CURE" not in scen["unchanged_findings"]

    # Committed snapshot is unchanged.
    still = env.loan("loan-demo-001")
    assert still == committed
    assert still["readiness"] == "HELD"
    assert env.evaluate("loan-demo-001")["amounts"]["trid_cure_shortfall_minor"] == 61500


def test_scenario_requires_evaluation_and_rejects_empty(env):
    r = env.client.post("/v1/loans/loan-demo-001/scenarios", headers=CLOSER, json={"changes": {}})
    assert r.status_code == 422 and r.json()["code"] == "SCENARIO_EMPTY"

    r = env.client.post("/v1/loans/loan-demo-001/scenarios", headers=CLOSER, json={})
    assert r.status_code == 422

    # No evaluation yet -> 404.
    env2 = env  # same env; loan-demo-002 has no CD/evaluation
    r = env.client.post("/v1/loans/loan-demo-002/scenarios", headers=CLOSER, json={
        "changes": {"loan_amount_minor": 10000000},
    })
    assert r.status_code == 404 and r.json()["code"] == "SCENARIO_NO_EVALUATION"


def test_scenario_rejects_unknown_change_field(env):
    load_cd(env)
    # Unknown fields are rejected by the request contract before reaching the arbiter.
    r = env.client.post("/v1/loans/loan-demo-001/scenarios", headers=CLOSER, json={
        "changes": {"cure_credit_minor": 100, "not_a_real_field": 5},
    })
    assert r.status_code == 422


@pytest.mark.parametrize("changes", [
    {"note_rate_pct": "NaN"}, {"note_rate_pct": "1.123456789"}, {"loan_amount_minor": 0},
    {"finance_charge_minor": 1.1}, {"cure_credit_minor": -1}, {"origination_fee_minor": True},
])
def test_invalid_scenario_inputs(env, changes):
    assert env.client.post("/v1/loans/loan-demo-001/scenarios", headers=CLOSER, json={"changes": changes}).status_code == 422


def test_correction_scenario(env):
    ev = load_cd(env)
    changes = {"cure_credit_minor": 61500, "disclosed_apr_pct": ev["computed"]["apr_pct"],
               "amount_financed_minor": ev["computed"]["amount_financed_minor"],
               "finance_charge_minor": ev["computed"]["finance_charge_minor"]}
    preview = env.client.post("/v1/loans/loan-demo-001/scenarios", headers=CLOSER, json={"changes": changes}).json()
    assert preview["status"] == "REVIEW_READY"
    assert preview["proposed_apr"]["delta_pp"] == "0.0000"
    assert not any(f["blocking"] for f in preview["proposed_findings"])
