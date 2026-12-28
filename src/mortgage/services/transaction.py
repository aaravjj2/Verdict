"""Persistent mortgage transaction workspace for Verdict Verify.

Tracks multiple competing lender offers, document history, questions,
explanations, and discrepancy lifecycle across a consumer's mortgage
transaction. Reuses existing document provenance, versioning, financial
calculations, and audit infrastructure. No parallel backend.
"""

from __future__ import annotations

from decimal import Decimal
from typing import Any

from sqlalchemy import Connection

from ..arbiter.rules import PAYMENT_SLACK_MINOR, payment_problem
from ..db import all_rows, clock, dumps, execute, insert, loads, new_id, one
from ..errors import Invalid, NotFound
from ..policy.firewall import authorize_loan
from . import artifacts, audit, events, quotas
from .loans import Ctx, get_loan_row, lock_loan

OFFER_STATUSES = {"received", "selected", "rejected", "superseded"}
QUESTION_STATUSES = {
    "detected", "requires_review", "confirmed", "question_prepared",
    "response_received", "correction_expected", "revised_received",
    "resolved", "partially_resolved", "unresolved",
}
DISCREPANCY_TYPES = {"arithmetic", "regulatory", "fee", "rate", "amount", "other"}
DOCUMENT_KINDS = {"loan_estimate", "revised_loan_estimate", "closing_disclosure", "corrected_closing_disclosure"}
USER_ASSESSMENTS = {"accepted", "rejected", "partial", "pending"}


def _new_offer_id() -> str:
    return new_id("ofr")


def _new_document_id() -> str:
    return new_id("doc")


def _new_question_id() -> str:
    return new_id("qst")


def _new_explanation_id() -> str:
    return new_id("exp")


def _new_discrepancy_id() -> str:
    return new_id("dsc")


# --------------------------------------------------------------------------- offers


def list_offers(conn: Connection, tenant_id: str, loan_id: str) -> list[dict[str, Any]]:
    """List all mortgage offers for a loan, newest first."""
    return all_rows(conn, """
        SELECT * FROM mortgage_offer
        WHERE tenant_id = :t AND loan_id = :l
        ORDER BY received_at DESC, offer_id DESC
    """, t=tenant_id, l=loan_id)


def get_offer(conn: Connection, tenant_id: str, offer_id: str) -> dict[str, Any] | None:
    """Get a single offer by ID."""
    return one(conn, """
        SELECT * FROM mortgage_offer
        WHERE tenant_id = :t AND offer_id = :o
    """, t=tenant_id, o=offer_id)


