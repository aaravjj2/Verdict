"""Inbound Servicing Assist (PRD §12, §15, §18): borrower-initiated hardship intake for boarded loans.

Everything here is intake, drafting or scheduling for a human specialist (Tier D). Nothing changes loan terms,
payments or obligations, nothing is sent to a borrower, and no option is approved by software.

Controls enforced in code, not in prompts:
- Fannie Mae Servicing Guide D2-1-01: no workout case for a current or <30-day-delinquent borrower unless the
  borrower initiated contact (POLICY_D2_1_01). Proactive solicitation is never a valid trigger.
- Consent before contact: callbacks and outreach drafts need an active consent for that channel; a do-not-contact
  request revokes every consent and cancels scheduled callbacks in the same transaction.
- Contact window 8 AM–9 PM in the borrower's local time; callbacks only to the number on file; at most 3 per case.
- Outreach drafts are fixed, versioned templates. Free text is screened for relief promises ("approved", "waived",
  "paused", ...) and refused (PROMISE_LANGUAGE_BLOCKED). Drafts wait for human review; nothing is sent.
- Hardship evidence is never fabricated: missing items are listed and the report stays DRAFT_INCOMPLETE.
"""

from __future__ import annotations

import re
from datetime import date, timedelta
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from ..canonical import DOMAIN_REQUEST, domain_hash
from ..db import all_rows, clock, dumps, execute, insert, loads, new_id, one
from ..errors import Conflict, Forbidden, Invalid, NotFound, PolicyDenied
from ..policy.firewall import authorize
from . import audit, idempotency
from .boarding import account_view
from .loans import Ctx

HARDSHIP_REQUIRED = {
    "INCOME_REDUCTION": ["RECENT_30_DAY_PAYSTUB"],
    "UNEMPLOYMENT": ["UNEMPLOYMENT_BENEFIT_LETTER"],
    "MEDICAL": [], "DISASTER": [], "DIVORCE": [], "DEATH_OF_BORROWER": [], "OTHER": [],
}
BASE_REQUIRED = ["SIGNED_FORM_710", "HARDSHIP_STATEMENT"]
PATHWAYS = {
    "FANNIE_IMMINENT_DEFAULT_REVIEW", "SHORT_TERM_FORBEARANCE_REVIEW", "REPAYMENT_PLAN_REVIEW", "PAYMENT_DEFERRAL_REVIEW",
    "LOAN_MODIFICATION_REVIEW",
}
ACK_BUSINESS_DAYS = 5
DECISION_DAYS = 30
CONTACT_START_HOUR, CONTACT_END_HOUR = 8, 21
MAX_CALLBACKS_PER_CASE = 3
PROHIBITED_NOTICE = "No loan terms modified; human specialist review mandatory."

# Commitment language a draft may never contain: only a human can approve relief, and drafts never promise it.
PROMISE_PATTERNS = re.compile(
    r"\b(approved?|approval granted|waive[ds]?|waiving|paused?|pausing|forgiv(e|en|eness)|guarantee[ds]?|"
    r"modified|qualif(y|ied|ies) for|no longer owe|stop (paying|payments)|will be (reduced|lowered|removed))\b", re.I)

TEMPLATES: dict[str, dict[str, Any]] = {
    "CASE_ACKNOWLEDGEMENT": {"version": 1, "fields": ["first_name"], "text": (
        "Hello {first_name}, we received your request for mortgage assistance on {received_on}. Case {case_id} is with a "
        "servicing specialist for review. Documents still needed: {missing_items}. Your loan terms have not changed, and "
        "any assistance option can be decided only by a servicing specialist after review.")},
    "MISSING_DOCUMENTS": {"version": 1, "fields": ["first_name"], "text": (
        "Hello {first_name}, to continue reviewing case {case_id} we still need: {missing_items}. You can send them through "
        "the secure portal or by calling the number on your statement.")},
    "CALLBACK_CONFIRMATION": {"version": 1, "fields": ["first_name"], "text": (
        "Hello {first_name}, a servicing specialist will call the phone number on file at {callback_local_time} about case "
        "{case_id}. Reply STOP to opt out of calls and messages.")},
}


# ----------------------------------------------------------------------------- helpers


def _borrower_zone(name: str) -> ZoneInfo:
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError, OSError) as exc:
        # "America" is a folder of zones, so it raises an OSError.
        raise Invalid("borrower timezone is unknown on this host", code="TIMEZONE_UNAVAILABLE") from exc


