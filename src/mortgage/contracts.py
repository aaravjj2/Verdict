"""Request contracts (Pydantic, extra fields forbidden). Money is integer minor units; rates are decimal strings."""

from __future__ import annotations

from datetime import date
from typing import Annotated, Any, Literal
from zoneinfo import available_timezones

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class ErrorEnvelope(Strict):
    code: str
    message: str
    correlation_id: str | None
    details: dict[str, Any]


class WorkspaceIdentity(Strict):
    principal_id: str
    tenant_id: str
    organization_id: str
    role: str
    display_name: str
    kind: str
    run_id: str | None
    loan_scope: list[str]
    actions: list[str]
    peer: bool
    login_subject: str | None = None


LoanReadiness = Literal["COLLECTING", "EVALUATING", "HELD", "REVIEW_READY", "READY_FOR_EXTERNAL_REVIEW", "COMPARISON_ONLY"]


class LoanSummary(Strict):
    loan_id: str
    external_ref: str
    product_type: str
    currency: str
    closing_date: str
    version: int
    readiness: LoanReadiness
    readiness_reason: str | None
    latest_evaluation_id: str | None
    allowed_actions: list[str]
    unavailable_actions: list[dict[str, Any]]
    blocking_reasons: list[dict[str, Any]]
    release_allowed: Literal[False]
    demo_mode: bool
    run_id: str
    state_digest: str | None
    # The event sequence this summary was read at: a client that paints this row and then subscribes from the
    # cursor cannot miss a commit made after the read, and cannot replay one the row already reflects.
    event_cursor: int | None = None


class AwaitedRequest(Strict):
    task_id: str
    kind: str
    role: str
    assignee_principal_id: str
    expires_at: str


class ClosingWorkflow(Strict):
    stage: str
    next_action: str | None
    actionable_by_me: bool
    next_action_for_role: str | None = None
    responsible_role: str | None = None
    missing_information: list[str] = []
    blockers: list[str] = []
    available_operations: list[str] = []
    required_version: int | None = None
    required_evaluation_id: str | None = None
    disclosure_state: str | None = None
    # State of the upload that governs the loan (newest one not refused); null when every upload was refused.
    disclosure_of_record_state: str | None = None
    disclosure_reasons: list[str] = []
    # Open, unexpired counterparty requests on the loan: who the case is waiting on, and until when.
    awaiting: list[AwaitedRequest] = []


class LoanDetail(LoanSummary):
    event_cursor: int
    snapshot_hash: str
    snapshot: dict[str, Any]
    versions: list[dict[str, Any]]
    idempotent_replay: bool | None = None
    workflow: ClosingWorkflow | None = None


class LoanPage(Strict):
    items: list[LoanSummary]
    next_cursor: str | None
    total_matching: int | None = None


class TaskAccessRevoke(Strict):
    reason: str | None = Field(default=None, max_length=200)


class TaskAccessRevocation(Strict):
    task_id: str
    principal_id: str
    state: str
    access_revoked_at: str | None = None
    revoked: bool
    already_revoked: bool
    membership_deactivated: bool = False
    sessions_revoked: int
    invitations_revoked: int
    submissions_preserved: int
    reason: str | None = None
    audit_receipt: dict[str, Any] | None = None


class ModelContract(Strict):
    run_id: str
    loan_id: str
    deadline_at: str
    steps_remaining: int
    tools: list[dict[str, Any]]
    instructions: list[str]
    invocation_path: str
    release_allowed: Literal[False] = False


class ServerRecord(BaseModel):
    model_config = ConfigDict(extra="allow", strict=True)


ArtifactState = Literal["QUARANTINED", "PARSED", "APPLIED", "EVIDENCE_ONLY", "REJECTED"]


class ArtifactReceipt(ServerRecord):
    artifact_id: str
    sha256: str
    state: ArtifactState
    job_id: str | None
    duplicate: bool


class ProcessingStatus(ServerRecord):
    state: ArtifactState
    reason: str | None


