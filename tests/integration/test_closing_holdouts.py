"""Five synthetic holdouts for the fixed-rate demo pack. Amounts are cents."""

import base64
import io
import json

import pytest

from tests.conftest import CLOSER, FIX
from tools.make_disclosure_pdf import build


# Independent worksheet: $2,600 recording + title pool permits $260 growth.
# Only origination changes enter the finance charge. Its fixture threshold is >$100.
CASES = [
    # origination change, policy change, settlement change, expected cure, understatement, failed checks
    (0, 34000, -8000, 0, 0, set()),
    (0, 26001, 0, 1, 0, {"TRID_TEN", "TRID_CURE"}),
    (10000, 500, 500, 10000, 10000, {"TRID_ZERO", "TRID_CURE"}),
    (10001, 12700, 18508, 15209, 10001, {"TRID_ZERO", "TRID_TEN", "TRID_CURE", "FINANCE_CHARGE"}),
    (-7500, 44000, -3743, 14257, 0, {"TRID_TEN", "TRID_CURE"}),
]


def closing_pdf(index):
    baseline = json.loads((FIX / "scenario_a/loan.json").read_text(encoding="utf-8"))
    cd = baseline["disclosures"]["le"]
    cd["issued_on"] = "2026-12-08"
    changes = dict(zip(("origination_fee", "title_lenders_policy", "title_settlement_fee"), CASES[index][:3]))
    for fee in cd["fees"]:
        fee["amount_minor"] += changes.get(fee["fee_key"], 0)
    cd["fees"].reverse()
    out = io.BytesIO()
    build({"artifact_kind": "closing_disclosure", "synthetic": True,
           "loan_external_ref": "SYN-A-0001", "closing_disclosure": cd}, out)
    return out.getvalue()


@pytest.mark.parametrize("index", range(len(CASES)), ids=[f"file-{i+1}" for i in range(len(CASES))])
def test_unseen_financial_pair(env, index):
    _, _, _, cure, charge, expected = CASES[index]
    r = env.client.post("/v1/loans/loan-demo-001/artifacts", headers=CLOSER, json={
        "kind": "closing_disclosure", "mime": "application/pdf", "filename": f"file-{index+1}.pdf",
        "content_base64": base64.b64encode(closing_pdf(index)).decode(),
    })
    assert r.status_code == 202
    env.worker.run_until_idle()
    assert env.loan("loan-demo-001")["version"] == 2
    evaluation = env.evaluate("loan-demo-001")
    assert evaluation["amounts"]["trid_cure_shortfall_minor"] == cure
    assert evaluation["amounts"]["finance_charge_understatement_minor"] == charge
    assert {f["rule_id"] for f in evaluation["findings"] if f["status"] == "FAIL"} == expected
    assert evaluation["status"] == ("HELD" if expected else "REVIEW_READY")
    assert evaluation["release_allowed"] is False