def add_business_days(start: date, n: int) -> date:
    """Weekdays only. Federal holidays are not modeled in this synthetic sandbox (they would extend the date)."""
    d = start
    while n > 0:
        d += timedelta(days=1)
        if d.weekday() < 5:
            n -= 1
    return d


def _account(conn, ctx: Ctx, account_id: str, *, lock: bool = False) -> dict[str, Any]:
    row = one(conn, "SELECT * FROM servicing_account WHERE tenant_id = :t AND servicing_account_id = :a" + (ctx.db.for_update() if lock else ""),
              t=ctx.tenant_id, a=account_id)
    if row is None or not ctx.principal.can_see_loan(row["loan_id"]):
        raise NotFound("servicing account not found")
    return row


def _case(conn, ctx: Ctx, case_id: str, *, lock: bool = False) -> dict[str, Any]:
    row = one(conn, "SELECT * FROM assistance_case WHERE tenant_id = :t AND case_id = :c" + (ctx.db.for_update() if lock else ""),
              t=ctx.tenant_id, c=case_id)
    if row is None:
        raise NotFound("assistance case not found")
    _account(conn, ctx, row["servicing_account_id"])
    return row


def _active_consent(conn, tenant_id: str, account_id: str, channel: str, category: str = "INFO") -> dict[str, Any] | None:
    return one(conn, """SELECT * FROM consent_record WHERE tenant_id = :t AND servicing_account_id = :a AND channel = :ch
                        AND category = :cat AND revoked_at IS NULL ORDER BY granted_at DESC LIMIT 1""",
               t=tenant_id, a=account_id, ch=channel, cat=category)


def _audit(conn, ctx: Ctx, loan_id: str, event_type: str, details: dict[str, Any]) -> dict[str, Any]:
    return audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type=event_type, actor_ref=ctx.principal.ref(),
                        correlation_id=ctx.correlation_id, details=details)


def _idempotent(conn, ctx: Ctx, key: str | None, route: str, body: dict[str, Any]) -> tuple[str, tuple[int, dict[str, Any]] | None]:
    if not key:
        raise Invalid("Idempotency-Key header is required", code="IDEMPOTENCY_KEY_REQUIRED")
    req_hash = domain_hash(DOMAIN_REQUEST, {"route": route, "body": body})
    return req_hash, idempotency.lookup(conn, ctx, key, req_hash)


def _require(ctx: Ctx, action: str) -> None:
    authorize(ctx.principal, action)


# ----------------------------------------------------------------------------- accounts and consent


def get_account(ctx: Ctx, account_id: str) -> dict[str, Any]:
    _require(ctx, "servicing.read")
    with ctx.db.read() as conn:
        acct = _account(conn, ctx, account_id)
        consents = all_rows(conn, "SELECT * FROM consent_record WHERE tenant_id = :t AND servicing_account_id = :a ORDER BY granted_at",
                            t=ctx.tenant_id, a=account_id)
        cases = all_rows(conn, "SELECT case_id FROM assistance_case WHERE tenant_id = :t AND servicing_account_id = :a ORDER BY created_at",
                         t=ctx.tenant_id, a=account_id)
        callbacks = all_rows(conn, "SELECT * FROM callback_request WHERE tenant_id = :t AND servicing_account_id = :a ORDER BY created_at",
                             t=ctx.tenant_id, a=account_id)
        return {**account_view(acct), "consents": [_consent_view(c) for c in consents],
                "assistance_cases": [case_view(conn, ctx.tenant_id, c["case_id"]) for c in cases],
                "callbacks": [_callback_view(c) for c in callbacks]}


def _consent_view(c: dict[str, Any]) -> dict[str, Any]:
    return {"consent_id": c["consent_id"], "channel": c["channel"], "category": c["category"], "active": c["revoked_at"] is None,
            "granted_at": c["granted_at"], "source": c["source"], "revoked_at": c["revoked_at"], "opt_out_method": c["opt_out_method"]}