class ArtifactEvidence(ServerRecord):
    artifact_id: str
    loan_id: str
    kind: str
    mime: str
    sha256: str
    size_bytes: int
    processing: ProcessingStatus | None
    fields: list[dict[str, Any]]
    view_url: str
    view_url_expires_in_seconds: int


class SubmissionReceipt(Strict):
    submission_id: str
    task_id: str
    kind: str
    state: str
    reasons: list[str]
    submitted_by: str
    received_at: str
    fields: dict[str, Any]
    applied_to_version: int | None = None
    task_state: str
    receipt_source: Literal["SERVER_RECORD"]
    simulated_counterparty: bool


class Finding(ServerRecord):
    rule_id: str
    status: str
    blocking: bool
    summary: str
    finding_id: str | None
    state: str | None
    # The deterministic arbiter's explanation, passed through unchanged. Declared so the contract documents
    # it: rule and version applied, source values, the calculation, tolerance, remediation and evidence.
    rule_version: str | None = None
    severity: str | None = None
    amount_minor: int | None = None
    applicability: dict[str, Any] | None = None
    inputs: dict[str, Any] = {}
    intermediates: dict[str, Any] = {}
    evidence_refs: list[str] = []


class EvaluationRecord(ServerRecord):
    evaluation_id: str
    loan_id: str
    loan_version: int
    is_current: bool
    status: str
    amounts: dict[str, int | None]
    apr: dict[str, Any] | None
    findings: list[Finding]
    calc_receipt_id: str
    demo_mode: bool
    release_allowed: Literal[False]


class CorrectionPreview(ServerRecord):
    loan_id: str
    expected_version: int
    evaluation_id: str
    suggested_ops: list[dict[str, Any]]
    policy_preview: dict[str, Any] | None


class ProposalRecord(ServerRecord):
    proposal_id: str
    loan_id: str
    action_type: str
    status: str
    expected_version: int
    evaluation_id: str
    intent_hash: str
    decision: dict[str, Any] | None
    release_allowed: Literal[False]


class AuditReceipt(ServerRecord):
    event_id: str
    chain_id: str
    seq: int
    event_type: str
    event_hash: str
    prev_hash: str
    occurred_at_utc: str


class AuditVerification(ServerRecord):
    valid: bool
    checked: int
    first_bad_seq: int | None
    reason: str | None


class InvocationReceipt(ServerRecord):
    status: Literal["SUCCEEDED", "REFUSED", "DENIED", "STALE", "FAILED"]
    invocation_id: str | None = None
    tool: str | None = None
    error_code: str | None = None
    result: dict[str, Any] | None = None
    receipt_source: Literal["DOMAIN_COMMIT"] | None = None
    reconciliation: dict[str, Any] | None = None
    replayed: bool | None = None


class DecisionReceipt(ServerRecord):
    decision_id: str
    proposal_id: str
    proposal_status: str
    loan_id: str
    loan_version: int
    audit_receipt: AuditReceipt
    release_allowed: Literal[False]


class DashboardRecord(ServerRecord):
    loan_count: int
    by_readiness: dict[str, int]
    held_count: int
    review_ready_count: int
    open_blocking_finding_count: int
    total_cure_shortfall_minor: int
    has_more_loans: bool
    detail_window: dict[str, int]
    release_allowed: Literal[False]


class PortfolioPage(ServerRecord):
    items: list[dict[str, Any]]
    next_cursor: str | None
    has_more_loans: bool
    release_allowed: Literal[False]


class QueuePage(PortfolioPage):
    counts_scope: Literal["page"]
    counts: dict[str, Any]


class AuditPage(ServerRecord):
    items: list[dict[str, Any]]
    actor_names: dict[str, str]
    next_cursor: int | None
    integrity_note: str


MAX_MINOR = 999_999_999_999
DECIMAL_RATE_PATTERN = r"^[0-9]{1,3}(\.[0-9]{1,8})?$"
MinorAmount = Annotated[int, Field(ge=0, le=MAX_MINOR)]
DecimalRate = Annotated[str, Field(pattern=DECIMAL_RATE_PATTERN)]


