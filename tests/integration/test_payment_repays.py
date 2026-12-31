"""A closing's monthly payment must repay the loan; any excess over the ten-percent cap is an excess."""

import pytest

from mortgage.arbiter.engine import evaluate
from mortgage.arbiter.rules import reconcile_trid
from tests.conftest import CLOSER, scenario_a_snapshot
from tests.integration.test_prd_backend import SAM, boarded
from tests.integration.test_scenarios import load_cd

TERMS = {"closing_date": "2026-12-31", "principal_minor": 40000000, "note_rate_pct": "7.000", "payment_minor": 266121, "term_months": 360}


def visitor(env):
    identities = env.client.post("/v1/demo/sessions", json={}).json()["identities"]
    return next({"Authorization": "Bearer " + i["token"]} for i in identities if i.get("base_id") == "closer-ana")


def create(env, who, ref, **terms):
    return env.client.post("/v1/loans", headers={**who, "Idempotency-Key": ref}, json={"external_ref": ref, "terms": {**TERMS, **terms}})


@pytest.mark.parametrize("payment", [240000, 300000, 266021 - 1, 266221 + 1])
def test_create_refuses_a_payment_that_does_not_repay(env, payment):
    r = create(env, visitor(env), "SYN-PAY-1", payment_minor=payment)
    assert (r.status_code, r.json().get("code")) == (422, "PAYMENT_DOES_NOT_REPAY"), r.text
    assert "$2,661.21" in r.json()["message"]


@pytest.mark.parametrize("terms", [{"payment_minor": 266022}, {"payment_minor": 266220},
                                   {"payment_minor": 333334, "note_rate_pct": "0.000", "term_months": 120}])
def test_rounded_payments_are_taken(env, terms):
    r = create(env, visitor(env), "SYN-PAY-2", **terms)
    assert r.status_code == 201, r.text


def test_update_refuses_and_keeps_the_stored_terms(env):
    who = visitor(env)
    loan = create(env, who, "SYN-PAY-3").json()
    r = env.client.patch(f"/v1/loans/{loan['loan_id']}", headers={**who, "Idempotency-Key": "u"},
                       json={"expected_version": 1, "terms": {**TERMS, "payment_minor": 240000}})
    assert (r.status_code, r.json()["code"]) == (422, "PAYMENT_DOES_NOT_REPAY"), r.text
    assert env.client.get(f"/v1/loans/{loan['loan_id']}", headers=who).json()["version"] == 1


@pytest.mark.parametrize("change", [{"payment_minor": 240000}, {"payment_minor": 300000},
                                    {"note_rate_pct": None}, {"note_rate_pct": "lots"}])
def test_the_engine_holds_a_payment_it_cannot_reconcile_with_the_rate(pack, change):
    snap = scenario_a_snapshot()
    snap["loan"].update(change)
    out = evaluate(snap, pack, "2026-11-30")["result"]
    found = {f["rule_id"]: f for f in out["findings"]}
    assert (found["APR_REGULAR"]["status"], found["APR_REGULAR"]["blocking"], found["APR_REGULAR"]["rule_version"]) == ("UNKNOWN", True, "1.0.2")
    assert (found["FINANCE_CHARGE"]["status"], found["FINANCE_CHARGE"]["blocking"], found["FINANCE_CHARGE"]["rule_version"]) == ("UNKNOWN", True, "1.0.1")
    assert out["computed"] is None and "PROPOSE_READY_FOR_EXTERNAL_REVIEW" not in out["recommended_actions"]


@pytest.mark.parametrize("actual,excess", [(117, 0), (118, 1), (119, 2)])
def test_any_part_of_a_cent_over_the_cap_is_an_excess(actual, excess):
    def fees(amount):
        return {"fees": [{"fee_key": "f", "label": "f", "amount_minor": amount, "payer": "BORROWER", "provider_choice": "NOT_SHOPPABLE",
                          "tolerance_category": "TEN_PERCENT", "finance_charge": False}]}

    ten = reconcile_trid({"disclosures": {"le": fees(107), "cd": fees(actual)}}, {"ten_percent_tolerance": "0.10"})[1]
    assert (ten.status.value, ten.amount_minor, ten.rule_version) == ("FAIL" if excess else "PASS", excess, "1.0.3")


def test_payment_schedule_covers_a_term_longer_than_thirty_years(env):
    account = boarded(env)
    with env.db.tx() as conn:
        conn.exec_driver_sql("UPDATE servicing_account SET term_months = 480, monthly_pi_minor = 248573")
    r = env.client.get(f"/v1/loans/{account['loan_id']}/payment-schedule?count=480", headers=SAM)
    assert r.status_code == 200 and len(r.json()["rows"]) == 480, r.text


def test_a_previewed_rate_or_amount_carries_its_own_payment(env):
    load_cd(env)
    url = "/v1/loans/loan-demo-001/scenarios"
    for changes in ({"note_rate_pct": "6.500"}, {"loan_amount_minor": 30000000}):
        out = env.client.post(url, headers=CLOSER, json={"changes": changes}).json()
        assert "loan.payment_minor" in out["applied_changes"] and out["proposed_apr"], out
    same = env.client.post(url, headers=CLOSER, json={"changes": {"note_rate_pct": "7.000"}}).json()
    assert "loan.payment_minor" not in same["applied_changes"]