def grant_consent(ctx: Ctx, account_id: str, body: dict[str, Any]) -> dict[str, Any]:
    _require(ctx, "consent.write")
    with ctx.db.tx() as conn:
        acct = _account(conn, ctx, account_id, lock=True)
        now = clock.iso()
        released = bool(acct["do_not_contact"]) and body["category"] != "RECORDING"
        if released:
            # Only the borrower can lift a do-not-contact request, and only through a channel they started.
            if not (body.get("releases_do_not_contact") and body["source"] in ("INBOUND_CALL", "WRITTEN", "PORTAL")):
                raise PolicyDenied("the borrower asked not to be contacted; new consent needs the borrower's own release",
                                   code="DO_NOT_CONTACT")
            execute(conn, "UPDATE servicing_account SET do_not_contact = 0, updated_at = :n WHERE tenant_id = :t AND servicing_account_id = :a",
                    n=now, t=ctx.tenant_id, a=account_id)
        consent = {"tenant_id": ctx.tenant_id, "consent_id": new_id("cons"), "servicing_account_id": account_id, "channel": body["channel"],
                   "category": body["category"], "granted_at": now, "granted_by": ctx.principal.principal_id, "source": body["source"],
                   "revoked_at": None, "revoked_by": None, "opt_out_method": None}
        insert(conn, "consent_record", consent)
        _audit(conn, ctx, acct["loan_id"], "servicing.consent.granted",
               {"consent_id": consent["consent_id"], "channel": consent["channel"], "category": consent["category"], "source": consent["source"],
                "released_do_not_contact": released})
    return _consent_view(consent)


def revoke_consent(ctx: Ctx, consent_id: str, body: dict[str, Any]) -> dict[str, Any]:
    """Revocation is honored synchronously. A do-not-contact request revokes every consent on the account and
    cancels every scheduled callback in the same transaction."""
    _require(ctx, "consent.write")
    with ctx.db.tx() as conn:
        c = one(conn, "SELECT * FROM consent_record WHERE tenant_id = :t AND consent_id = :c", t=ctx.tenant_id, c=consent_id)
        if c is None:
            raise NotFound("consent not found")
        acct = _account(conn, ctx, c["servicing_account_id"], lock=True)
        now = clock.iso()
        dnc = bool(body.get("do_not_contact")) or body["method"] == "OPT_OUT_KEYWORD"
        if dnc:
            consent_scope, consent_params = "servicing_account_id = :a", {"a": acct["servicing_account_id"]}
            cb_scope, cb_params = consent_scope, consent_params
        else:
            # A second consent on the channel must not keep allowing contact. Withdrawing marketing alone keeps the informational one.
            only = "" if c["category"] == "INFO" else " AND category = :cat"
            consent_scope = "servicing_account_id = :a AND channel = :ch" + only
            consent_params = {"a": acct["servicing_account_id"], "ch": c["channel"], **({"cat": c["category"]} if only else {})}
            cb_scope = (
                "servicing_account_id = :a AND consent_id IN ("
                "SELECT consent_id FROM consent_record WHERE tenant_id = :t AND servicing_account_id = :a AND channel = :ch" + only + ")"
            )
            cb_params = consent_params
        revoked = execute(conn, f"""UPDATE consent_record SET revoked_at = :n, revoked_by = :p, opt_out_method = :m
                                    WHERE tenant_id = :t AND {consent_scope} AND revoked_at IS NULL""",
                          n=now, p=ctx.principal.principal_id, m=body["method"], t=ctx.tenant_id, **consent_params)
        cancelled = [r["callback_id"] for r in all_rows(conn, f"""SELECT callback_id FROM callback_request WHERE tenant_id = :t AND {cb_scope}
                                                                  AND status = 'SCHEDULED'""", t=ctx.tenant_id, **cb_params)]
        if cancelled:
            execute(conn, f"""UPDATE callback_request SET status = 'CANCELLED', cancel_reason = :r, updated_at = :n
                              WHERE tenant_id = :t AND {cb_scope} AND status = 'SCHEDULED'""",
                    r="DO_NOT_CONTACT" if dnc else "CONSENT_REVOKED", n=now, t=ctx.tenant_id, **cb_params)
        if dnc:
            execute(conn, "UPDATE servicing_account SET do_not_contact = 1, updated_at = :n WHERE tenant_id = :t AND servicing_account_id = :a",
                    n=now, t=ctx.tenant_id, a=acct["servicing_account_id"])
        _audit(conn, ctx, acct["loan_id"], "servicing.consent.revoked",
               {"consent_id": consent_id, "method": body["method"], "do_not_contact": dnc, "consents_revoked": revoked,
                "callbacks_cancelled": cancelled})
    return {"consent_id": consent_id, "revoked_at": now, "do_not_contact": dnc, "consents_revoked": revoked, "callbacks_cancelled": cancelled}


# ----------------------------------------------------------------------------- hardship intake


