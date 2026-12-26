"""Loan Boarding Handover (PRD §16, §19): opening a servicing relationship from a signed external closing confirmation.

Verdict never executes or confirms funding. A servicing account exists only after a `ClosingConfirmedExternalEvent`,
signed with Ed25519 by a trusted issuer (in production a title/warehouse funding webhook; in this sandbox the
isolated Settlement Simulator below), has been verified and reconciled against Verdict's own committed state:

- the loan is READY_FOR_EXTERNAL_REVIEW, at exactly the version and state digest the issuer signed;
- every checklist claim (cures settled, wire destination verified, hazard binder verified, escrow reconciled)
  is recomputed here and must agree; an issuer cannot vouch for something Verdict's records contradict.

The event row, the account row, two domain events and two audit entries commit in one transaction.
"""

from __future__ import annotations

import base64
from dataclasses import dataclass, field
from datetime import date, timedelta
from decimal import ROUND_HALF_UP, Decimal
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from sqlalchemy.exc import IntegrityError

from ..canonical import canonical_json, domain_hash
from ..db import Settings, all_rows, clock, dumps, insert, new_id, one
from ..errors import Conflict, Forbidden, Invalid, NotFound
from ..policy.firewall import authorize, authorize_loan
from . import audit, events
from .evaluations import calc_receipt_id
from .loans import Ctx, _latest_eval, get_version, lock_loan, state_digest, unresolved_disclosure

DOMAIN_CLOSING_CONFIRMATION = "mortgage-cp/closing-confirmation/v1"
DOMAIN_PAYMENT_SCHEDULE = "mortgage-cp/payment-schedule/v1"
EVENT_TYPE = "ClosingConfirmedExternalEvent"
EVENT_VERSION = "1.0"
SIMULATOR_ISSUER = "SYNTHETIC_SETTLEMENT_TRUST_AGENT"
CHECKLIST = ("trid_cures_settled", "wire_destination_verified", "hazard_binder_verified", "initial_escrow_reconciled")
CLOCK_SKEW = timedelta(minutes=5)


# ----------------------------------------------------------------------------- signing


def signing_payload(event: dict[str, Any]) -> bytes:
    """Domain-separated canonical JSON of the event with the signature itself removed."""
    body = {k: v for k, v in event.items()}
    body["external_attestation"] = {k: v for k, v in (event.get("external_attestation") or {}).items() if k != "signature_ed25519"}
    return DOMAIN_CLOSING_CONFIRMATION.encode("utf-8") + b"\x00" + canonical_json(body).encode("utf-8")


@dataclass
class TrustedKey:
    issuer: str
    public_key: Ed25519PublicKey
    synthetic: bool


@dataclass
class IssuerRegistry:
    """Public keys allowed to sign closing confirmations. The simulator's private key never leaves this process."""
    keys: dict[str, TrustedKey] = field(default_factory=dict)
    simulator_key_id: str | None = None
    _simulator_private: Ed25519PrivateKey | None = None

    @classmethod
    def from_settings(cls, settings: Settings) -> "IssuerRegistry":
        reg = cls()
        for key_id, issuer, public_b64 in settings.settlement_issuer_keys:
            reg.keys[key_id] = TrustedKey(issuer, Ed25519PublicKey.from_public_bytes(base64.b64decode(public_b64)), synthetic=False)
        if settings.demo_mode:
            private = Ed25519PrivateKey.generate()
            reg.simulator_key_id = f"sim-{new_id('k')}"
            reg._simulator_private = private
            reg.keys[reg.simulator_key_id] = TrustedKey(SIMULATOR_ISSUER, private.public_key(), synthetic=True)
        return reg

    def sign_as_simulator(self, event: dict[str, Any]) -> str:
        if self._simulator_private is None:
            raise Forbidden("the settlement simulator exists only in demo mode", code="SIMULATOR_UNAVAILABLE")
        return base64.b64encode(self._simulator_private.sign(signing_payload(event))).decode()

    def verify(self, event: dict[str, Any]) -> TrustedKey:
        att = event["external_attestation"]
        trusted = self.keys.get(att["key_id"])
        if trusted is None or trusted.issuer != att["issuer"]:
            raise Invalid("closing confirmation is not from a trusted issuer", code="UNTRUSTED_ISSUER",
                          details={"issuer": att["issuer"], "key_id": att["key_id"]})
        try:
            trusted.public_key.verify(base64.b64decode(att["signature_ed25519"], validate=True), signing_payload(event))
        except (InvalidSignature, ValueError) as exc:
            raise Invalid("closing confirmation signature does not verify", code="SIGNATURE_INVALID") from exc
        return trusted