def create_offer(
    conn: Connection,
    ctx: Ctx,
    loan_id: str,
    *,
    lender_name: str,
    external_ref: str,
    note_rate_pct: str,
    principal_minor: int,
    term_months: int,
    monthly_payment_minor: int,
    upfront_costs_minor: int = 0,
    discount_points_pct: str | None = None,
    lender_credits_minor: int = 0,
    down_payment_minor: int = 0,
    cash_required_at_closing_minor: int | None = None,
    total_interest_minor: int = 0,
    total_of_payments_minor: int = 0,
    apr_pct: str | None = None,
    source_artifact_id: str | None = None,
) -> dict[str, Any]:
    """Create a new mortgage offer for a loan."""
    authorize_loan(ctx.principal, "loan.edit_draft", loan_id)
    quotas.check(conn, ctx.settings, ctx.tenant_id, "mortgage_offer")
    loan = lock_loan(conn, ctx.db, ctx.tenant_id, loan_id)
    if source_artifact_id is not None and one(
            conn, "SELECT 1 AS x FROM artifact WHERE tenant_id = :t AND loan_id = :l AND artifact_id = :a",
            t=ctx.tenant_id, l=loan_id, a=source_artifact_id) is None:
        raise NotFound("document not found on this loan")
    problem = payment_problem(principal_minor, Decimal(note_rate_pct), monthly_payment_minor, term_months)
    if problem:
        raise Invalid(problem, code="PAYMENT_DOES_NOT_REPAY")
    # 0 means not supplied. Payments are quoted rounded, so each may be off by the same slack as the payment itself.
    if total_of_payments_minor and abs(total_of_payments_minor - monthly_payment_minor * term_months) > PAYMENT_SLACK_MINOR * term_months:
        raise Invalid("The total of payments does not match the monthly payment times the number of months.",
                      code="TOTAL_OF_PAYMENTS_MISMATCH")
    offer_id = _new_offer_id()
    now = clock.iso()
    cash_required = cash_required_at_closing_minor
    if cash_required is None:
        cash_required = down_payment_minor + upfront_costs_minor - lender_credits_minor
    insert(conn, "mortgage_offer", {
        "offer_id": offer_id,
        "tenant_id": ctx.tenant_id,
        "loan_id": loan_id,
        "lender_name": lender_name,
        "external_ref": external_ref,
        "note_rate_pct": note_rate_pct,
        "principal_minor": principal_minor,
        "term_months": term_months,
        "monthly_payment_minor": monthly_payment_minor,
        "upfront_costs_minor": upfront_costs_minor,
        "discount_points_pct": discount_points_pct,
        "lender_credits_minor": lender_credits_minor,
        "down_payment_minor": down_payment_minor,
        "cash_required_at_closing_minor": max(cash_required, 0),
        "total_interest_minor": total_interest_minor,
        "total_of_payments_minor": total_of_payments_minor,
        "apr_pct": apr_pct,
        "status": "received",
        "source_artifact_id": source_artifact_id,
        "received_at": now,
        "updated_at": now,
    })
    env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id,
                       event_type="offer.received",
                       actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                       input_hashes=[], details={"offer_id": offer_id, "lender_name": lender_name})
    events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="offer.received",
                loan_version=loan["current_version"], actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                causation_id=env["event_id"],
                payload={"offer_id": offer_id})
    return get_offer(conn, ctx.tenant_id, offer_id)


def select_offer(
    conn: Connection,
    ctx: Ctx,
    loan_id: str,
    offer_id: str,
    reason: str = "",
) -> dict[str, Any]:
    """Select one offer as the consumer's choice. Supersedes any prior selection."""
    loan = lock_loan(conn, ctx.db, ctx.tenant_id, loan_id)
    offer = get_offer(conn, ctx.tenant_id, offer_id)
    if offer is None:
        raise NotFound("offer not found")
    if offer["loan_id"] != loan_id or offer["tenant_id"] != ctx.tenant_id:
        raise Invalid("offer does not belong to this loan")

    # Supersede any existing selection
    existing = one(conn, """
        SELECT * FROM selected_offer WHERE tenant_id = :t AND loan_id = :l
    """, t=ctx.tenant_id, l=loan_id)
    if existing:
        execute(conn, """
            UPDATE mortgage_offer SET status = 'superseded', updated_at = :n
            WHERE offer_id = :o AND tenant_id = :t
        """, n=clock.iso(), o=existing["offer_id"], t=ctx.tenant_id)
        execute(conn, """
            DELETE FROM selected_offer WHERE tenant_id = :t AND loan_id = :l
        """, t=ctx.tenant_id, l=loan_id)

    # Mark selected offer
    execute(conn, """
        UPDATE mortgage_offer SET status = 'selected', updated_at = :n
        WHERE offer_id = :o AND tenant_id = :t
    """, n=clock.iso(), o=offer_id, t=ctx.tenant_id)
    insert(conn, "selected_offer", {
        "tenant_id": ctx.tenant_id,
        "loan_id": loan_id,
        "offer_id": offer_id,
        "selected_at": clock.iso(),
        "reason": reason,
    })
    env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id,
                       event_type="offer.selected",
                       actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                       input_hashes=[], details={"offer_id": offer_id, "reason": reason})
    events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="offer.selected",
                loan_version=loan["current_version"], actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                causation_id=env["event_id"],
                payload={"offer_id": offer_id})
    return get_offer(conn, ctx.tenant_id, offer_id)