def submit_hardship(ctx: Ctx, body: dict[str, Any], idem_key: str | None) -> tuple[int, dict[str, Any]]:
    _require(ctx, "hardship.submit")
    with ctx.db.tx() as conn:
        req_hash, prior = _idempotent(conn, ctx, idem_key, "servicing.hardship", body)
        if prior:
            return prior
        acct = _account(conn, ctx, body["servicing_account_id"], lock=True)
        consent = one(conn, "SELECT * FROM consent_record WHERE tenant_id = :t AND consent_id = :c", t=ctx.tenant_id, c=body["consent_id"])
        if (
            consent is None
            or consent["servicing_account_id"] != acct["servicing_account_id"]
            or consent["revoked_at"] is not None
            or consent["category"] != "INFO"
        ):
            raise PolicyDenied("an active INFO consent receipt for this account is required", code="CONSENT_REQUIRED")
        provided = sorted(set(body.get("evidence_items") or []))
        reserves = body.get("reserves_band") or "UNDECLARED"
        missing = [i for i in BASE_REQUIRED + HARDSHIP_REQUIRED[body["hardship_type"]] if i not in provided]
        if reserves == "UNDECLARED":
            missing.append("NON_RETIREMENT_RESERVES_DECLARATION")
        status = "SUBMITTED" if body.get("final") and not missing else "DRAFT_INCOMPLETE"
        report = {
            "tenant_id": ctx.tenant_id, "report_id": new_id("hr"), "servicing_account_id": acct["servicing_account_id"],
            "consent_id": consent["consent_id"], "status": status, "hardship_type": body["hardship_type"], "reserves_band": reserves,
            "income_change_pct": body.get("income_change_pct"), "evidence_json": dumps({"provided": provided}),
            "missing_items_json": dumps(missing), "call_ref": body.get("call_ref"), "created_by": ctx.principal.principal_id,
            "created_at": clock.iso(),
        }
        insert(conn, "hardship_report", report)
        _audit(conn, ctx, acct["loan_id"], "servicing.hardship.submitted",
               {"report_id": report["report_id"], "status": status, "hardship_type": report["hardship_type"], "reserves_band": reserves,
                "missing_items": missing, "call_ref": report["call_ref"]})
        resp = _report_view(report)
        idempotency.store(conn, ctx, idem_key, "servicing.hardship", req_hash, 201, resp)
    return 201, resp


def _report_view(r: dict[str, Any]) -> dict[str, Any]:
    return {"hardship_report_id": r["report_id"], "servicing_account_id": r["servicing_account_id"], "status": r["status"],
            "hardship_type": r["hardship_type"], "reserves_band": r["reserves_band"], "income_change_pct": r["income_change_pct"],
            "evidence_items": loads(r["evidence_json"])["provided"], "missing_items": loads(r["missing_items_json"]),
            "consent_receipt_id": r["consent_id"], "call_ref": r["call_ref"], "created_at": r["created_at"],
            "note": "Evidence is recorded as provided by the borrower; nothing is inferred or filled in."}


# ----------------------------------------------------------------------------- assistance cases


