"""Rules that must hold for every input, searched for counterexamples instead of checked on examples.

Each test names the promise. Hypothesis looks for an input that breaks it; that is a search, not a proof.
"""

from __future__ import annotations

import copy
import json
from decimal import Decimal

from hypothesis import assume, example, given, settings, strategies as st

from mortgage.arbiter.apr import AprInputError, present_value, solve_regular_apr
from mortgage.arbiter.engine import evaluate
from mortgage.arbiter.rules import check_hazard_insurance, reconcile_trid
from mortgage.arbiter.types import InputError, normalize_disclosure
from mortgage.canonical import CanonicalizationError, canonical_json
from mortgage.services.artifacts import compare_fields
from mortgage.services.audit import GENESIS, compute_event_hash, verify_envelopes
from mortgage.services.standard_disclosure import _iso_date, _money, _rate
from tests.conftest import ROOT, scenario_a_snapshot

THOROUGH = settings(max_examples=300, deadline=None)
PACK = {**json.loads((ROOT / "fixtures" / "policy" / "demo-fixed-v1.json").read_text()), "body_hash": "test"}
PARAMS = {"ten_percent_tolerance": "0.10"}
CENTS = st.integers(0, 5_000_000)
CATEGORY = st.sampled_from(["ZERO", "TEN_PERCENT", "UNLIMITED"])
PAYER = st.sampled_from(["BORROWER", "SELLER", "LENDER", "OTHER"])
KEYS = ["origination", "appraisal", "title", "survey", "processing"]


@st.composite
def fee_list(draw):
    keys = draw(st.lists(st.sampled_from(KEYS), unique=True))
    return [{"fee_key": k, "amount_minor": draw(CENTS), "tolerance_category": draw(CATEGORY), "payer": draw(PAYER),
             "provider_choice": "NOT_SHOPPABLE", "finance_charge": draw(st.booleans())} for k in keys]


def trid(le, cd, credit=0):
    rows = reconcile_trid({"disclosures": {"le": {"fees": le}, "cd": {"fees": cd}}, "cure_credit_minor": credit}, PARAMS)
    return {r.rule_id: r for r in rows}


def cure(le, cd):
    return trid(le, cd)["TRID_CURE"].intermediates["required_cure_minor"]


# ------------------------------------------------------------------ the credit owed to the borrower


@THOROUGH
@given(fee_list(), fee_list(), st.randoms())
def test_the_order_of_fees_never_changes_the_credit(le, cd, rnd):
    le2, cd2 = rnd.sample(le, len(le)), rnd.sample(cd, len(cd))
    assert cure(le, cd) == cure(le2, cd2)


@THOROUGH
@given(fee_list(), fee_list(), st.data())
def test_a_closing_disclosure_cannot_relabel_its_way_to_a_smaller_credit(le, cd, data):
    known = {f["fee_key"]: f for f in le}
    honest = [{**f, "tolerance_category": known[f["fee_key"]]["tolerance_category"], "payer": known[f["fee_key"]]["payer"]}
              if f["fee_key"] in known else f for f in cd]
    relabelled = [{**f, "tolerance_category": data.draw(CATEGORY), "payer": data.draw(PAYER)} if f["fee_key"] in known else f
                  for f in honest]
    assert cure(le, relabelled) >= cure(le, honest)


@given(st.integers(1, 5_000_000), st.sampled_from(["ZERO", "TEN_PERCENT"]), st.sampled_from(["SELLER", "LENDER", "OTHER"]))
def test_a_cost_moved_onto_the_borrower_is_always_an_increase(amount, category, was_paid_by):
    fee = {"fee_key": "title", "amount_minor": amount, "tolerance_category": category, "provider_choice": "NOT_SHOPPABLE",
           "finance_charge": False}
    assert cure([{**fee, "payer": was_paid_by}], [{**fee, "payer": "BORROWER"}]) == amount