# --------------------------------------------------------------------------- document history


def list_document_history(conn: Connection, tenant_id: str, loan_id: str) -> list[dict[str, Any]]:
    """List all documents in the transaction's document history."""
    return all_rows(conn, """
        SELECT * FROM document_history
        WHERE tenant_id = :t AND loan_id = :l
        ORDER BY received_at DESC, document_id DESC
    """, t=tenant_id, l=loan_id)


def add_document_to_history(
    conn: Connection,
    ctx: Ctx,
    loan_id: str,
    artifact_id: str,
    document_kind: str,
    *,
    revision: int | None = None,
    issued_on: str | None = None,
) -> dict[str, Any]:
    """Add a document to the transaction's history."""
    authorize_loan(ctx.principal, "loan.edit_draft", loan_id)
    quotas.check(conn, ctx.settings, ctx.tenant_id, "document_history")
    loan = lock_loan(conn, ctx.db, ctx.tenant_id, loan_id)
    if document_kind not in DOCUMENT_KINDS:
        raise Invalid(f"invalid document kind: {document_kind}")
    if one(conn, "SELECT 1 AS x FROM artifact WHERE tenant_id = :t AND loan_id = :l AND artifact_id = :a",
           t=ctx.tenant_id, l=loan_id, a=artifact_id) is None:
        raise NotFound("document not found on this loan")
    document_id = _new_document_id()
    now = clock.iso()
    insert(conn, "document_history", {
        "document_id": document_id,
        "tenant_id": ctx.tenant_id,
        "loan_id": loan_id,
        "artifact_id": artifact_id,
        "document_kind": document_kind,
        "revision": revision,
        "issued_on": issued_on,
        "received_at": now,
        "superseded_at": None,
    })
    env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id,
                       event_type="document.received",
                       actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                       input_hashes=[],
                       details={"document_id": document_id, "artifact_id": artifact_id,
                                "document_kind": document_kind})
    events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="document.received",
                loan_version=loan["current_version"], actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                causation_id=env["event_id"],
                payload={"document_id": document_id})
    return one(conn, "SELECT * FROM document_history WHERE document_id = :d",
               d=document_id)


# --------------------------------------------------------------------------- financial questions


def list_questions(conn: Connection, tenant_id: str, loan_id: str) -> list[dict[str, Any]]:
    """List all financial questions for a loan."""
    return all_rows(conn, """
        SELECT * FROM financial_question
        WHERE tenant_id = :t AND loan_id = :l
        ORDER BY created_at DESC, question_id DESC
    """, t=tenant_id, l=loan_id)


def get_question(conn: Connection, tenant_id: str, question_id: str) -> dict[str, Any] | None:
    """Get a single question by ID."""
    return one(conn, """
        SELECT * FROM financial_question
        WHERE tenant_id = :t AND question_id = :q
    """, t=tenant_id, q=question_id)