def create_case(ctx: Ctx, body: dict[str, Any], idem_key: str | None) -> tuple[int, dict[str, Any]]:
    _require(ctx, "case.create")
    blocked: PolicyDenied | None = None
    with ctx.db.tx() as conn:
        req_hash, prior = _idempotent(conn, ctx, idem_key, "servicing.case", body)
        if prior:
            return prior
        report = one(conn, "SELECT * FROM hardship_report WHERE tenant_id = :t AND report_id = :r", t=ctx.tenant_id, r=body["hardship_report_id"])
        if report is None:
            raise NotFound("hardship report not found")
        acct = _account(conn, ctx, report["servicing_account_id"], lock=True)
        trigger = body["trigger_type"]
        dpd = acct["days_past_due"]
        if trigger == "PROACTIVE_SOLICITATION" or (trigger == "DELINQUENCY_EARLY_INTERVENTION" and dpd < 30):
            # The refusal is itself evidence: its audit entry commits, then the request is refused.
            receipt = _audit(conn, ctx, acct["loan_id"], "servicing.case.blocked",
                             {"trigger_type": trigger, "days_past_due": dpd, "reason": "POLICY_D2_1_01"})
            blocked = PolicyDenied("a workout case for a current or <30-day-delinquent borrower requires borrower-initiated contact",
                                   code="POLICY_D2_1_01", details={"days_past_due": dpd, "trigger_type": trigger,
                                                                   "rule": "Fannie Mae Servicing Guide D2-1-01",
                                                                   "audit_receipt_id": receipt["event_id"]})
    if blocked is not None:
        raise blocked
    with ctx.db.tx() as conn:
        report = one(conn, "SELECT * FROM hardship_report WHERE tenant_id = :t AND report_id = :r", t=ctx.tenant_id, r=body["hardship_report_id"])
        prior = idempotency.lookup(conn, ctx, idem_key, req_hash)  # locks the membership: before the account, as everywhere
        if prior:
            return prior
        acct = _account(conn, ctx, report["servicing_account_id"], lock=True)
        dpd = acct["days_past_due"]  # re-read under the lock; the policy is checked again against it
        if trigger == "DELINQUENCY_EARLY_INTERVENTION" and dpd < 30:
            raise PolicyDenied("delinquency changed; early intervention needs 30+ days past due", code="POLICY_D2_1_01")
        if one(conn, "SELECT 1 AS x FROM assistance_case WHERE tenant_id = :t AND hardship_report_id = :r AND status <> 'CLOSED'",
               t=ctx.tenant_id, r=report["report_id"]):
            raise Conflict("an open case already exists for this hardship report", code="CASE_EXISTS")
        pathways = sorted(set(body.get("proposed_pathways") or []))
        missing = loads(report["missing_items_json"])
        today = clock.now().astimezone(_borrower_zone(acct["borrower_timezone"])).date()
        now = clock.iso()
        completeness = "INCOMPLETE" if missing or report["status"] != "SUBMITTED" else "COMPLETE"
        case = {
            "tenant_id": ctx.tenant_id, "case_id": new_id("pa"), "servicing_account_id": acct["servicing_account_id"],
            "hardship_report_id": report["report_id"], "trigger_type": trigger, "days_past_due_at_open": dpd,
            "status": "QUEUED_FOR_HUMAN_SPECIALIST", "completeness": completeness,
            "missing_items_json": dumps(missing), "proposed_pathways_json": dumps(pathways), "contact_channel": body["contact_channel"],
            "ack_due_by": add_business_days(today, ACK_BUSINESS_DAYS).isoformat(),
            # decision_due_by is NOT NULL in 0009_boarding_servicing.sql; store "" while incomplete and expose null in case_view.
            "decision_due_by": (today + timedelta(days=DECISION_DAYS)).isoformat() if completeness == "COMPLETE" else "",
            "assigned_specialist_id": None, "outcome_code": None,
            "created_by": ctx.principal.principal_id, "created_at": now, "updated_at": now,
        }
        insert(conn, "assistance_case", case)
        receipt = _audit(conn, ctx, acct["loan_id"], "servicing.case.created",
                         {"case_id": case["case_id"], "trigger_type": trigger, "days_past_due": dpd, "completeness": case["completeness"],
                          "proposed_pathways": pathways, "loan_terms_changed": False})
        resp = {**case_view(conn, ctx.tenant_id, case["case_id"]), "audit_receipt_id": receipt["event_id"]}
        idempotency.store(conn, ctx, idem_key, "servicing.case", req_hash, 201, resp)
    return 201, resp


def pathway_screen(pathways: list[str], reserves_band: str) -> list[dict[str, str]]:
    """Facts for the specialist, never a decision: e.g. Fannie Mae imminent default review expects reserves under $25,000."""
    notes = []
    for p in pathways:
        if p == "FANNIE_IMMINENT_DEFAULT_REVIEW" and reserves_band != "UNDER_25K":
            notes.append({"pathway": p, "note": "Imminent default review expects non-retirement reserves under $25,000; "
                          f"declared band is {reserves_band}."})
    return notes