class LoanTerms(Strict):
    closing_date: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    principal_minor: MinorAmount = Field(gt=0)
    note_rate_pct: DecimalRate
    payment_minor: MinorAmount = Field(gt=0)
    term_months: int = Field(ge=1, le=600)

    @field_validator("closing_date")
    @classmethod
    def valid_date(cls, value: str) -> str:
        return date.fromisoformat(value).isoformat()


class EstimateFee(Strict):
    fee_key: str = Field(pattern=r"^[a-z0-9_]{1,70}$")
    label: str = Field(min_length=1, max_length=100)
    section: str = Field(min_length=1, max_length=20)
    amount_minor: MinorAmount
    tolerance_category: str
    payer: str
    provider_choice: str
    finance_charge: bool


class EstimateDisclosure(Strict):
    apr_pct: DecimalRate
    finance_charge_minor: MinorAmount
    amount_financed_minor: MinorAmount


class LoanEstimate(Strict):
    revision: int = Field(ge=1, le=999)
    issued_on: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    fees: list[EstimateFee] = Field(min_length=1, max_length=80)
    disclosed: EstimateDisclosure

    @field_validator("issued_on")
    @classmethod
    def valid_date(cls, value: str) -> str:
        return date.fromisoformat(value).isoformat()


class LoanCreate(Strict):
    external_ref: str = Field(pattern=r"^SYN-[A-Z0-9-]{1,54}$")
    terms: LoanTerms
    loan_estimate: LoanEstimate | None = None
    # COMPARISON: the case only compares uploaded documents. Its terms are placeholders that nothing checks.
    purpose: Literal["CLOSING", "COMPARISON"] = "CLOSING"

    @model_validator(mode="after")
    def comparison_has_no_estimate(self) -> "LoanCreate":
        if self.purpose == "COMPARISON" and self.loan_estimate is not None:
            raise ValueError("a comparison case records no Loan Estimate; upload the document instead")
        return self


class LoanDraftUpdate(Strict):
    expected_version: int = Field(ge=1)
    terms: LoanTerms | None = None
    loan_estimate: LoanEstimate | None = None

    @model_validator(mode="after")
    def require_update(self) -> "LoanDraftUpdate":
        if self.terms is None and self.loan_estimate is None:
            raise ValueError("provide terms or a Loan Estimate to update")
        return self


class EvaluationRequest(Strict):
    expected_version: int = Field(ge=1)
    rule_pack_id: str | None = None


class ArtifactUpload(Strict):
    kind: Literal["closing_disclosure", "loan_estimate", "title_notice"]
    mime: str = Field(max_length=100)
    filename: str = Field(default="upload", max_length=200)
    content_base64: str = Field(max_length=1_400_000)


class ProposalOp(Strict):
    """One typed patch operation. Allowed ops: set_cure_credit, set_disclosed_terms, set_fee_amount
    (and set_payment_destination, which the policy firewall always blocks in the MVP)."""

    op: Literal["set_cure_credit", "set_disclosed_terms", "set_fee_amount", "set_payment_destination"]
    amount_minor: int | None = Field(default=None, description="Whole cents: 61500 is $615.00.")
    apr_pct: str | None = Field(default=None, description="Percent as text, for example \"7.1288\".")
    finance_charge_minor: int | None = Field(default=None, description="Whole cents.")
    amount_financed_minor: int | None = Field(default=None, description="Whole cents.")
    disclosure: Literal["cd"] | None = None
    fee_key: str | None = None
    source_submission_id: str | None = None
    source_field_id: str | None = None


class ProposalRequest(Strict):
    action_type: str = Field(max_length=64)
    expected_version: int = Field(ge=1)
    evaluation_id: str | None = None
    ops: list[ProposalOp] = Field(default_factory=list, max_length=20)
    reason: str = Field(default="", max_length=500)

    def as_service_body(self) -> dict[str, Any]:
        d = self.model_dump()
        d["ops"] = [{k: v for k, v in op.model_dump().items() if v is not None} for op in self.ops]
        return d