def create_question(
    conn: Connection,
    ctx: Ctx,
    loan_id: str,
    *,
    explanation: str,
    question_text: str,
    disputed_amount_minor: int | None = None,
    original_document_id: str | None = None,
    original_page: int | None = None,
    revised_document_id: str | None = None,
    revised_page: int | None = None,
    missing_information: str | None = None,
    status: str = "detected",
) -> dict[str, Any]:
    """Create a financial question about a discrepancy between documents."""
    if status not in QUESTION_STATUSES:
        raise Invalid(f"invalid status: {status}")
    authorize_loan(ctx.principal, "loan.edit_draft", loan_id)
    quotas.check(conn, ctx.settings, ctx.tenant_id, "financial_question")
    loan = lock_loan(conn, ctx.db, ctx.tenant_id, loan_id)
    for document_id in {original_document_id, revised_document_id} - {None}:
        if one(conn, "SELECT 1 AS x FROM document_history WHERE tenant_id = :t AND loan_id = :l AND document_id = :d",
               t=ctx.tenant_id, l=loan_id, d=document_id) is None:
            raise NotFound("document not found on this loan")
    question_id = _new_question_id()
    now = clock.iso()
    insert(conn, "financial_question", {
        "question_id": question_id,
        "tenant_id": ctx.tenant_id,
        "loan_id": loan_id,
        "disputed_amount_minor": disputed_amount_minor,
        "original_document_id": original_document_id,
        "original_page": original_page,
        "revised_document_id": revised_document_id,
        "revised_page": revised_page,
        "explanation": explanation,
        "missing_information": missing_information,
        "question_text": question_text,
        "status": status,
        "created_at": now,
        "updated_at": now,
    })
    env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id,
                       event_type="question.created",
                       actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                       input_hashes=[],
                       details={"question_id": question_id, "status": status})
    events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="question.created",
                loan_version=loan["current_version"], actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                causation_id=env["event_id"],
                payload={"question_id": question_id})
    return get_question(conn, ctx.tenant_id, question_id)


def update_question_status(
    conn: Connection,
    ctx: Ctx,
    question_id: str,
    status: str,
    *,
    loan_id: str | None = None,
) -> dict[str, Any]:
    """Update the status of a financial question."""
    q = get_question(conn, ctx.tenant_id, question_id)
    if q is None or (loan_id is not None and q["loan_id"] != loan_id):
        raise NotFound("question not found")
    if status not in QUESTION_STATUSES:
        raise Invalid(f"invalid status: {status}")
    loan = lock_loan(conn, ctx.db, ctx.tenant_id, q["loan_id"])
    q = get_question(conn, ctx.tenant_id, question_id)  # again: another change may have committed while we waited
    execute(conn, """
        UPDATE financial_question SET status = :s, updated_at = :n
        WHERE question_id = :q AND tenant_id = :t
    """, s=status, n=clock.iso(), q=question_id, t=ctx.tenant_id)
    env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=q["loan_id"],
                       event_type="question.status_changed",
                       actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                       input_hashes=[],
                       details={"question_id": question_id, "old_status": q["status"],
                                "new_status": status})
    events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=q["loan_id"],
                event_type="question.status_changed",
                loan_version=loan["current_version"], actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                causation_id=env["event_id"],
                payload={"question_id": question_id, "old_status": q["status"],
                         "new_status": status})
    return get_question(conn, ctx.tenant_id, question_id)


# --------------------------------------------------------------------------- lender explanations


def _decode_explanation(row: dict[str, Any]) -> dict[str, Any]:
    return {**row, "supporting_evidence_ids": loads(row["supporting_evidence_ids"])}


def list_explanations(
    conn: Connection,
    tenant_id: str,
    question_id: str,
    *,
    loan_id: str | None = None,
) -> list[dict[str, Any]]:
    """List all lender explanations for a question."""
    if loan_id is not None:
        q = get_question(conn, tenant_id, question_id)
        if q is None or q["loan_id"] != loan_id:
            raise NotFound("question not found")
    return [_decode_explanation(row) for row in all_rows(conn, """
        SELECT * FROM lender_explanation
        WHERE tenant_id = :t AND question_id = :q
        ORDER BY received_at DESC, explanation_id DESC
    """, t=tenant_id, q=question_id)]


