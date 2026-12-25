"""Create and edit a synthetic closing draft through immutable loan versions."""

from decimal import Decimal

from sqlalchemy import Connection
from sqlalchemy.exc import IntegrityError

from ..arbiter.rules import payment_problem
from ..arbiter.types import InputError, normalize_disclosure
from ..canonical import DOMAIN_REQUEST, domain_hash
from ..contracts import LoanCreate, LoanDraftUpdate
from ..db import clock, execute, new_id, one
from ..errors import Conflict, Forbidden, Invalid
from ..policy.firewall import authorize, authorize_loan
from ..policy import rule_pack as packs
from . import audit, idempotency
from .loans import DEMO_DRAFT_RUN, Ctx, create_loan, get_loan_row, get_version, latest_disclosure, loan_view, lock_loan, new_version, require_closing, snapshot_hash


def _estimate(estimate, closing_date: str):
    if estimate is None:
        return None
    if estimate.issued_on > closing_date:
        raise Invalid("Loan Estimate issue date must precede or equal the closing date", code="INVALID_ESTIMATE")
    try:
        return normalize_disclosure(estimate.model_dump())
    except InputError as exc:
        raise Invalid(str(exc), code="INVALID_ESTIMATE") from exc


def _require_rules(conn: Connection, closing_date: str) -> None:
    """A closing that no rule pack covers could never be checked, so the case is refused before it exists."""
    if packs.select_pack(conn, "FIXED_RATE_PURCHASE", closing_date) is None:
        raise Invalid(f"No rules cover a closing on {closing_date}. The earliest closing date that can be checked is "
                      f"{packs.earliest_date(conn, 'FIXED_RATE_PURCHASE')}.", code="CLOSING_DATE_UNSUPPORTED")


def _require_repaying_payment(terms) -> None:
    problem = payment_problem(terms.principal_minor, Decimal(terms.note_rate_pct), terms.payment_minor, terms.term_months)
    if problem:
        raise Invalid(problem, code="PAYMENT_DOES_NOT_REPAY")


def _response(conn: Connection, ctx: Ctx, loan_id: str) -> dict:
    return loan_view(conn, ctx.principal, get_loan_row(conn, ctx.tenant_id, loan_id), detail=True)


def create(ctx: Ctx, request: LoanCreate, key: str) -> tuple[int, dict]:
    """Create a draft. A lost unique-constraint race resolves to a replayed request or a reference
    conflict, never an unmapped server error."""
    try:
        return _create(ctx, request, key)
    except IntegrityError as exc:
        replay = idempotency.replay(ctx, key, _create_digest(request))
        if replay is not None:
            return replay
        raise Conflict("a loan with this reference already exists", code="LOAN_REF_EXISTS") from exc


def _create_digest(request: LoanCreate) -> str:
    body = request.model_dump()
    if request.purpose == "CLOSING":
        del body["purpose"]  # keeps the digest of requests stored before the field existed
    return domain_hash(DOMAIN_REQUEST, {"route": "loans.create", "body": body})


def _require_active_demo_session(conn: Connection, ctx: Ctx) -> None:
    session = one(conn, """SELECT expires_at, ended_at FROM demo_session WHERE tenant_id = :t"""
                  + ctx.db.for_update(), t=ctx.tenant_id)
    if session is None or session["ended_at"] is not None or session["expires_at"] <= clock.iso():
        raise Forbidden("demo drafts require an active isolated demo session", code="DEMO_SESSION_REQUIRED")


def _create(ctx: Ctx, request: LoanCreate, key: str) -> tuple[int, dict]:
    authorize(ctx.principal, "loan.create")
    if "*" not in ctx.principal.loan_scope:
        raise Invalid("creating a new loan requires organization-wide loan scope", code="CREATE_SCOPE_REQUIRED")
    payload = request.model_dump()
    digest = _create_digest(request)
    estimate = _estimate(request.loan_estimate, request.terms.closing_date)
    with ctx.db.tx() as conn:
        if ctx.settings.demo_mode:
            _require_active_demo_session(conn, ctx)
        prior = idempotency.lookup(conn, ctx, key, digest)
        if prior:
            return prior
        if request.purpose == "CLOSING":  # a comparison case is never checked
            _require_rules(conn, request.terms.closing_date)
            _require_repaying_payment(request.terms)
        one(conn, "SELECT tenant_id FROM tenant WHERE tenant_id = :t" + ctx.db.for_update(), t=ctx.tenant_id)
        if one(conn, "SELECT 1 FROM loan WHERE tenant_id = :t AND external_ref = :r",
               t=ctx.tenant_id, r=request.external_ref):
            raise Conflict("a loan with this reference already exists", code="LOAN_REF_EXISTS")
        loan_id = new_id("loan")
        snapshot = {
            "schema_version": 1,
            "loan": {"loan_id": loan_id, "external_ref": request.external_ref,
                     "product_type": "FIXED_RATE_PURCHASE", "currency": "USD",
                     "payment_frequency": "MONTHLY", "schedule_type": "REGULAR", **payload["terms"]},
            "disclosures": {"le": estimate, "cd": None},
            "cure_credit_minor": 0,
            "insurance_requirement": {"required": True, "minimum_coverage_basis": "PRINCIPAL"},
            "evidence": {},
        }
        create_loan(conn, ctx, snapshot, DEMO_DRAFT_RUN if ctx.settings.demo_mode else "workspace",
                    purpose=request.purpose)
        result = _response(conn, ctx, loan_id)
        idempotency.store(conn, ctx, key, "loans.create", digest, 201, result)
    return 201, result