@THOROUGH
@given(fee_list(), fee_list(), CENTS)
def test_credit_plus_shortfall_always_covers_what_is_owed(le, cd, credit):
    r = trid(le, cd, credit)
    owed = r["TRID_ZERO"].amount_minor + r["TRID_TEN"].amount_minor
    assert r["TRID_CURE"].amount_minor == max(owed - credit, 0)
    assert r["TRID_CURE"].blocking == (credit < owed)
    for rule in ("TRID_ZERO", "TRID_TEN"):  # a covered increase is still reported, it just no longer blocks
        assert r[rule].blocking == (r[rule].amount_minor > 0 and credit < owed)


@THOROUGH
@given(fee_list(), fee_list(), st.sampled_from(KEYS), CENTS)
def test_an_estimate_for_a_service_not_charged_never_makes_room(le, cd, key, amount):
    assume(key not in {f["fee_key"] for f in [*le, *cd]})
    extra = {"fee_key": key, "amount_minor": amount, "tolerance_category": "TEN_PERCENT", "payer": "BORROWER",
             "provider_choice": "SHOPPED_FROM_LIST", "finance_charge": False}
    assert cure([*le, extra], cd) == cure(le, cd)


# ------------------------------------------------------------------ the whole evaluation

JSON = st.recursive(st.none() | st.booleans() | st.integers(-10**40, 10**40) | st.text(max_size=6)
                    | st.sampled_from(["1e30", "1e-30", "NaN", "7.1", "BOUND", "ZERO", "BORROWER", "MONTHLY", "2026-11-30", "\ud800"]),
                    lambda c: st.lists(c, max_size=3) | st.dictionaries(st.text(max_size=5), c, max_size=3), max_leaves=6)
DATES = st.dates().map(str) | st.sampled_from(["2026-02-30", "2026-13-01", "2026-11-30T00:00:00Z", "2026-1-5", "20261130", "2026-12-01", "2026-11-01"])
PLACES = [("loan",), ("loan", "principal_minor"), ("loan", "payment_minor"), ("loan", "term_months"), ("loan", "closing_date"),
          ("disclosures",), ("disclosures", "le"), ("disclosures", "cd"), ("disclosures", "le", "fees"), ("disclosures", "cd", "fees"),
          ("disclosures", "cd", "disclosed"), ("disclosures", "cd", "disclosed", "apr_pct"),
          ("disclosures", "cd", "disclosed", "finance_charge_minor"), ("disclosures", "cd", "fees", 0),
          ("disclosures", "cd", "fees", 0, "amount_minor"), ("disclosures", "cd", "fees", 0, "tolerance_category"),
          ("disclosures", "cd", "fees", 0, "payer"), ("cure_credit_minor",), ("insurance_requirement",), ("evidence",),
          ("evidence", "insurance"), ("evidence", "insurance", "fields"), ("evidence", "insurance", "fields", "binder_status"),
          ("evidence", "insurance", "fields", "effective_date"), ("evidence", "insurance", "fields", "coverage_amount_minor"),
          ("dti_inputs",)]


@settings(max_examples=150, deadline=None)
@given(place=st.sampled_from(PLACES), value=JSON)
@example(place=("disclosures", "cd", "disclosed", "apr_pct"), value="1e30")
def test_a_damaged_case_is_held_and_never_an_error(place, value):
    snap = copy.deepcopy(scenario_a_snapshot())
    node = snap
    for step in place[:-1]:
        node = node[step]
    node[place[-1]] = value
    before = copy.deepcopy(snap)
    out = evaluate(snap, PACK, "2026-11-30")
    result = out["result"]
    assert snap == before, "the rules must not change the case they read"
    assert result["release_allowed"] is False
    assert (result["status"] == "REVIEW_READY") == (result["held_reason"] is None and not any(f["blocking"] for f in result["findings"]))
    assert all(f["blocking"] for f in result["findings"] if f["status"] == "UNKNOWN")
    assert evaluate(before, PACK, "2026-11-30") == out