def create_explanation(
    conn: Connection,
    ctx: Ctx,
    loan_id: str,
    question_id: str,
    *,
    explanation_text: str,
    supporting_evidence_ids: list[str] | None = None,
) -> dict[str, Any]:
    """Record a lender's explanation/response to a financial question."""
    authorize_loan(ctx.principal, "loan.edit_draft", loan_id)
    quotas.check(conn, ctx.settings, ctx.tenant_id, "lender_explanation")
    q = get_question(conn, ctx.tenant_id, question_id)
    if q is None or q["loan_id"] != loan_id:
        raise NotFound("question not found")
    loan = lock_loan(conn, ctx.db, ctx.tenant_id, loan_id)
    explanation_id = _new_explanation_id()
    now = clock.iso()
    insert(conn, "lender_explanation", {
        "explanation_id": explanation_id,
        "tenant_id": ctx.tenant_id,
        "loan_id": loan_id,
        "question_id": question_id,
        "explanation_text": explanation_text,
        "supporting_evidence_ids": dumps(supporting_evidence_ids or []),
        "received_at": now,
        "user_assessment": None,
        "assessed_at": None,
    })
    env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id,
                       event_type="explanation.received",
                       actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                       input_hashes=[],
                       details={"explanation_id": explanation_id, "question_id": question_id})
    events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id,
                event_type="explanation.received",
                loan_version=loan["current_version"], actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                causation_id=env["event_id"],
                payload={"explanation_id": explanation_id})
    return _decode_explanation(one(conn, "SELECT * FROM lender_explanation WHERE explanation_id = :e",
                                   e=explanation_id))


def assess_explanation(
    conn: Connection,
    ctx: Ctx,
    explanation_id: str,
    assessment: str,
    *,
    loan_id: str | None = None,
) -> dict[str, Any]:
    """Record the user's assessment of a lender explanation."""
    exp = one(conn, "SELECT * FROM lender_explanation WHERE tenant_id = :t AND explanation_id = :e",
              t=ctx.tenant_id, e=explanation_id)
    if exp is None or (loan_id is not None and exp["loan_id"] != loan_id):
        raise NotFound("explanation not found")
    if assessment not in USER_ASSESSMENTS:
        raise Invalid(f"invalid assessment: {assessment}")
    loan = lock_loan(conn, ctx.db, ctx.tenant_id, exp["loan_id"])
    old = one(conn, "SELECT user_assessment FROM lender_explanation WHERE tenant_id = :t AND explanation_id = :e",
              t=ctx.tenant_id, e=explanation_id)["user_assessment"]
    execute(conn, """
        UPDATE lender_explanation SET user_assessment = :a, assessed_at = :n
        WHERE explanation_id = :e AND tenant_id = :t
    """, a=assessment, n=clock.iso(), e=explanation_id, t=ctx.tenant_id)
    env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=exp["loan_id"],
                       event_type="explanation.assessed",
                       actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                       input_hashes=[],
                       details={"explanation_id": explanation_id, "question_id": exp["question_id"],
                                "old_assessment": old, "new_assessment": assessment})
    events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=exp["loan_id"], event_type="explanation.assessed",
                loan_version=loan["current_version"], actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                causation_id=env["event_id"],
                payload={"explanation_id": explanation_id})
    return _decode_explanation(one(conn, "SELECT * FROM lender_explanation WHERE tenant_id = :t AND explanation_id = :e",
                                   t=ctx.tenant_id, e=explanation_id))


# --------------------------------------------------------------------------- discrepancy links


def list_discrepancies(conn: Connection, tenant_id: str, loan_id: str) -> list[dict[str, Any]]:
    """List all discrepancy links for a loan."""
    return all_rows(conn, """
        SELECT * FROM discrepancy_link
        WHERE tenant_id = :t AND loan_id = :l
        ORDER BY created_at DESC, discrepancy_id DESC
    """, t=tenant_id, l=loan_id)


