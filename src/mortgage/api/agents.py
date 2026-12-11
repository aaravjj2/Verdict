"""Agent run and offline automation HTTP routes."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Header, Query
from fastapi.responses import JSONResponse

from .. import automation, gateway
from ..contracts import AgentRunRequest, AutomationAdvanceRequest, CancelRequest, ClaimReviewRequest, EvidenceReviewDraft, InvocationReceipt, InvocationRequest, ModelContract, RunTransitionRequest
from ..services import agents, claim_reviews, evidence_review
from ..services.loans import Ctx


def router(ctx):
    routes = APIRouter()

    @routes.get("/v1/capabilities", tags=["agents"])
    def list_capabilities(agent_kind: str | None = Query(default=None, max_length=40)) -> dict[str, Any]:
        caps = gateway.capabilities_for(agent_kind) if agent_kind else list(gateway.CAPABILITIES.values())
        return {"items": [cap.describe() for cap in caps],
                "excluded": ["arbitrary SQL", "shell", "arbitrary HTTP", "secrets", "file access", "payment initiation",
                             "proposal approval or rejection", "direct mutation of committed loan values"]}

    @routes.post("/v1/agent-runs", status_code=201, tags=["agents"])
    def create_agent_run(body: AgentRunRequest, c: Ctx = Depends(ctx)) -> JSONResponse:
        return JSONResponse(agents.create_run(c, body.model_dump()), status_code=201)

    @routes.get("/v1/agent-runs", tags=["agents"])
    def list_agent_runs(c: Ctx = Depends(ctx), loan_id: str | None = Query(default=None, max_length=80)) -> dict[str, Any]:
        return agents.list_runs(c, loan_id)

    @routes.get("/v1/agent-runs/{run_id}", tags=["agents"])
    def read_agent_run(run_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        return agents.get_run(c, run_id)

    @routes.get("/v1/agent-runs/{run_id}/report", tags=["agents"])
    def read_review_report(run_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        return evidence_review.get_report(c, run_id)

    @routes.post("/v1/agent-runs/{run_id}/report", tags=["agents"])
    def complete_review_report(run_id: str, body: EvidenceReviewDraft, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        return evidence_review.complete(c, run_id, body)

    @routes.get("/v1/agent-runs/{run_id}/claim-reviews", tags=["agents"])
    def list_claim_reviews(run_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """Advisory human support reviews for each stored report claim."""
        return claim_reviews.list_reviews(c, run_id)

    @routes.post("/v1/agent-runs/{run_id}/claim-reviews", status_code=201, tags=["agents"])
    def annotate_claim(run_id: str, body: ClaimReviewRequest, c: Ctx = Depends(ctx)) -> JSONResponse:
        return JSONResponse(claim_reviews.annotate(c, run_id, body.model_dump()), status_code=201)

    @routes.get("/v1/agent-runs/{run_id}/model-contract", tags=["agents"], response_model=ModelContract)
    def model_contract(run_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """Get approved tools and stop conditions for a provider-neutral model client."""
        return agents.model_contract(c, run_id)

    @routes.post("/v1/agent-runs/{run_id}/invocations", tags=["agents"], response_model=InvocationReceipt,
                 response_model_exclude_unset=True)
    def invoke_capability(run_id: str, body: InvocationRequest, c: Ctx = Depends(ctx),
                          idempotency_key: str | None = Header(default=None)) -> dict[str, Any]:
        return agents.invoke(c, run_id, body.model_dump(), idempotency_key)

    @routes.post("/v1/agent-runs/{run_id}/transitions", tags=["agents"])
    def transition_agent_run(run_id: str, body: RunTransitionRequest, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        return agents.transition(c, run_id, body.model_dump())

    @routes.post("/v1/agent-runs/{run_id}/cancel", tags=["agents"])
    def cancel_agent_run(run_id: str, body: CancelRequest, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        return agents.cancel(c, run_id, body.reason)

    @routes.post("/v1/agent-runs/{run_id}/automation", tags=["agents"])
    def advance_offline_automation(run_id: str, body: AutomationAdvanceRequest, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """Offline Automation: the deterministic engine advances this run through the capability gateway. No model is called."""
        return automation.advance(c, run_id, body.model_dump())

    @routes.get("/v1/agent-runs/{run_id}/automation", tags=["agents"])
    def read_offline_automation(run_id: str, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        return automation.decisions(c, run_id)

    @routes.post("/v1/agent-runs/{run_id}/automation/resume", tags=["agents"])
    def resume_offline_automation(run_id: str, body: AutomationAdvanceRequest, c: Ctx = Depends(ctx)) -> dict[str, Any]:
        """The closer who authorized an offline run continues it (or answers its pending confirmation) from any tab.
        The engine still acts only as the run's agent principal. Run credentials cannot call this route."""
        return automation.resume_as_authorizer(c, run_id, body.model_dump())

    return routes