class DecisionRequest(Strict):
    decision: Literal["APPROVE", "REJECT"]
    expected_version: int = Field(ge=1)
    intent_hash: str = Field(min_length=64, max_length=64)
    reason_code: Literal["VERIFIED_CORRECTION", "EVIDENCE_INSUFFICIENT", "POLICY_CONCERN", "READY_CONFIRMED", "OTHER"] = "OTHER"
    # Optional state lock (PRD record_human_decision): the loan state_digest the approver reviewed.
    expected_state_digest: str | None = Field(default=None, pattern=r"^sha256:[0-9a-f]{64}$")


class EvidenceRequestOrigin(Strict):
    # The exact report claim a human chose; validated against the stored report before the task exists.
    run_id: str = Field(min_length=1, max_length=100)
    report_hash: str = Field(pattern=r"^[0-9a-f]{64}$")
    claim_group: Literal["observations", "conflicts"]
    claim_index: int = Field(ge=0, le=27)
    field_ids: list[str] = Field(default_factory=list, max_length=10)


class TaskRequest(Strict):
    kind: Literal["INSURANCE_BINDER", "TITLE_FEE_REVISION"]
    assignee_principal_id: str = Field(max_length=100)
    finding_id: str | None = None
    instructions: str = Field(default="", max_length=1000)
    expires_in_seconds: int = Field(default=259200, ge=60, le=1209600)
    origin: EvidenceRequestOrigin | None = None


class ScenarioChange(Strict):
    """Hypothetical changes applied to a deep copy of the committed snapshot for preview only."""
    loan_amount_minor: MinorAmount | None = Field(default=None, gt=0)
    note_rate_pct: DecimalRate | None = None
    disclosed_apr_pct: DecimalRate | None = None
    amount_financed_minor: MinorAmount | None = None
    finance_charge_minor: MinorAmount | None = None
    origination_fee_minor: MinorAmount | None = None
    lender_credit_minor: MinorAmount | None = None
    cure_credit_minor: MinorAmount | None = None


class ScenarioRequest(Strict):
    changes: ScenarioChange


class SubmissionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    fields: dict[str, Any]


class DemoRunRequest(Strict):
    run_id: str = Field(pattern=r"^[a-z0-9][a-z0-9-]{0,30}$")


class Consent(BaseModel):
    model_config = ConfigDict(extra="forbid")
    granted: bool
    statement: str = Field(default="", max_length=500)
    origins: list[str] = Field(default_factory=list, max_length=10)


class AgentRunRequest(BaseModel):
    """A human authorizes one agent run with an explicit capability list. Never carries model credentials."""

    model_config = ConfigDict(extra="forbid")
    agent_kind: Literal["closing_coordinator", "title_escrow", "hazard_insurance", "external_mcp"]
    loan_id: str | None = Field(default=None, max_length=80)
    expected_version: int | None = Field(default=None, ge=1, strict=True)
    objective: str = Field(default="", max_length=1000)
    network_name: str = Field(min_length=1, max_length=120)
    network_digest: str | None = Field(default=None, max_length=128)
    network_origin: str | None = Field(default=None, max_length=200)
    capabilities: list[str] | None = Field(default=None, max_length=30)
    consent: Consent
    inference: dict[str, str] = Field(default_factory=dict)
    max_steps: int = Field(default=24, ge=1, le=60)
    max_duration_seconds: int = Field(default=900, ge=30, le=3600)


class InvocationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    tool: str = Field(min_length=1, max_length=80)
    agent: str = Field(default="unknown", max_length=80)
    arguments: dict[str, Any] = Field(default_factory=dict)


class RunTransitionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    state: Literal["WAITING_FOR_EVIDENCE", "WAITING_FOR_HUMAN", "COMPLETED", "FAILED"]
    reason: str = Field(default="", max_length=300)


ReviewText = Annotated[str, Field(min_length=1, max_length=1200, pattern=r"\S")]
ReviewId = Annotated[str, Field(min_length=1, max_length=100)]