# ----------------------------------------------------------------------------- Verdict's own view of boarding readiness


def _round_cents(value: Decimal) -> int:
    return int(value.quantize(Decimal(1), rounding=ROUND_HALF_UP))


def reconcile(conn, tenant_id: str, loan: dict[str, Any]) -> dict[str, Any]:
    """Recompute every checklist item from committed state. Returns the facts and the expected servicing terms."""
    snap = get_version(conn, tenant_id, loan["loan_id"], loan["current_version"])["snapshot"]
    ev = None if unresolved_disclosure(conn, tenant_id, loan["loan_id"]) else _latest_eval(conn, tenant_id, loan)
    result = (ev or {}).get("result") or {}
    findings = {f["rule_id"]: f for f in result.get("findings", [])}
    amounts = result.get("amounts") or {}
    blocking = [f["rule_id"] for f in findings.values() if f.get("blocking")]
    binder = (((snap.get("evidence") or {}).get("insurance") or {}).get("fields")) or {}
    premium = binder.get("annual_premium_minor")
    facts = {
        "trid_cures_settled": ev is not None and not blocking and not amounts.get("trid_cure_shortfall_minor"),
        "wire_destination_verified": (snap.get("payment_destination") or {}).get("verification") == "OUT_OF_BAND_VERIFIED",
        "hazard_binder_verified": (findings.get("HAZARD_INSURANCE") or {}).get("status") == "PASS"
                                   and binder.get("binder_status") == "BOUND" and not binder.get("open_exception"),
        "initial_escrow_reconciled": isinstance(premium, int) and premium > 0,
    }
    monthly_escrow = _round_cents(Decimal(premium) / 12) if facts["initial_escrow_reconciled"] else None
    return {"facts": facts, "snapshot": snap, "evaluation": ev, "monthly_escrow_minor": monthly_escrow}


def first_due_date(closing_date: str) -> date:
    """First payment is due on the first day of the second month after closing (interest is paid in arrears)."""
    d = date.fromisoformat(closing_date)
    y, m = (d.year, d.month + 2) if d.month <= 10 else (d.year + 1, d.month - 10)
    return date(y, m, 1)


def add_months(d: date, n: int) -> date:
    y, m = divmod(d.month - 1 + n, 12)
    return date(d.year + y, m + 1, 1)


# ----------------------------------------------------------------------------- simulator (demo only)


def simulate_confirmation(ctx: Ctx, registry: IssuerRegistry, loan_id: str, body: dict[str, Any]) -> dict[str, Any]:
    """The isolated external Settlement Simulator: signs a confirmation describing what it observed. It reports the
    checklist from Verdict's state; tests and demos may pass `checklist_overrides` to model a lying or mistaken issuer."""
    if not ctx.settings.demo_mode:
        raise Forbidden("the settlement simulator exists only in demo mode", code="SIMULATOR_UNAVAILABLE")
    authorize_loan(ctx.principal, "boarding.ingest", loan_id)
    with ctx.db.read() as conn:
        loan = one(conn, "SELECT * FROM loan WHERE tenant_id = :t AND loan_id = :l", t=ctx.tenant_id, l=loan_id)
        if loan is None:
            raise NotFound("loan not found")
        rec = reconcile(conn, ctx.tenant_id, loan)
        digest = state_digest(conn, ctx.tenant_id, loan_id, loan["current_version"])
    checklist = {**rec["facts"], **{k: bool(v) for k, v in (body.get("checklist_overrides") or {}).items() if k in CHECKLIST}}
    event = {
        "event_type": EVENT_TYPE, "event_version": EVENT_VERSION, "event_id": new_id("evtx"), "loan_id": loan_id,
        "final_approved_loan_version": loan["current_version"], "final_cd_state_digest": digest,
        "external_attestation": {"issuer": SIMULATOR_ISSUER, "key_id": registry.simulator_key_id, "is_synthetic_demo": True,
                                 "confirmed_at_utc": clock.iso()},
        "boarding_checklist": checklist,
        "servicing_terms": {"investor_code": "SYNTHETIC_PORTFOLIO", "borrower_timezone": body.get("borrower_timezone") or "America/New_York",
                            "monthly_escrow_cents": rec["monthly_escrow_minor"] or 0,
                            "initial_escrow_balance_cents": 2 * (rec["monthly_escrow_minor"] or 0)},
    }
    event["external_attestation"]["signature_ed25519"] = registry.sign_as_simulator(event)
    return {"event": event, "note": "Signed by the synthetic settlement simulator. It confirms nothing about real funding."}