def case_view(conn, tenant_id: str, case_id: str) -> dict[str, Any]:
    c = one(conn, "SELECT * FROM assistance_case WHERE tenant_id = :t AND case_id = :c", t=tenant_id, c=case_id)
    acct = one(conn, "SELECT * FROM servicing_account WHERE tenant_id = :t AND servicing_account_id = :a",
               t=tenant_id, a=c["servicing_account_id"])
    report = one(conn, "SELECT * FROM hardship_report WHERE tenant_id = :t AND report_id = :r", t=tenant_id, r=c["hardship_report_id"])
    pathways = loads(c["proposed_pathways_json"])
    consent_channel = "PHONE" if c["contact_channel"] == "VERIFIED_CALLBACK" else c["contact_channel"]
    authorized_channel = (
        c["contact_channel"]
        if consent_channel in ("PHONE", "SMS", "EMAIL")
        and not acct["do_not_contact"]
        and _active_consent(conn, tenant_id, c["servicing_account_id"], consent_channel) is not None
        else None
    )
    decision_due_by = (c["decision_due_by"] or None) if c["completeness"] == "COMPLETE" else None
    return {
        "case_id": c["case_id"], "servicing_account_id": c["servicing_account_id"], "hardship_report_id": c["hardship_report_id"],
        "trigger_type": c["trigger_type"], "days_past_due_at_open": c["days_past_due_at_open"], "status": c["status"],
        "evidence_completeness": c["completeness"], "missing_items": loads(c["missing_items_json"]),
        "proposed_pathways_for_human_review": pathways, "pathway_screen": pathway_screen(pathways, report["reserves_band"]),
        "authorized_contact_channel": authorized_channel, "assigned_specialist_id": c["assigned_specialist_id"],
        "outcome_code": c["outcome_code"],
        "regulatory_clocks": {
            "ack_notice_business_days": ACK_BUSINESS_DAYS, "ack_notice_due_by": c["ack_due_by"],
            "imminent_default_decline_form_182_days": DECISION_DAYS, "decision_due_by": decision_due_by,
            "citations": ["12 CFR 1024.41(b)(2)(i)(B)", "12 CFR 1024.41(c)(1)", "Fannie Mae Servicing Guide D2-1-01"],
            "calendar_note": (
                "Business days skip weekends; federal holidays are not modeled in this sandbox. "
                "No completed_at timestamp is stored on assistance_case, so decision_due_by is populated only when complete at creation."
            ),
        },
        "prohibited_actions_notice": PROHIBITED_NOTICE, "created_by": c["created_by"], "created_at": c["created_at"],
        "is_synthetic_demo": True,
    }


def get_case(ctx: Ctx, case_id: str) -> dict[str, Any]:
    _require(ctx, "servicing.read")
    with ctx.db.read() as conn:
        _case(conn, ctx, case_id)
        return case_view(conn, ctx.tenant_id, case_id)


def review_case(ctx: Ctx, case_id: str, body: dict[str, Any]) -> dict[str, Any]:
    """A human specialist claims or closes a case. Closing records an outcome; it changes nothing about the loan."""
    _require(ctx, "case.review")
    with ctx.db.tx() as conn:
        c = _case(conn, ctx, case_id)
        acct = _account(conn, ctx, c["servicing_account_id"], lock=True)  # first, as when a callback is requested
        c = _case(conn, ctx, case_id, lock=True)
        now = clock.iso()
        cancelled: list[str] = []
        if body["action"] == "CLAIM":
            if c["status"] != "QUEUED_FOR_HUMAN_SPECIALIST":
                raise Conflict(f"case is {c['status']}", code="CASE_NOT_QUEUED")
            execute(conn, """UPDATE assistance_case SET status = 'IN_REVIEW', assigned_specialist_id = :p, updated_at = :n
                             WHERE tenant_id = :t AND case_id = :c""", p=ctx.principal.principal_id, n=now, t=ctx.tenant_id, c=case_id)
        else:
            if c["status"] != "IN_REVIEW":
                raise Conflict("claim the case before closing it", code="CASE_NOT_IN_REVIEW")
            if c["assigned_specialist_id"] != ctx.principal.principal_id:
                raise Forbidden("only the assigned specialist can close this case", code="NOT_ASSIGNED")
            if not body.get("outcome_code"):
                raise Invalid("outcome_code is required to close a case")
            execute(conn, """UPDATE assistance_case SET status = 'CLOSED', outcome_code = :o, updated_at = :n
                             WHERE tenant_id = :t AND case_id = :c""", o=body["outcome_code"], n=now, t=ctx.tenant_id, c=case_id)
            cancelled = [r["callback_id"] for r in all_rows(conn, """SELECT callback_id FROM callback_request WHERE tenant_id = :t
                                                                      AND case_id = :c AND status = 'SCHEDULED'""", t=ctx.tenant_id, c=case_id)]
            if cancelled:
                execute(conn, """UPDATE callback_request SET status = 'CANCELLED', cancel_reason = 'CASE_CLOSED', updated_at = :n
                                 WHERE tenant_id = :t AND case_id = :c AND status = 'SCHEDULED'""",
                        n=now, t=ctx.tenant_id, c=case_id)
        _audit(conn, ctx, acct["loan_id"], "servicing.case.reviewed",
               {"case_id": case_id, "action": body["action"], "outcome_code": body.get("outcome_code"),
                "callbacks_cancelled": cancelled, "loan_terms_changed": False})
        return case_view(conn, ctx.tenant_id, case_id)