def create_discrepancy_link(
    conn: Connection,
    ctx: Ctx,
    loan_id: str,
    question_id: str,
    field_id: str,
    artifact_id: str,
    *,
    original_value: str | None = None,
    revised_value: str | None = None,
    difference_minor: int | None = None,
    discrepancy_type: str = "other",
) -> dict[str, Any]:
    """Link a discrepancy to a specific field evidence entry."""
    if discrepancy_type not in DISCREPANCY_TYPES:
        raise Invalid(f"invalid discrepancy type: {discrepancy_type}")
    authorize_loan(ctx.principal, "loan.edit_draft", loan_id)
    quotas.check(conn, ctx.settings, ctx.tenant_id, "discrepancy_link")
    # Before the insert and the audit chain: two links at once would each hold what the other's event needs.
    loan = lock_loan(conn, ctx.db, ctx.tenant_id, loan_id)
    scope = one(conn, """
        SELECT f.sensitivity FROM field_evidence f
        JOIN artifact a ON a.tenant_id = f.tenant_id AND a.artifact_id = f.artifact_id
        JOIN financial_question q ON q.tenant_id = a.tenant_id AND q.loan_id = a.loan_id
        WHERE a.tenant_id = :t AND a.loan_id = :l AND a.artifact_id = :a
          AND f.field_id = :f AND q.question_id = :q
    """, t=ctx.tenant_id, l=loan_id, a=artifact_id, f=field_id, q=question_id)
    if scope is None or scope["sensitivity"] in ("restricted", "npi"):
        raise NotFound("question or source field not found for this case")
    discrepancy_id = _new_discrepancy_id()
    now = clock.iso()
    insert(conn, "discrepancy_link", {
        "discrepancy_id": discrepancy_id,
        "tenant_id": ctx.tenant_id,
        "loan_id": loan_id,
        "question_id": question_id,
        "field_id": field_id,
        "artifact_id": artifact_id,
        "original_value": original_value,
        "revised_value": revised_value,
        "difference_minor": difference_minor,
        "discrepancy_type": discrepancy_type,
        "created_at": now,
        "updated_at": now,
    })
    env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id,
                       event_type="discrepancy.linked",
                       actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                       input_hashes=[],
                       details={"discrepancy_id": discrepancy_id, "question_id": question_id,
                                "field_id": field_id, "discrepancy_type": discrepancy_type})
    events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id,
                event_type="discrepancy.linked", loan_version=loan["current_version"],
                actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                causation_id=env["event_id"],
                payload={"discrepancy_id": discrepancy_id})
    return one(conn, "SELECT * FROM discrepancy_link WHERE discrepancy_id = :d",
               d=discrepancy_id)


# --------------------------------------------------------------------------- financial outcome tracking


def _server_computes(conn: Connection, tenant_id: str, loan_id: str, d: dict[str, Any]) -> bool:
    """Whether the server's own comparison of stored documents yields this difference.

    The linked field is the revised side; the original is on a document received no later. A typed
    type or number proves nothing, so anything else stays an alleged difference.
    """
    linked = one(conn, """
        SELECT f.json_pointer, a.received_at FROM field_evidence f
        JOIN artifact a ON a.tenant_id = f.tenant_id AND a.artifact_id = f.artifact_id
        WHERE f.tenant_id = :t AND a.loan_id = :l AND f.artifact_id = :a AND f.field_id = :f
    """, t=tenant_id, l=loan_id, a=d["artifact_id"], f=d["field_id"])
    if linked is None or not linked["json_pointer"].endswith("_minor"):
        return False

    def fields(artifact_id: str) -> list[dict[str, Any]]:
        return all_rows(conn, """
            SELECT artifact_id, json_pointer, normalized_value_json, extraction_status FROM field_evidence
            WHERE tenant_id = :t AND artifact_id = :a AND sensitivity IN ('public', 'internal')
        """, t=tenant_id, a=artifact_id)

    revised = fields(d["artifact_id"])
    earlier = all_rows(conn, """
        SELECT artifact_id FROM artifact
        WHERE tenant_id = :t AND loan_id = :l AND artifact_id <> :a AND received_at <= :r
    """, t=tenant_id, l=loan_id, a=d["artifact_id"], r=linked["received_at"])
    for other in earlier:
        for change in artifacts.compare_fields(fields(other["artifact_id"]), revised)[2]:
            before, after = change["before"], change["after"]
            if (change["json_pointer"] == linked["json_pointer"] and type(before) is int and type(after) is int
                    and {change["before_status"], change["after_status"]} <= {"extracted", "confirmed"}
                    and (d["original_value"], d["revised_value"], d["difference_minor"])
                    == (str(before), str(after), after - before)):
                return True
    return False