class EvidenceObservation(Strict):
    interpretation: ReviewText
    # What kind of claim this is, and therefore which references can support it.
    claim_type: Literal["SOURCE", "FINANCIAL", "EXECUTION", "AUDIT", "TASK", "HYPOTHESIS"] = "SOURCE"
    field_ids: list[ReviewId] = Field(default_factory=list, max_length=10)
    finding_id: ReviewId | None = None
    invocation_ids: list[ReviewId] = Field(default_factory=list, max_length=10)
    task_ids: list[ReviewId] = Field(default_factory=list, max_length=10)


class ReviewUsage(Strict):
    prompt_tokens: int | None = Field(default=None, ge=0)
    completion_tokens: int | None = Field(default=None, ge=0)
    total_tokens: int | None = Field(default=None, ge=0)


class EvidenceReviewDraft(Strict):
    assessment: ReviewText
    observations: list[EvidenceObservation] = Field(max_length=16)
    missing: list[ReviewText] = Field(max_length=12)
    conflicts: list[EvidenceObservation] = Field(max_length=12)
    actions: list[ReviewText] = Field(min_length=1, max_length=12)
    limitations: list[ReviewText] = Field(max_length=12)
    usage: ReviewUsage | None = None


class ClaimReviewRequest(Strict):
    # Advisory human review of one stored report claim; the report itself is immutable.
    report_hash: str = Field(pattern=r"^[0-9a-f]{64}$")
    claim_group: Literal["observations", "conflicts"]
    claim_index: int = Field(ge=0, le=27)
    classification: Literal["DIRECTLY_SUPPORTED", "PARTIALLY_SUPPORTED", "UNSUPPORTED", "CONTRADICTED", "UNABLE_TO_VERIFY"]
    note: str = Field(default="", max_length=1000)


class AutomationAdvanceRequest(BaseModel):
    """Advance an Offline Automation run. confirm/decline name the pending step by the digest the engine returned."""

    model_config = ConfigDict(extra="forbid")
    confirm: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}$")
    decline: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}$")


class CancelRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    reason: str = Field(default="cancelled by user", max_length=300)


# --------------------------------------------------------------------------- boarding (PRD §19)

DIGEST = r"^sha256:[0-9a-f]{64}$"


class ClosingAttestation(Strict):
    issuer: str = Field(max_length=100)
    key_id: str = Field(max_length=100)
    is_synthetic_demo: bool
    confirmed_at_utc: str = Field(max_length=40)
    signature_ed25519: str = Field(max_length=200)


class BoardingChecklist(Strict):
    trid_cures_settled: bool
    wire_destination_verified: bool
    hazard_binder_verified: bool
    initial_escrow_reconciled: bool


class ServicingTerms(Strict):
    investor_code: str = Field(max_length=40, pattern=r"^[A-Z0-9_]+$")
    borrower_timezone: str = Field(max_length=64, pattern=r"^[A-Za-z_]+(/[A-Za-z_+-]+)*$")
    monthly_escrow_cents: int = Field(ge=0)
    initial_escrow_balance_cents: int

    @field_validator("borrower_timezone")
    @classmethod
    def valid_timezone(cls, value: str) -> str:
        if value not in available_timezones():
            raise ValueError(f"unknown timezone: {value}")
        return value


class ClosingConfirmedEvent(Strict):
    """Signed by a trusted external issuer (Ed25519). Verdict never confirms funding itself."""

    event_type: Literal["ClosingConfirmedExternalEvent"]
    event_version: Literal["1.0"]
    event_id: str = Field(pattern=r"^[A-Za-z0-9_.:-]{6,80}$")
    loan_id: str = Field(max_length=100)
    final_approved_loan_version: int = Field(ge=1)
    final_cd_state_digest: str = Field(pattern=DIGEST)
    external_attestation: ClosingAttestation
    boarding_checklist: BoardingChecklist
    servicing_terms: ServicingTerms


