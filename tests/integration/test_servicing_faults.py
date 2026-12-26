"""Regression tests for servicing faults 1–7 in servicing.py and contracts.py."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from mortgage.db import clock, execute
from tests.conftest import AUDITOR, CLOSER
from tests.integration.test_prd_backend import LOAN, SAM, board, boarded, future_utc, intake, post, ready_for_external_review, simulate


def _open_case(env, acct, *, contact_channel="PHONE", key="case-1", **intake_extra):
    consent, report = intake(env, acct, key=f"hr-{key}", **intake_extra)
    case = post(env, "/v1/servicing/assistance-cases", {
        "hardship_report_id": report["hardship_report_id"],
        "trigger_type": "BORROWER_INITIATED_INBOUND",
        "contact_channel": contact_channel,
    }, key=key)
    return consent, report, case


def test_fault1_closing_case_cancels_callbacks_and_blocks_drafts(env):
    acct = boarded(env)
    _, _, case = _open_case(env, acct)
    cb = post(env, "/v1/servicing/callback-requests", {
        "servicing_account_id": acct["servicing_account_id"],
        "case_id": case["case_id"],
        "scheduled_for_utc": future_utc(2, 16),
    }, key="cb-close")

    post(env, f"/v1/servicing/assistance-cases/{case['case_id']}/reviews", {"action": "CLAIM"}, expect=200)
    closed = post(env, f"/v1/servicing/assistance-cases/{case['case_id']}/reviews", {
        "action": "CLOSE",
        "outcome_code": "INFORMATION_PROVIDED",
    }, expect=200)
    assert closed["status"] == "CLOSED"

    view = env.client.get(f"/v1/servicing/accounts/{acct['servicing_account_id']}", headers=SAM).json()
    cbs = {c["callback_id"]: c for c in view["callbacks"]}
    assert cbs[cb["callback_id"]]["status"] == "CANCELLED"
    assert cbs[cb["callback_id"]]["cancel_reason"] == "CASE_CLOSED"

    chain = env.client.get(f"/v1/loans/{LOAN}/audit", headers=AUDITOR).json()["items"]
    reviewed = [e for e in chain if e["event_type"] == "servicing.case.reviewed"][-1]
    assert reviewed["details"]["callbacks_cancelled"] == [cb["callback_id"]]

    err = post(env, "/v1/servicing/outreach-drafts", {
        "case_id": case["case_id"],
        "template_key": "CASE_ACKNOWLEDGEMENT",
        "channel": "PHONE",
        "variables": {"first_name": "Maria"},
    }, expect=409)
    assert err["code"] == "CASE_CLOSED"


def test_fault1_callback_confirmation_uses_scheduled_time_and_rejects_override(env):
    acct = boarded(env)
    _, _, case = _open_case(env, acct)

    # No scheduled callback yet → 409.
    err = post(env, "/v1/servicing/outreach-drafts", {
        "case_id": case["case_id"],
        "template_key": "CALLBACK_CONFIRMATION",
        "channel": "PHONE",
        "variables": {"first_name": "Maria"},
    }, expect=409)
    assert err["code"] == "NO_SCHEDULED_CALLBACK"

    # Caller-supplied callback_local_time must be refused even when a callback exists.
    later = future_utc(4, 17)
    earlier = future_utc(2, 16)
    post(env, "/v1/servicing/callback-requests", {
        "servicing_account_id": acct["servicing_account_id"],
        "case_id": case["case_id"],
        "scheduled_for_utc": later,
    }, key="cb-later")
    post(env, "/v1/servicing/callback-requests", {
        "servicing_account_id": acct["servicing_account_id"],
        "case_id": case["case_id"],
        "scheduled_for_utc": earlier,
    }, key="cb-earlier")

    override = post(env, "/v1/servicing/outreach-drafts", {
        "case_id": case["case_id"],
        "template_key": "CALLBACK_CONFIRMATION",
        "channel": "PHONE",
        "variables": {"first_name": "Maria", "callback_local_time": "2099-01-01T12:00:00"},
    }, expect=422)
    assert override["code"] == "UNKNOWN_VARIABLES"

    draft = post(env, "/v1/servicing/outreach-drafts", {
        "case_id": case["case_id"],
        "template_key": "CALLBACK_CONFIRMATION",
        "channel": "PHONE",
        "variables": {"first_name": "Maria"},
    })
    local = clock.parse(earlier).astimezone(ZoneInfo("America/New_York"))
    expected_local = f"{local.hour % 12 or 12}:{local:%M %p on %A, %B} {local.day}, {local.year} ({local:%Z})"
    assert expected_local in draft["body"]
    assert "2099-01-01" not in draft["body"]


def test_fault2_dates_follow_borrower_timezone_day(env, monkeypatch):
    # 2027-01-08T01:00:00Z is Thursday 2027-01-07 20:00 EST in America/New_York.
    fixed = datetime(2027, 1, 8, 1, 0, tzinfo=timezone.utc)
    acct = boarded(env)
    monkeypatch.setattr(clock, "now", lambda: fixed)

    _, _, case = _open_case(env, acct, key="tz-day")
    assert case["regulatory_clocks"]["ack_notice_due_by"] == "2027-01-14"
    assert case["regulatory_clocks"]["decision_due_by"] == "2027-02-06"
    assert case["created_at"].endswith("Z")

    draft = post(env, "/v1/servicing/outreach-drafts", {
        "case_id": case["case_id"],
        "template_key": "CASE_ACKNOWLEDGEMENT",
        "channel": "PHONE",
        "variables": {"first_name": "Maria"},
    })
    assert "on 2027-01-07." in draft["body"]
    assert "2027-01-08" not in draft["body"]


def test_fault3_decision_due_by_is_null_while_incomplete(env):
    acct = boarded(env)
    _, _, incomplete = _open_case(
        env, acct, key="inc-1", final=False, evidence_items=["HARDSHIP_STATEMENT"], reserves_band=None
    )
    assert incomplete["evidence_completeness"] == "INCOMPLETE"
    assert incomplete["regulatory_clocks"]["decision_due_by"] is None
    assert "completed_at" in incomplete["regulatory_clocks"]["calendar_note"]

    # Also protect pre-existing rows that may have a non-empty decision_due_by stored.
    with env.db.tx() as conn:
        execute(conn, "UPDATE assistance_case SET decision_due_by = '2027-02-06' WHERE case_id = :c",
                c=incomplete["case_id"])
    refetched = env.client.get(f"/v1/servicing/assistance-cases/{incomplete['case_id']}", headers=SAM).json()
    assert refetched["regulatory_clocks"]["decision_due_by"] is None


def test_fault4_authorized_contact_channel_requires_active_consent_and_dnc_off(env):
    acct = boarded(env)
    # Only PHONE consent exists (created by intake); SMS has no consent.
    consent, _, sms_case = _open_case(env, acct, contact_channel="SMS", key="sms-no-consent")
    assert sms_case["authorized_contact_channel"] is None

    # VERIFIED_CALLBACK maps to PHONE INFO consent → authorized while active.
    _, _, cb_case = _open_case(env, acct, contact_channel="VERIFIED_CALLBACK", key="vc-ok")
    assert cb_case["authorized_contact_channel"] == "VERIFIED_CALLBACK"

    # PORTAL has no corresponding consent channel → None.
    _, _, portal_case = _open_case(env, acct, contact_channel="PORTAL", key="portal-none")
    assert portal_case["authorized_contact_channel"] is None

    # Revoking PHONE consent drops authorized_contact_channel to None.
    post(env, f"/v1/servicing/consents/{consent['consent_id']}/revocations", {"method": "VERBAL"}, expect=200)
    refetched_vc = env.client.get(f"/v1/servicing/assistance-cases/{cb_case['case_id']}", headers=SAM).json()
    assert refetched_vc["authorized_contact_channel"] is None

    # Grant SMS consent → SMS case becomes authorized; turning on DNC revokes it back to None.
    sms_consent = post(env, f"/v1/servicing/accounts/{acct['servicing_account_id']}/consents",
                       {"channel": "SMS", "category": "INFO", "source": "WRITTEN"})
    refetched_sms = env.client.get(f"/v1/servicing/assistance-cases/{sms_case['case_id']}", headers=SAM).json()
    assert refetched_sms["authorized_contact_channel"] == "SMS"

    post(env, f"/v1/servicing/consents/{sms_consent['consent_id']}/revocations",
         {"method": "WRITTEN", "do_not_contact": True}, expect=200)
    refetched_sms_dnc = env.client.get(f"/v1/servicing/assistance-cases/{sms_case['case_id']}", headers=SAM).json()
    assert refetched_sms_dnc["authorized_contact_channel"] is None


def test_fault5_invalid_timezone_refused_on_entry_and_no_500_for_stored_bad_zone(env):
    ready_for_external_review(env)

    # Refused at simulator entry.
    r_sim = env.client.post(
        f"/v1/demo/settlement-simulator/loans/{LOAN}/confirmations",
        headers=CLOSER,
        json={"borrower_timezone": "America"},
    )
    assert r_sim.status_code == 422

    # Refused at boarding confirmation entry (even if a bad event were forged/signed externally).
    event = simulate(env)
    event["servicing_terms"]["borrower_timezone"] = "America"
    r_board = env.client.post("/v1/boarding/closing-confirmations", headers=CLOSER, json=event)
    assert r_board.status_code == 422

    # If a bad zone is already stored in DB, callback request returns 422 instead of 500.
    acct = board(env, simulate(env))["servicing_account"]
    with env.db.tx() as conn:
        execute(conn, "UPDATE servicing_account SET borrower_timezone = 'America' WHERE servicing_account_id = :a",
                a=acct["servicing_account_id"])
    intake(env, acct, key="hr-bad-tz")
    err = post(env, "/v1/servicing/callback-requests", {
        "servicing_account_id": acct["servicing_account_id"],
        "scheduled_for_utc": future_utc(2, 16),
    }, key="cb-bad-tz", expect=422)
    assert err["code"] == "TIMEZONE_UNAVAILABLE"


def test_fault6_revoking_one_phone_consent_revokes_all_phone_consents(env):
    acct = boarded(env)
    aid = acct["servicing_account_id"]
    c1 = post(env, f"/v1/servicing/accounts/{aid}/consents",
              {"channel": "PHONE", "category": "INFO", "source": "INBOUND_CALL"})
    c2 = post(env, f"/v1/servicing/accounts/{aid}/consents",
              {"channel": "PHONE", "category": "INFO", "source": "WRITTEN"})
    sms = post(env, f"/v1/servicing/accounts/{aid}/consents",
               {"channel": "SMS", "category": "INFO", "source": "WRITTEN"})
    cb = post(env, "/v1/servicing/callback-requests", {
        "servicing_account_id": aid,
        "scheduled_for_utc": future_utc(2, 16),
    }, key="cb-multi")

    rev = post(env, f"/v1/servicing/consents/{c1['consent_id']}/revocations", {"method": "VERBAL"}, expect=200)
    assert rev["consents_revoked"] == 2
    assert rev["callbacks_cancelled"] == [cb["callback_id"]]

    view = env.client.get(f"/v1/servicing/accounts/{aid}", headers=SAM).json()
    by_id = {c["consent_id"]: c for c in view["consents"]}
    assert by_id[c1["consent_id"]]["active"] is False
    assert by_id[c2["consent_id"]]["active"] is False
    assert by_id[sms["consent_id"]]["active"] is True

    err = post(env, "/v1/servicing/callback-requests", {
        "servicing_account_id": aid,
        "scheduled_for_utc": future_utc(3, 16),
    }, key="cb-after-revoke", expect=403)
    assert err["code"] == "CONSENT_REQUIRED"


def test_fault7_hardship_report_requires_info_consent(env):
    acct = boarded(env)
    aid = acct["servicing_account_id"]
    for category in ("MKTG", "RECORDING"):
        c = post(env, f"/v1/servicing/accounts/{aid}/consents",
                 {"channel": "PHONE", "category": category, "source": "INBOUND_CALL"})
        err = post(env, "/v1/servicing/hardship-reports", {
            "servicing_account_id": aid,
            "consent_id": c["consent_id"],
            "hardship_type": "MEDICAL",
            "final": False,
        }, key=f"hr-{category}", expect=403)
        assert err["code"] == "CONSENT_REQUIRED"

    info = post(env, f"/v1/servicing/accounts/{aid}/consents",
                {"channel": "PHONE", "category": "INFO", "source": "INBOUND_CALL"})
    ok = post(env, "/v1/servicing/hardship-reports", {
        "servicing_account_id": aid,
        "consent_id": info["consent_id"],
        "hardship_type": "MEDICAL",
        "final": False,
    }, key="hr-INFO")
    assert ok["hardship_report_id"].startswith("hr-")


def test_withdrawing_marketing_consent_keeps_the_informational_one(env):
    account = boarded(env)["servicing_account_id"]
    given = {category: post(env, f"/v1/servicing/accounts/{account}/consents",
                            {"channel": "SMS", "category": category, "source": "INBOUND_CALL"})["consent_id"] for category in ("INFO", "MKTG")}

    def active():
        consents = env.client.get(f"/v1/servicing/accounts/{account}", headers=SAM).json()["consents"]
        return {c["category"] for c in consents if c["channel"] == "SMS" and not c["revoked_at"]}

    post(env, f"/v1/servicing/consents/{given['MKTG']}/revocations", {"method": "VERBAL"}, expect=200)
    assert active() == {"INFO"}
    post(env, f"/v1/servicing/accounts/{account}/consents", {"channel": "SMS", "category": "MKTG", "source": "INBOUND_CALL"})
    post(env, f"/v1/servicing/consents/{given['INFO']}/revocations", {"method": "VERBAL"}, expect=200)
    assert active() == set()  # no messages means no marketing either
