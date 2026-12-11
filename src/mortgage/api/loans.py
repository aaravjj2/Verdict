"""Loan collection, draft writes and versioned case reads."""

from fastapi import APIRouter, Depends, Header, Query
from fastapi.responses import JSONResponse

from ..contracts import LoanCreate, LoanDetail, LoanDraftUpdate, LoanPage, LoanReadiness
from ..policy.firewall import authorize, authorize_loan
from ..services import contradictions, drafts
from ..services.loans import (Ctx, decode_loan_cursor, get_loan_row, loan_filters, loan_page_data, loan_view,
                              next_loan_cursor, query_loan_page, run_loan_query)

def router(context, *, workspace: bool):
    routes = APIRouter(prefix="/v1/loans", tags=["loans"])

    @routes.get("", response_model=LoanPage, response_model_exclude_unset=True)
    def list_loans(c: Ctx = Depends(context), cursor: str | None = Query(default=None, max_length=512),
                   limit: int = Query(default=25, ge=1, le=100), q: str | None = Query(default=None, max_length=100),
                   readiness: LoanReadiness | None = None) -> dict:
        """List authorized loans. Search matches literal text in a loan ID or synthetic reference."""
        authorize(c.principal, "loan.read")
        after = decode_loan_cursor(cursor)
        where, params = loan_filters(c.principal, readiness=readiness, search=q)
        with c.db.read() as conn:
            visible = query_loan_page(conn, where, params, after=after, limit=limit + 1)
            items = [row[0] for row in loan_page_data(conn, c.principal, visible[:limit])]
            result = {"items": items, "next_cursor": next_loan_cursor(visible, limit)}
            if workspace:
                result["total_matching"] = run_loan_query(conn, f"SELECT COUNT(*) AS n FROM loan l WHERE {where}", params).one()["n"]
        return result

    @routes.get("/{loan_id}", response_model=LoanDetail, response_model_exclude_unset=True)
    def get_loan(loan_id: str, c: Ctx = Depends(context)) -> dict:
        authorize_loan(c.principal, "loan.read", loan_id)
        with c.db.read() as conn:
            return loan_view(conn, c.principal, get_loan_row(conn, c.tenant_id, loan_id), detail=True)

    @routes.post("", status_code=201, response_model=LoanDetail)
    def create_loan(body: LoanCreate, c: Ctx = Depends(context),
                    key: str = Header(alias="Idempotency-Key", min_length=1, max_length=200)) -> JSONResponse:
        """Create a persistent synthetic fixed-rate purchase loan in a workspace organization or an isolated demo session."""
        status, result = drafts.create(c, body, key)
        return JSONResponse(result, status_code=status)

    @routes.patch("/{loan_id}", response_model=LoanDetail)
    def update_draft(loan_id: str, body: LoanDraftUpdate, c: Ctx = Depends(context),
                     key: str = Header(alias="Idempotency-Key", min_length=1, max_length=200)) -> JSONResponse:
        """Write a new draft version before a Closing Disclosure has been received."""
        status, result = drafts.update(c, loan_id, body, key)
        return JSONResponse(result, status_code=status)

    @routes.get("/{loan_id}/contradictions", tags=["loans"])
    def loan_contradictions(loan_id: str, c: Ctx = Depends(context)) -> dict:
        """Deterministic cross-document conflict analysis over extracted evidence. Read-only."""
        authorize_loan(c.principal, "loan.read", loan_id)
        with c.db.read() as conn:
            return contradictions.analyze(conn, c, loan_id)

    return routes