class SimulateConfirmationRequest(Strict):
    checklist_overrides: dict[str, bool] | None = None
    borrower_timezone: str | None = Field(default=None, max_length=64)

    @field_validator("borrower_timezone")
    @classmethod
    def valid_timezone(cls, value: str | None) -> str | None:
        if value is not None and value not in available_timezones():
            raise ValueError(f"unknown timezone: {value}")
        return value


# --------------------------------------------------------------------------- inbound servicing assist (PRD §18)

HardshipType = Literal["INCOME_REDUCTION", "UNEMPLOYMENT", "MEDICAL", "DISASTER", "DIVORCE", "DEATH_OF_BORROWER", "OTHER"]
EvidenceItem = Literal["SIGNED_FORM_710", "HARDSHIP_STATEMENT", "RECENT_30_DAY_PAYSTUB", "UNEMPLOYMENT_BENEFIT_LETTER",
                       "BANK_STATEMENTS_2_MONTHS", "TAX_RETURN", "MEDICAL_DOCUMENTATION", "DISASTER_DOCUMENTATION", "OTHER_DOCUMENT"]
Pathway = Literal["FANNIE_IMMINENT_DEFAULT_REVIEW", "SHORT_TERM_FORBEARANCE_REVIEW", "REPAYMENT_PLAN_REVIEW", "PAYMENT_DEFERRAL_REVIEW",
                  "LOAN_MODIFICATION_REVIEW"]


class ConsentGrantRequest(Strict):
    channel: Literal["PHONE", "SMS", "EMAIL"]
    category: Literal["INFO", "MKTG", "RECORDING"]
    source: Literal["INBOUND_CALL", "WRITTEN", "PORTAL", "VERIFIED_CALLBACK"]
    releases_do_not_contact: bool = False


class ConsentRevokeRequest(Strict):
    method: Literal["OPT_OUT_KEYWORD", "VERBAL", "WRITTEN", "PORTAL"]
    do_not_contact: bool = False


class HardshipReportRequest(Strict):
    servicing_account_id: str = Field(max_length=100)
    consent_id: str = Field(max_length=100)
    hardship_type: HardshipType
    income_change_pct: int | None = Field(default=None, ge=0, le=100)
    reserves_band: Literal["UNDER_25K", "AT_OR_OVER_25K", "UNDECLARED"] | None = None
    evidence_items: list[EvidenceItem] = Field(default_factory=list, max_length=20)
    call_ref: str | None = Field(default=None, max_length=80, pattern=r"^[A-Za-z0-9_-]+$")
    final: bool = False


class AssistanceCaseRequest(Strict):
    hardship_report_id: str = Field(max_length=100)
    # PROACTIVE_SOLICITATION is accepted by the schema only so the policy can refuse it explicitly (POLICY_D2_1_01).
    trigger_type: Literal["BORROWER_INITIATED_INBOUND", "DELINQUENCY_EARLY_INTERVENTION", "PROACTIVE_SOLICITATION"]
    proposed_pathways: list[Pathway] = Field(default_factory=list, max_length=5)
    contact_channel: Literal["VERIFIED_CALLBACK", "PHONE", "SMS", "EMAIL", "PORTAL"]


class CaseReviewRequest(Strict):
    action: Literal["CLAIM", "CLOSE"]
    outcome_code: Literal["REFERRED_TO_LOSS_MITIGATION_UNDERWRITING", "INFORMATION_PROVIDED", "BORROWER_WITHDREW",
                          "NO_ACTION_REQUIRED"] | None = None


class CallbackRequest(Strict):
    servicing_account_id: str = Field(max_length=100)
    case_id: str | None = Field(default=None, max_length=100)
    scheduled_for_utc: str = Field(max_length=40)


class OutreachDraftRequest(Strict):
    case_id: str = Field(max_length=100)
    template_key: str = Field(max_length=60)
    channel: Literal["PHONE", "SMS", "EMAIL"]
    variables: dict[str, str] = Field(default_factory=dict, max_length=10)