@given(value=JSON | DATES)
@example(value="0")
@example(value=20300101)
def test_only_a_real_start_date_on_or_before_closing_clears_insurance(value):
    snap = scenario_a_snapshot()
    snap["evidence"]["insurance"]["fields"]["effective_date"] = value
    closing = snap["loan"]["closing_date"]
    cleared = check_hazard_insurance(snap).status.value == "PASS"
    assert cleared == (isinstance(value, str) and _iso_date(value) == value and value <= closing)


@given(value=JSON | DATES)
def test_insurance_never_clears_without_a_closing_date_to_compare(value):
    snap = scenario_a_snapshot()
    snap["loan"]["closing_date"] = value
    assume(not (isinstance(value, str) and _iso_date(value) == value))
    assert check_hazard_insurance(snap).blocking


# ------------------------------------------------------------------ the yearly rate


@settings(max_examples=60, deadline=None)
@given(financed=st.integers(100_000, 200_000_000), term=st.integers(12, 480), share=st.integers(1, 3000))
def test_the_solved_rate_gives_back_the_amount_financed(financed, term, share):
    payment = -(-financed * (10_000 + share) // (10_000 * term))
    try:
        r = solve_regular_apr(financed, payment, term)
    except AprInputError:
        assume(False)
    assert r.converged and r.apr_pct >= 0 and abs(r.apr_pct - r.periodic_rate * 1200) < Decimal("1e-20")
    assert abs(present_value(payment, term, r.periodic_rate) - financed) < Decimal("0.000001")


# ------------------------------------------------------------------ comparing two documents


@st.composite
def document(draw):
    fees = draw(st.lists(st.fixed_dictionaries({"section": st.sampled_from(["A", "B"]), "label": st.sampled_from(["Title", "Title (new)", "Survey"]),
                                               "amount_minor": st.integers(1, 3), "payer": st.sampled_from(["BORROWER", "SELLER"])}), max_size=5))
    return fees


def rows(fees, kind="closing_disclosure"):
    return [{"json_pointer": f"/{kind}/fees/{i}/{k}", "normalized_value_json": canonical_json(v), "extraction_status": "extracted"}
            for i, fee in enumerate(fees) for k, v in fee.items()]


@THOROUGH
@given(document(), st.randoms())
def test_listing_the_same_fees_in_another_order_is_no_difference(fees, rnd):
    assert compare_fields(rows(fees), rows(rnd.sample(fees, len(fees)), "loan_estimate")) == ([], [], [])


@THOROUGH
@given(document(), document())
def test_comparing_backwards_swaps_the_answer(a, b):
    def facts(fields):
        return sorted((f["label"], canonical_json(f["value"])) for f in fields)
    added, removed, changed = compare_fields(rows(a), rows(b))
    added2, removed2, changed2 = compare_fields(rows(b), rows(a))
    assert (facts(added), facts(removed)) == (facts(removed2), facts(added2))
    assert sorted((canonical_json(c["before"]), canonical_json(c["after"])) for c in changed) == \
        sorted((canonical_json(c["after"]), canonical_json(c["before"])) for c in changed2)


# ------------------------------------------------------------------ the audit history


def chain(details):
    out, prev = [], GENESIS
    for seq, detail in enumerate(details, 1):
        env = {"event_id": f"aud-{seq}", "seq": seq, "prev_hash": prev, "details": detail}
        env["event_hash"] = prev = compute_event_hash(env)
        out.append(env)
    return out


CLEAN = st.recursive(st.none() | st.booleans() | st.integers() | st.text(st.characters(codec="utf-8"), max_size=5),
                     lambda c: st.lists(c, max_size=3) | st.dictionaries(st.text(st.characters(codec="utf-8"), max_size=4), c, max_size=3), max_leaves=5)


@THOROUGH
@given(st.lists(CLEAN, min_size=1, max_size=5), st.data())
def test_any_edit_removal_or_swap_in_the_history_is_noticed(details, data):
    good = chain(details)
    checkpoint = {"seq": len(good), "event_hash": good[-1]["event_hash"]}
    assert verify_envelopes(good, checkpoint)["valid"]
    bad, at = copy.deepcopy(good), data.draw(st.integers(0, len(good) - 1))
    kind = data.draw(st.sampled_from(["edit", "remove", "swap"]))
    if kind == "edit":
        field = data.draw(st.sampled_from(sorted(bad[at])))
        bad[at][field] = data.draw(CLEAN)
        assume(canonical_json(bad[at]) != canonical_json(good[at]))
    elif kind == "remove":
        del bad[at]
    else:
        assume(len(bad) > 1)
        other = (at + 1) % len(bad)
        bad[at], bad[other] = bad[other], bad[at]
    assert not verify_envelopes(bad, checkpoint)["valid"]


@given(CLEAN)
def test_ordinary_values_are_always_accepted_and_read_back(value):
    assert json.loads(canonical_json(value)) == value


@given(JSON, JSON)
def test_two_different_values_never_share_one_written_form(a, b):
    def shape(v):  # True == 1 in Python, but they are different facts
        return ([shape(x) for x in v] if isinstance(v, list) else {k: shape(x) for k, x in v.items()} if isinstance(v, dict) else (type(v).__name__, v))
    try:
        left, right = canonical_json(a), canonical_json(b)
    except CanonicalizationError:
        return
    left.encode("utf-8")
    right.encode("utf-8")
    assert (left == right) == (shape(a) == shape(b))


# ------------------------------------------------------------------ reading printed values


@given(st.integers(-99_999_999_999_999, 99_999_999_999_999), st.booleans(), st.booleans())
def test_a_printed_amount_is_read_back_to_the_cent(minor, commas, dollar):
    whole, cents = divmod(abs(minor), 100)
    text = f"{'-' if minor < 0 else ''}{'$' if dollar else ''}{format(whole, ',' if commas else '')}.{cents:02d}"
    assume(whole < 10**12)
    assert _money(text) == minor


@given(st.text(max_size=12) | st.from_regex(r"[+-]?\$?[\d,.]{1,14}", fullmatch=True))
def test_an_amount_is_read_exactly_or_not_at_all(text):
    value = _money(text)
    if value is not None:
        assert Decimal(value) == Decimal(text.replace("$", "").replace(",", "").replace(" ", "").strip().replace("\u2009", "")) * 100


@given(st.decimals(0, 99, places=3), st.sampled_from(["", "-", "–", "—", "−"]))
def test_a_rate_keeps_its_sign_or_is_not_read(rate, sign):
    value = _rate(f"{sign}{rate}%")
    assert value is None if sign else Decimal(value) == rate


@given(JSON | st.decimals(0, 1100, places=4).map(str))
def test_an_accepted_disclosure_can_always_be_evaluated_and_read_again(value):
    cd = copy.deepcopy(scenario_a_snapshot()["disclosures"]["cd"])
    cd["disclosed"]["apr_pct"] = value
    try:
        once = normalize_disclosure(cd)
    except InputError:
        assert not (isinstance(value, str) and value.replace(".", "", 1).isdigit() and value.isascii() and Decimal(value) < 1000 and "." in value[1:-1])
        return
    assert normalize_disclosure(once) == once
    snap = scenario_a_snapshot()
    snap["disclosures"]["cd"] = once
    apr = {f["rule_id"]: f for f in evaluate(snap, PACK, "2026-11-30")["result"]["findings"]}["APR_REGULAR"]
    assert (apr["status"] == "UNKNOWN") == ("apr_pct" not in once["disclosed"])
    if "apr_pct" in once["disclosed"]:
        assert 0 <= Decimal(once["disclosed"]["apr_pct"]) < 1000