def update(ctx: Ctx, loan_id: str, request: LoanDraftUpdate, key: str) -> tuple[int, dict]:
    """Write a new draft version. A concurrent same-key request replays; any other lost race is a conflict."""
    try:
        return _update(ctx, loan_id, request, key)
    except IntegrityError as exc:
        replay = idempotency.replay(ctx, key, domain_hash(DOMAIN_REQUEST, {
            "route": "loans.edit_draft", "loan_id": loan_id, "body": request.model_dump()}))
        if replay is not None:
            return replay
        raise Conflict("the draft changed concurrently; re-read it and retry", code="CONCURRENT_WRITE") from exc


def _update(ctx: Ctx, loan_id: str, request: LoanDraftUpdate, key: str) -> tuple[int, dict]:
    authorize_loan(ctx.principal, "loan.edit_draft", loan_id)
    digest = domain_hash(DOMAIN_REQUEST, {"route": "loans.edit_draft", "loan_id": loan_id, "body": request.model_dump()})
    with ctx.db.tx() as conn:
        if ctx.settings.demo_mode:
            _require_active_demo_session(conn, ctx)
        prior = idempotency.lookup(conn, ctx, key, digest)
        if prior:
            return prior
        row = lock_loan(conn, ctx.db, ctx.tenant_id, loan_id)
        require_closing(row)
        if ctx.settings.demo_mode and row["run_id"] != DEMO_DRAFT_RUN:
            raise Forbidden("the demo sample terms are fixed", code="DEMO_SAMPLE_FIXED")
        version = row["current_version"]
        if version != request.expected_version:
            raise Conflict("loan version changed", code="STALE_VERSION", details={"current_version": version})
        old = get_version(conn, ctx.tenant_id, loan_id, version)
        snapshot = old["snapshot"]
        if snapshot["disclosures"].get("cd") is not None or latest_disclosure(conn, ctx.tenant_id, loan_id):
            raise Conflict("draft terms are locked after a Closing Disclosure is received", code="DRAFT_LOCKED")
        if request.terms is not None:
            _require_rules(conn, request.terms.closing_date)
            _require_repaying_payment(request.terms)
            snapshot["loan"].update(request.terms.model_dump())
        closing_date = snapshot["loan"]["closing_date"]
        if request.loan_estimate is not None:
            snapshot["disclosures"]["le"] = _estimate(request.loan_estimate, closing_date)
        estimate = snapshot["disclosures"]["le"]
        if estimate and estimate.get("issued_on") and estimate["issued_on"] > closing_date:
            raise Invalid("closing date cannot precede the Loan Estimate", code="INVALID_ESTIMATE")
        updated_hash = snapshot_hash(snapshot)
        if updated_hash != old["snapshot_hash"]:
            execute(conn, "UPDATE loan SET closing_date = :d WHERE tenant_id = :t AND loan_id = :l",
                    d=closing_date, t=ctx.tenant_id, l=loan_id)
            env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="loan.draft_updated",
                               actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                               input_hashes=[old["snapshot_hash"], updated_hash],
                               details={"previous_version": version, "version": version + 1,
                                        "terms_updated": request.terms is not None, "estimate_updated": request.loan_estimate is not None})
            new_version(conn, ctx, loan_id, snapshot, cause="loan.draft_updated", causation_id=env["event_id"],
                        queue_evaluation=False)
        result = _response(conn, ctx, loan_id)
        idempotency.store(conn, ctx, key, "loans.edit_draft", digest, 200, result)
    return 200, result