# ----------------------------------------------------------------------------- callbacks


def _callback_view(c: dict[str, Any]) -> dict[str, Any]:
    return {"callback_id": c["callback_id"], "servicing_account_id": c["servicing_account_id"], "case_id": c["case_id"],
            "consent_receipt_id": c["consent_id"], "scheduled_for_utc": c["scheduled_for_utc"], "borrower_local_time": c["local_time"],
            "status": c["status"], "cancel_reason": c["cancel_reason"], "number": "phone number on file (never caller-supplied)"}


def request_callback(ctx: Ctx, body: dict[str, Any], idem_key: str | None) -> tuple[int, dict[str, Any]]:
    _require(ctx, "callback.request")
    with ctx.db.tx() as conn:
        req_hash, prior = _idempotent(conn, ctx, idem_key, "servicing.callback", body)
        if prior:
            return prior
        acct = _account(conn, ctx, body["servicing_account_id"], lock=True)
        if acct["do_not_contact"]:
            raise PolicyDenied("the borrower asked not to be contacted", code="DO_NOT_CONTACT")
        consent = _active_consent(conn, ctx.tenant_id, acct["servicing_account_id"], "PHONE")
        if consent is None:
            raise PolicyDenied("an active phone consent is required before scheduling a callback", code="CONSENT_REQUIRED")
        case_id = body.get("case_id")
        if case_id:
            c = _case(conn, ctx, case_id)
            if c["servicing_account_id"] != acct["servicing_account_id"]:
                raise Invalid("case belongs to a different account")
            if c["status"] == "CLOSED":
                raise Conflict("this case is closed", code="CASE_CLOSED")
            used = one(conn, """SELECT COUNT(*) AS n FROM callback_request WHERE tenant_id = :t AND case_id = :c
                                AND status IN ('SCHEDULED', 'COMPLETED')""", t=ctx.tenant_id, c=case_id)["n"]
            if used >= MAX_CALLBACKS_PER_CASE:
                raise Conflict(f"at most {MAX_CALLBACKS_PER_CASE} callbacks per case", code="RETRY_CAP_REACHED")
        elif one(conn, """SELECT COUNT(*) AS n FROM callback_request WHERE tenant_id = :t AND servicing_account_id = :a
                          AND case_id IS NULL AND status = 'SCHEDULED'""",
                 t=ctx.tenant_id, a=acct["servicing_account_id"])["n"] >= MAX_CALLBACKS_PER_CASE:
            raise Conflict(f"at most {MAX_CALLBACKS_PER_CASE} scheduled callbacks without a case", code="RETRY_CAP_REACHED")
        try:
            when = clock.parse(body["scheduled_for_utc"])
        except ValueError as exc:
            raise Invalid("scheduled_for_utc must be an ISO-8601 timestamp with a UTC offset") from exc
        if when <= clock.now():
            raise Invalid("a callback must be scheduled in the future", code="CALLBACK_IN_PAST")
        local = when.astimezone(_borrower_zone(acct["borrower_timezone"]))
        minutes = local.hour * 60 + local.minute
        if not (CONTACT_START_HOUR * 60 <= minutes < CONTACT_END_HOUR * 60):
            raise PolicyDenied("callbacks are allowed only between 8 AM and 9 PM in the borrower's local time", code="OUTSIDE_CONTACT_WINDOW",
                               details={"borrower_local_time": local.isoformat(), "borrower_timezone": acct["borrower_timezone"]})
        now = clock.iso()
        cb = {"tenant_id": ctx.tenant_id, "callback_id": new_id("cb"), "servicing_account_id": acct["servicing_account_id"],
              "case_id": case_id, "consent_id": consent["consent_id"], "scheduled_for_utc": clock.iso(when), "local_time": local.isoformat(),
              "status": "SCHEDULED", "cancel_reason": None, "created_by": ctx.principal.principal_id, "created_at": now, "updated_at": now}
        insert(conn, "callback_request", cb)
        _audit(conn, ctx, acct["loan_id"], "servicing.callback.scheduled",
               {"callback_id": cb["callback_id"], "case_id": case_id, "consent_id": consent["consent_id"], "local_time": cb["local_time"]})
        resp = _callback_view(cb)
        idempotency.store(conn, ctx, idem_key, "servicing.callback", req_hash, 201, resp)
    return 201, resp