# ----------------------------------------------------------------------------- ingestion


def _replay(conn, tenant_id: str, event_id: str, event_hash: str) -> dict[str, Any] | None:
    prior = one(conn, "SELECT * FROM external_closing_event WHERE tenant_id = :t AND event_id = :e", t=tenant_id, e=event_id)
    if prior is None:
        return None
    if prior["event_hash"] != event_hash:
        raise Conflict("event_id already used for a different confirmation", code="EVENT_ID_REUSED")
    acct = one(conn, "SELECT * FROM servicing_account WHERE tenant_id = :t AND boarding_event_id = :e", t=tenant_id, e=event_id)
    return {"event_id": event_id, "servicing_account": account_view(acct), "idempotent_replay": True, "release_allowed": False}


def ingest(ctx: Ctx, registry: IssuerRegistry, event: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    trusted = registry.verify(event)
    att = event["external_attestation"]
    if ctx.settings.demo_mode and not att["is_synthetic_demo"]:
        raise Invalid("this sandbox accepts synthetic closing confirmations only", code="NOT_SYNTHETIC")
    if trusted.synthetic and not att["is_synthetic_demo"]:
        raise Invalid("the simulator key may only sign synthetic events", code="NOT_SYNTHETIC")
    try:
        confirmed = clock.parse(att["confirmed_at_utc"])
    except ValueError as exc:
        raise Invalid("confirmed_at_utc must be an ISO-8601 UTC timestamp", code="INVALID_TIMESTAMP") from exc
    if confirmed > clock.now() + CLOCK_SKEW:
        raise Invalid("confirmed_at_utc is in the future", code="INVALID_TIMESTAMP")
    loan_id = event["loan_id"]
    authorize_loan(ctx.principal, "boarding.ingest", loan_id)
    event_hash = domain_hash(DOMAIN_CLOSING_CONFIRMATION, event)

    with ctx.db.tx() as conn:
        if replay := _replay(conn, ctx.tenant_id, event["event_id"], event_hash):
            return 200, replay
        loan = lock_loan(conn, ctx.db, ctx.tenant_id, loan_id)
        if replay := _replay(conn, ctx.tenant_id, event["event_id"], event_hash):  # delivered while this one waited for the loan
            return 200, replay
        if loan["readiness"] != "READY_FOR_EXTERNAL_REVIEW":
            raise Conflict("only a loan that is ready for external review can be boarded", code="LOAN_NOT_READY",
                           details={"readiness": loan["readiness"]})
        current_digest = state_digest(conn, ctx.tenant_id, loan_id, loan["current_version"])
        if event["final_approved_loan_version"] != loan["current_version"] or event["final_cd_state_digest"] != current_digest:
            raise Conflict("the confirmation describes a different loan state", code="STALE_STATE",
                           details={"event_version": event["final_approved_loan_version"], "current_version": loan["current_version"],
                                    "event_state_digest": event["final_cd_state_digest"], "current_state_digest": current_digest})
        if one(conn, "SELECT 1 AS x FROM servicing_account WHERE tenant_id = :t AND loan_id = :l", t=ctx.tenant_id, l=loan_id):
            raise Conflict("loan is already boarded", code="ALREADY_BOARDED")

        claims = event["boarding_checklist"]
        unconfirmed = [k for k in CHECKLIST if not claims[k]]
        if unconfirmed:
            raise Invalid("the issuer did not confirm every boarding item", code="BOARDING_CHECKLIST_INCOMPLETE",
                          details={"unconfirmed": unconfirmed})
        rec = reconcile(conn, ctx.tenant_id, loan)
        contradicted = [k for k in CHECKLIST if not rec["facts"][k]]
        terms = event["servicing_terms"]
        if rec["monthly_escrow_minor"] is not None and terms["monthly_escrow_cents"] != rec["monthly_escrow_minor"]:
            contradicted.append("monthly_escrow_cents")
        if terms["initial_escrow_balance_cents"] < 0:
            contradicted.append("initial_escrow_balance_cents")
        if contradicted:
            raise Invalid("Verdict's committed records contradict the confirmation", code="BOARDING_PARITY_FAILED",
                          details={"contradicted": contradicted, "verdict_view": rec["facts"],
                                   "expected_monthly_escrow_cents": rec["monthly_escrow_minor"]})

        terms_snap = rec["snapshot"]["loan"]
        now = clock.iso()
        try:
            insert(conn, "external_closing_event", {
                "tenant_id": ctx.tenant_id, "event_id": event["event_id"], "loan_id": loan_id, "issuer": att["issuer"], "key_id": att["key_id"],
                "is_synthetic_demo": 1 if att["is_synthetic_demo"] else 0, "final_loan_version": event["final_approved_loan_version"],
                "final_cd_state_digest": event["final_cd_state_digest"], "confirmed_at": att["confirmed_at_utc"], "event_hash": event_hash,
                "event_json": dumps(event), "signature": att["signature_ed25519"], "signature_verified": 1,
                "received_by": ctx.principal.principal_id, "received_at": now,
            })
        except IntegrityError as exc:  # another loan's delivery took this event_id while this one was running
            raise Conflict("event_id already used for a different confirmation", code="EVENT_ID_REUSED") from exc
        due = first_due_date(loan["closing_date"])
        pi = int(terms_snap["payment_minor"])
        escrow = rec["monthly_escrow_minor"] or 0
        account = {
            "tenant_id": ctx.tenant_id, "servicing_account_id": new_id("svc"), "loan_id": loan_id, "boarding_event_id": event["event_id"],
            "boarded_loan_version": loan["current_version"], "investor_code": terms["investor_code"],
            "principal_minor": int(terms_snap["principal_minor"]), "note_rate_pct": str(terms_snap["note_rate_pct"]),
            "term_months": int(terms_snap["term_months"]), "monthly_pi_minor": pi, "monthly_escrow_minor": escrow,
            "monthly_pitia_minor": pi + escrow, "escrow_balance_minor": terms["initial_escrow_balance_cents"],
            "first_due_date": due.isoformat(), "next_due_date": due.isoformat(), "days_past_due": 0,
            "borrower_timezone": terms["borrower_timezone"], "do_not_contact": 0, "active": 1, "created_at": now, "updated_at": now,
        }
        insert(conn, "servicing_account", account)
        common = {"tenant_id": ctx.tenant_id, "loan_id": loan_id, "actor_ref": ctx.principal.ref(), "correlation_id": ctx.correlation_id}
        confirmed_evt = events.emit(conn, ctx.db, event_type="boarding.closing_confirmed", loan_version=loan["current_version"],
                                    payload={"event_id": event["event_id"], "issuer": att["issuer"], "synthetic": att["is_synthetic_demo"]},
                                    **common)
        events.emit(conn, ctx.db, event_type="servicing.relationship_activated", loan_version=loan["current_version"],
                    causation_id=confirmed_evt["event_id"], payload={"servicing_account_id": account["servicing_account_id"]}, **common)
        receipt = audit.append(conn, ctx.db, event_type="boarding.closing_confirmed", input_hashes=[event_hash],
                               details={"event_id": event["event_id"], "issuer": att["issuer"], "key_id": att["key_id"],
                                        "state_digest": current_digest, "checklist": {k: True for k in CHECKLIST},
                                        "funds_moved_by_verdict": False}, **common)
        audit.append(conn, ctx.db, event_type="servicing.account_activated",
                     details={"servicing_account_id": account["servicing_account_id"], "monthly_pitia_minor": account["monthly_pitia_minor"],
                              "first_due_date": account["first_due_date"]}, **common)
    return 201, {"event_id": event["event_id"], "servicing_account": account_view(account), "audit_receipt": {
        "event_id": receipt["event_id"], "event_hash": receipt["event_hash"]}, "release_allowed": False,
        "note": "Boarding records an external confirmation. Verdict moved no funds."}


# ----------------------------------------------------------------------------- views


def account_view(a: dict[str, Any]) -> dict[str, Any]:
    keys = ("servicing_account_id", "loan_id", "boarding_event_id", "boarded_loan_version", "investor_code", "principal_minor",
            "note_rate_pct", "term_months", "monthly_pi_minor", "monthly_escrow_minor", "monthly_pitia_minor", "escrow_balance_minor",
            "first_due_date", "next_due_date", "days_past_due", "borrower_timezone", "created_at")
    return {**{k: a[k] for k in keys}, "do_not_contact": bool(a["do_not_contact"]), "active": bool(a["active"]),
            "agent_access": "read_only", "is_synthetic_demo": True}


def account_for_loan(conn, tenant_id: str, loan_id: str) -> dict[str, Any] | None:
    return one(conn, "SELECT * FROM servicing_account WHERE tenant_id = :t AND loan_id = :l", t=tenant_id, l=loan_id)


def payment_schedule(ctx: Ctx, loan_id: str, count: int) -> dict[str, Any]:
    """Deterministic amortization (Decimal, half-up to the cent) from the boarded terms. Refused before boarding."""
    authorize_loan(ctx.principal, "servicing.read", loan_id)
    with ctx.db.read() as conn:
        if one(conn, "SELECT 1 AS x FROM loan WHERE tenant_id = :t AND loan_id = :l", t=ctx.tenant_id, l=loan_id) is None:
            raise NotFound("loan not found")
        acct = account_for_loan(conn, ctx.tenant_id, loan_id)
    if acct is None:
        raise Conflict("no verified closing confirmation has boarded this loan yet", code="NOT_BOARDED")
    rate = Decimal(acct["note_rate_pct"]) / Decimal(1200)
    balance = acct["principal_minor"]
    pi, escrow, term = acct["monthly_pi_minor"], acct["monthly_escrow_minor"], acct["term_months"]
    due = date.fromisoformat(acct["first_due_date"])
    rows = []
    for n in range(1, min(count, term) + 1):
        interest = _round_cents(Decimal(balance) * rate)
        if n < term and pi <= interest:
            raise Conflict("the boarded monthly payment does not cover the first month's interest", code="PAYMENT_BELOW_INTEREST")
        principal = balance if n == term else min(pi - interest, balance)
        balance -= principal
        rows.append({"n": n, "due_date": add_months(due, n - 1).isoformat(), "principal_and_interest_minor": principal + interest,
                     "interest_minor": interest, "principal_minor": principal, "escrow_minor": escrow,
                     "total_due_minor": principal + interest + escrow, "balance_after_minor": balance})
    inputs = {"principal_minor": acct["principal_minor"], "note_rate_pct": acct["note_rate_pct"], "term_months": term,
              "monthly_pi_minor": pi, "monthly_escrow_minor": escrow, "first_due_date": acct["first_due_date"]}
    receipt = domain_hash(DOMAIN_PAYMENT_SCHEDULE, {"inputs": inputs, "rows": rows})
    return {"loan_id": loan_id, "servicing_account_id": acct["servicing_account_id"], "inputs": inputs, "rows": rows,
            "calc_receipt_id": calc_receipt_id(receipt), "method": "fixed-rate monthly amortization; interest rounded half-up to the cent; "
            "final payment absorbs the remaining balance", "is_synthetic_demo": True}


def list_accounts(ctx: Ctx) -> dict[str, Any]:
    authorize(ctx.principal, "servicing.read")
    with ctx.db.read() as conn:
        rows = all_rows(conn, "SELECT * FROM servicing_account WHERE tenant_id = :t ORDER BY created_at", t=ctx.tenant_id)
    return {"items": [account_view(r) for r in rows if ctx.principal.can_see_loan(r["loan_id"])]}