def _cash_to_close_evidence(conn: Connection, tenant_id: str, loan_id: str, *, estimate: bool) -> tuple[int | None, dict | None]:
    kind = "loan_estimate" if estimate else "closing_disclosure"
    pointer = "/estimated_cash_to_close_minor" if estimate else "/cash_to_close_minor"
    order = "ASC" if estimate else "DESC"
    # Choose the document before reading its fields so an unavailable amount cannot fall back to another revision.
    artifact = one(conn, f"""
        SELECT a.artifact_id, a.received_at FROM artifact a
        JOIN artifact_processing p ON p.tenant_id = a.tenant_id AND p.artifact_id = a.artifact_id
        WHERE a.tenant_id = :t AND a.loan_id = :l AND a.kind = :k AND p.state IN ('APPLIED', 'EVIDENCE_ONLY')
        ORDER BY a.received_at {order}, a.artifact_id {order} LIMIT 1
    """, t=tenant_id, l=loan_id, k=kind)
    if artifact is None:
        return None, None
    rows = all_rows(conn, """
        SELECT field_id, json_pointer, page, extraction_status, review_status, normalized_value_json
        FROM field_evidence
        WHERE tenant_id = :t AND artifact_id = :a
        AND sensitivity IN ('public', 'internal') AND json_pointer IN (:flat, :legacy)
    """, t=tenant_id, a=artifact["artifact_id"], flat=pointer, legacy=f"/{kind}/cash_to_close_minor")
    if len(rows) != 1 or rows[0]["extraction_status"] not in {"extracted", "confirmed"}:
        return None, None
    field = rows[0]
    value = loads(field.pop("normalized_value_json"))
    if type(value) is not int or abs(value) >= 2**53:
        return None, None
    return value, {**artifact, **field}


def get_financial_outcome(conn: Connection, tenant_id: str, loan_id: str, *, can_read_evidence: bool) -> dict[str, Any]:
    """Compute the financial outcome summary for a transaction.

    Combines data from the selected offer, document history, and discrepancy
    links to produce an outcome picture: initial vs latest cash to close,
    confirmed corrections, and unresolved differences.

    Preserves source documents distinct from normalized financial records.
    Does not treat uncertain differences as confirmed corrections.
    """
    offer_row = one(conn, """
        SELECT * FROM selected_offer WHERE tenant_id = :t AND loan_id = :l
    """, t=tenant_id, l=loan_id)
    selected = get_offer(conn, tenant_id, offer_row["offer_id"]) if offer_row else None

    docs = list_document_history(conn, tenant_id, loan_id)
    questions = list_questions(conn, tenant_id, loan_id)
    discrepancies = list_discrepancies(conn, tenant_id, loan_id)

    initial_cash, initial_source = latest_cash, latest_source = None, None
    if can_read_evidence:
        initial_cash, initial_source = _cash_to_close_evidence(conn, tenant_id, loan_id, estimate=True)
        latest_cash, latest_source = _cash_to_close_evidence(conn, tenant_id, loan_id, estimate=False)
    cash_change = latest_cash - initial_cash if latest_cash is not None and initial_cash is not None else None

    # Only a computed difference is confirmed; an alleged one is not. Count each field once.
    confirmed_diffs = list({d["field_id"]: d for d in reversed(discrepancies)
                            if d["difference_minor"] is not None and d["discrepancy_type"] == "arithmetic"
                            and _server_computes(conn, tenant_id, loan_id, d)}.values())

    # Count unresolved questions (not yet resolved by the counterparty)
    unresolved = [q for q in questions if q["status"] in ("detected", "requires_review",
                                                          "question_prepared", "correction_expected",
                                                          "unresolved", "partially_resolved")]

    return {
        "loan_id": loan_id,
        "selected_offer": selected,
        "document_history": docs,
        "questions": questions,
        "discrepancies": discrepancies,
        "initial_cash_to_close_minor": initial_cash,
        "latest_cash_to_close_minor": latest_cash,
        "cash_to_close_change_minor": cash_change if cash_change is not None and abs(cash_change) < 2**53 else None,
        "cash_to_close_sources": {"initial": initial_source, "latest": latest_source},
        "unresolved_questions": len(unresolved),
        "confirmed_differences": len(confirmed_diffs),
        "total_discrepancy_amount_minor": sum(
            d["difference_minor"] or 0 for d in confirmed_diffs
        ),
    }