# ----------------------------------------------------------------------------- outreach drafts


def draft_outreach(ctx: Ctx, body: dict[str, Any]) -> dict[str, Any]:
    _require(ctx, "outreach.draft")
    tpl = TEMPLATES.get(body["template_key"])
    if tpl is None:
        raise Invalid("unknown template", code="UNKNOWN_TEMPLATE", details={"templates": sorted(TEMPLATES)})
    variables = {k: str(v) for k, v in (body.get("variables") or {}).items()}
    unknown = sorted(set(variables) - set(tpl["fields"]))
    if unknown:
        raise Invalid("variables not used by this template", code="UNKNOWN_VARIABLES", details={"unknown": unknown})
    blocked = sorted({m.group(0).lower() for v in variables.values() for m in PROMISE_PATTERNS.finditer(v)})
    if blocked:
        raise PolicyDenied("drafts may not promise or imply relief; only a human specialist can decide options",
                           code="PROMISE_LANGUAGE_BLOCKED", details={"blocked_terms": blocked})
    with ctx.db.tx() as conn:
        c = _case(conn, ctx, body["case_id"])
        # Locked, so a withdrawal that is committing is seen. Account first, as when a case is reviewed.
        acct = _account(conn, ctx, c["servicing_account_id"], lock=True)
        c = _case(conn, ctx, body["case_id"], lock=True)
        if c["status"] == "CLOSED":
            raise Conflict("this case is closed", code="CASE_CLOSED")
        if c["trigger_type"] != "BORROWER_INITIATED_INBOUND" and acct["days_past_due"] < 30:
            raise PolicyDenied("no outreach to a current or <30-day-delinquent borrower without borrower-initiated contact",
                               code="POLICY_D2_1_01")
        if acct["do_not_contact"]:
            raise PolicyDenied("the borrower asked not to be contacted", code="DO_NOT_CONTACT")
        if _active_consent(conn, ctx.tenant_id, acct["servicing_account_id"], body["channel"]) is None:
            raise PolicyDenied(f"an active {body['channel']} consent is required", code="CONSENT_REQUIRED")
        tz = _borrower_zone(acct["borrower_timezone"])
        if body["template_key"] == "CALLBACK_CONFIRMATION":
            cb = one(conn, """SELECT * FROM callback_request WHERE tenant_id = :t AND case_id = :c AND status = 'SCHEDULED'
                              ORDER BY scheduled_for_utc ASC LIMIT 1""", t=ctx.tenant_id, c=c["case_id"])
            if cb is None:
                raise Conflict("no scheduled callback for this case", code="NO_SCHEDULED_CALLBACK")
            local = clock.parse(cb["scheduled_for_utc"]).astimezone(tz)
            callback_local_time = f"{local:%I:%M %p on %A, %B} {local.day}, {local.year} ({local:%Z})".lstrip("0")
        else:
            callback_local_time = "the scheduled time"
        missing = loads(c["missing_items_json"])
        received_on = clock.parse(c["created_at"]).astimezone(tz).date().isoformat()
        values = {"case_id": c["case_id"], "received_on": received_on,
                  "missing_items": ", ".join(i.replace("_", " ").lower() for i in missing) or "none",
                  "first_name": "there", "callback_local_time": callback_local_time, **variables}
        text = tpl["text"].format(**values)
        draft = {"tenant_id": ctx.tenant_id, "draft_id": new_id("od"), "case_id": c["case_id"], "template_key": body["template_key"],
                 "template_version": tpl["version"], "channel": body["channel"], "body": text,
                 "body_hash": domain_hash(DOMAIN_REQUEST, {"draft": text}), "status": "PENDING_HUMAN_REVIEW",
                 "created_by": ctx.principal.principal_id, "created_at": clock.iso()}
        insert(conn, "outreach_draft", draft)
        _audit(conn, ctx, acct["loan_id"], "servicing.outreach.drafted",
               {"draft_id": draft["draft_id"], "case_id": c["case_id"], "template_key": draft["template_key"],
                "template_version": tpl["version"], "body_hash": draft["body_hash"], "sent": False})
    return {k: draft[k] for k in ("draft_id", "case_id", "template_key", "template_version", "channel", "body", "body_hash", "status",
                                  "created_at")} | {"sent": False, "note": "Draft only. A human reviews and sends it; Verdict sends nothing."}