# --------------------------------------------------------------------------- lender-question report


def generate_lender_question_report(
    conn: Connection,
    tenant_id: str,
    loan_id: str,
    *,
    can_read_evidence: bool,
) -> dict[str, Any]:
    """Generate a structured lender-question report for unresolved discrepancies.

    Returns a report with:
    - Exact disputed amount
    - Original document and page
    - Revised document and page
    - Explanation of the difference
    - Missing supporting information
    - Specific question requiring a response

    Suitable for copy or export; does not contact the lender.
    """
    questions = list_questions(conn, tenant_id, loan_id)
    docs = {d["document_id"]: d for d in list_document_history(conn, tenant_id, loan_id)}
    discrepancies = list_discrepancies(conn, tenant_id, loan_id)
    disc_by_question = {}
    for d in discrepancies:
        disc_by_question.setdefault(d["question_id"], []).append(d)

    report_items = []
    for q in questions:
        if q["status"] not in ("detected", "requires_review", "confirmed",
                                "question_prepared", "response_received",
                                "correction_expected", "unresolved",
                                "partially_resolved"):
            continue

        disc_links = disc_by_question.get(q["question_id"], [])
        orig_doc = docs.get(q["original_document_id"]) if q["original_document_id"] else None
        rev_doc = docs.get(q["revised_document_id"]) if q["revised_document_id"] else None

        field_details = []
        for d in disc_links:
            field = one(conn, """
                SELECT * FROM field_evidence
                WHERE field_id = :f AND tenant_id = :t AND sensitivity IN ('public', 'internal')
            """, f=d["field_id"], t=tenant_id) if can_read_evidence else None
            field_details.append({
                "field_id": d["field_id"],
                "json_pointer": field["json_pointer"] if field else None,
                "raw_text": field["raw_text"] if field else None,
                "normalized_value": loads(field["normalized_value_json"]) if field else None,
                "page": field["page"] if field else None,
                "original_value": d["original_value"],
                "revised_value": d["revised_value"],
                "difference_minor": d["difference_minor"],
                "discrepancy_type": d["discrepancy_type"],
            })

        report_items.append({
            "question_id": q["question_id"],
            "status": q["status"],
            "question_text": q["question_text"],
            "explanation": q["explanation"],
            "disputed_amount_minor": q["disputed_amount_minor"],
            "missing_information": q["missing_information"],
            "original_document": {
                "document_id": q["original_document_id"],
                "document_kind": orig_doc["document_kind"] if orig_doc else None,
                "received_at": orig_doc["received_at"] if orig_doc else None,
                "page": q["original_page"],
            },
            "revised_document": {
                "document_id": q["revised_document_id"],
                "document_kind": rev_doc["document_kind"] if rev_doc else None,
                "received_at": rev_doc["received_at"] if rev_doc else None,
                "page": q["revised_page"],
            },
            "field_details": field_details,
        })

    return {
        "loan_id": loan_id,
        "report_generated_at": clock.iso(),
        "total_questions": len(report_items),
        "questions": report_items,
        "export_note": (
            "This report is for the consumer's records. It does not contact "
            "the lender. Copy or export the contents to share with your lender "
            "through your preferred channel."
        ),
    }
