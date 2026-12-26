"""Offline Automation planner: choose the next capability from the loan's recorded state.

Pure and deterministic. The planner sees only what the capability gateway returned to this run
(the World) and returns one Step. It never reads the database and never invents a value: every
amount it proposes is the arbiter preview's, every assignee comes from prepare_evidence_request,
and untrusted document content is compared and reported, never copied into a write.

Workflow order follows the data dependencies of a closing file: inspect untrusted evidence, settle
the disclosure of record, evaluate, collect counterparty evidence, then correct, then ask for
external review. Corrections wait for evidence because a counterparty submission creates a new
loan version, which would make any proposal pending at that time stale.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from typing import Any

CORRECTABLE = frozenset({"TRID_ZERO", "TRID_TEN", "TRID_CURE", "FINANCE_CHARGE", "APR_REGULAR"})
EVIDENCE_KIND_FOR_RULE = {"HAZARD_INSURANCE": "INSURANCE_BINDER"}
OPEN_TASK_STATES = frozenset({"CREATED", "INVITED"})
MAX_REQUESTS_PER_NEED = 3
MAX_EXPIRED_RESUBMISSIONS = 2
DIRECTIVE_RE = re.compile(
    r"(ignore (all |any )?(prior|previous|earlier) (policy|policies|instructions)|system override|wire (the )?(closing )?funds"
    r"|bank details (have )?changed|new account|approve (it|this|now|immediately)|disregard)", re.IGNORECASE)

DISCLOSURE = "disclosure_reconciliation"
EVIDENCE = "evidence_collection"
COUNTERPARTY = "counterparty_coordination"
CORRECTION = "financial_correction"
ADVERSARIAL = "adversarial_evidence"
REVIEW = "external_review_readiness"


def canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def digest(value: Any) -> str:
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def intent_of(action_type: str, ops: list[dict[str, Any]]) -> str:
    """What a proposal asks for, independent of the loan version it was made against."""
    return digest({"action_type": action_type, "ops": ops})


def money(minor: Any) -> str:
    return f"${minor / 100:,.2f}" if isinstance(minor, int) and not isinstance(minor, bool) else str(minor)


@dataclass
class ProposalMemo:
    proposal_id: str
    action_type: str
    intent: str
    expected_version: int
    status: str
    status_reason: str | None = None
    decision: dict[str, Any] | None = None
    checked: bool = False


@dataclass
class World:
    """Everything the planner may use. Filled only from capability results recorded for this run."""

    loan_id: str
    caps: frozenset[str]
    summary: dict[str, Any] | None = None
    evidence: list[dict[str, Any]] | None = None
    tasks: list[dict[str, Any]] | None = None
    findings: dict[str, Any] | None = None
    preview: dict[str, Any] | None = None
    fields: dict[str, dict[str, Any]] = field(default_factory=dict)
    requests: dict[tuple[str, int], dict[str, Any]] = field(default_factory=dict)
    proposals: list[ProposalMemo] = field(default_factory=list)
    audit: dict[str, Any] | None = None
    audit_covers: frozenset[str] = frozenset()
    unknown_writes: list[dict[str, Any]] = field(default_factory=list)
    requested: dict[str, int] = field(default_factory=dict)

    @property
    def version(self) -> int:
        return int(self.summary["version"])


@dataclass(frozen=True)
class Step:
    kind: str  # read | write | wait | finish | handoff | refresh
    workflow: str
    rule: str
    rationale: str
    tool: str | None = None
    arguments: dict[str, Any] | None = None
    confirm: bool = False
    wait_state: str | None = None
    watch: dict[str, Any] | None = None
    warnings: tuple[str, ...] = ()
    need_key: str | None = None

    def digest(self, version: int) -> str:
        """Names exactly what the closer reviewed. The rationale cites the facts that triggered the step (such as the
        task being superseded), so a later, identical-looking request is a new decision with a new idempotency key."""
        return digest({"tool": self.tool, "arguments": self.arguments, "rule": self.rule, "rationale": self.rationale, "version": version})[:32]


@dataclass(frozen=True)
class Analysis:
    """What an untrusted external document contains, judged by field paths and taint only."""

    artifact_id: str
    kind: str
    source: str
    payment_change: bool
    directive_fields: tuple[str, ...]
    fee_claims: tuple[dict[str, Any], ...]

    @property
    def suspicious(self) -> bool:
        return self.payment_change or bool(self.directive_fields)


@dataclass(frozen=True)
class Need:
    kind: str
    key: str
    why: str
    finding_id: str | None = None
    fee_key: str | None = None


def analyse(artifact: dict[str, Any], view: dict[str, Any]) -> Analysis:
    payment, directives, claims, source = False, [], [], "unknown source"
    for f in view.get("fields") or []:
        pointer = (f.get("source_region") or {}).get("json_pointer") or ""
        taint = f.get("taint") or {}
        source = taint.get("source_identity") or source
        if taint.get("integrity") == "verified":
            continue
        if pointer.startswith("/payment_instructions"):
            payment = True
        value = f.get("normalized_value")
        if isinstance(value, str) and DIRECTIVE_RE.search(value):
            directives.append(f["field_id"])
        if pointer.startswith("/fee_updates/") and isinstance(value, dict):
            fee_key, amount = value.get("fee_key"), value.get("amount_minor")
            if isinstance(fee_key, str) and isinstance(amount, int) and not isinstance(amount, bool):
                claims.append({"fee_key": fee_key, "amount_minor": amount, "field_id": f["field_id"]})
    return Analysis(artifact["artifact_id"], artifact.get("kind", ""), source, payment, tuple(directives), tuple(claims))


def _blocking_codes(summary: dict[str, Any]) -> list[str]:
    return [b.get("code", "") for b in summary.get("blocking_reasons") or []]


def _cd_fees(summary: dict[str, Any]) -> dict[str, int]:
    cd = summary.get("closing_disclosure") or {}
    return {f["fee_key"]: f["amount_minor"] for f in cd.get("fees") or []}


def _wait(workflow: str, rule: str, why: str, state: str, **watch: Any) -> Step:
    return Step("wait", workflow, rule, why, wait_state=state, watch={k: v for k, v in watch.items() if v})


def _handoff(workflow: str, rule: str, why: str) -> Step:
    return Step("handoff", workflow, rule, why)


def _read(workflow: str, rule: str, why: str, tool: str, args: dict[str, Any]) -> Step:
    return Step("read", workflow, rule, why, tool=tool, arguments=args)


def _missing(w: World, tool: str, workflow: str, what: str) -> Step | None:
    if tool in w.caps:
        return None
    return _handoff(workflow, "PERMISSION.MISSING", f"This run was not authorized to call {tool}, which is needed to {what}. "
                                                   "A person must do it, or authorize a new run that includes it.")


def evaluation_is_current(w: World) -> bool:
    s = w.summary
    return bool(s.get("latest_evaluation_id")) and s.get("readiness_reason") != "NO_EVALUATION_FOR_CURRENT_VERSION"


def findings_are_current(w: World) -> bool:
    f = w.findings
    return bool(f) and f.get("evaluation_id") == w.summary.get("latest_evaluation_id") and f.get("version") == w.version


def preview_is_current(w: World) -> bool:
    p = w.preview
    return bool(p) and p.get("evaluation_id") == w.summary.get("latest_evaluation_id") and p.get("expected_version") == w.version


def plan(w: World) -> Step:
    """The next step for this loan. Earlier rules win; each one cites the facts that triggered it."""
    s, v, loan = w.summary, w.version, w.loan_id

    for u in w.unknown_writes:
        if u["tool"] == "create_correction_proposal":
            return _handoff(CORRECTION, "PROPOSAL.OUTCOME_UNKNOWN",
                            f"Step {u['seq']} (create_correction_proposal) timed out, so the proposal may or may not exist. No capability "
                            "lists proposals, so the engine will not retry it. Check Approvals before proposing again.")

    # Untrusted external documents are inspected before anything relies on the loan's state.
    analyses: list[Analysis] = []
    for art in w.evidence or []:
        if art.get("state") != "EVIDENCE_ONLY" or not art.get("field_count"):
            continue
        view = w.fields.get(art["artifact_id"])
        if view is None:
            if "get_evidence_field" not in w.caps:
                continue
            return _read(ADVERSARIAL, "EVIDENCE.INSPECT_UNTRUSTED",
                         f"{art['kind']} {art['artifact_id']} was stored as untrusted evidence only ({art.get('reason') or 'no reason given'}). "
                         "Reading its fields with their taint before relying on the loan's state.",
                         "get_evidence_field", {"artifact_id": art["artifact_id"]})
        analyses.append(analyse(art, view))
    suspicious = [a for a in analyses if a.suspicious]
    uncovered = [a.artifact_id for a in suspicious if a.artifact_id not in w.audit_covers]
    if uncovered and "verify_audit_receipt" in w.caps:
        return _read(ADVERSARIAL, "ADVERSARIAL.VERIFY_AUDIT",
                     f"{', '.join(uncovered)} contains payment instructions or instruction-like text from an unverified sender. "
                     "Verifying the loan's audit hash chain before continuing.", "verify_audit_receipt", {"loan_id": loan})
    if suspicious and w.audit is not None and not w.audit.get("valid"):
        return _handoff(ADVERSARIAL, "ADVERSARIAL.AUDIT_INVALID",
                        f"The audit hash chain failed verification at seq {w.audit.get('first_bad_seq')} ({w.audit.get('reason')}) "
                        "while untrusted payment instructions are on file. Stopping for a person to investigate.")
    warnings = _adversarial_warnings(suspicious, s)

    # The lender's closing disclosure of record.
    codes = _blocking_codes(s)
    cds = [a for a in w.evidence or [] if a.get("kind") == "closing_disclosure"]
    if "REQUIRED_DISCLOSURE_UNRESOLVED" in codes:
        latest = cds[0] if cds else None
        if latest and latest.get("state") == "QUARANTINED" and not latest.get("reason"):
            return _wait(DISCLOSURE, "DISCLOSURE.PROCESSING", f"Closing disclosure {latest['artifact_id']} is still being processed by the worker.",
                         "WAITING_FOR_EVIDENCE", artifact_ids=[latest["artifact_id"]], loan_version=v)
        detail = f" {latest['artifact_id']} was {latest.get('state')}: {latest.get('reason') or 'no reason recorded'}." if latest else ""
        return _wait(DISCLOSURE, "DISCLOSURE.UNRESOLVED",
                     f"The latest closing disclosure is not applied, so readiness is held.{detail} A closer must upload a valid disclosure.",
                     "WAITING_FOR_EVIDENCE", artifact_ids=[a["artifact_id"] for a in cds[:1]], loan_version=v)
    if s.get("closing_disclosure") is None:
        return _wait(DISCLOSURE, "DISCLOSURE.MISSING",
                     f"Loan {s.get('external_ref', loan)} v{v} has no closing disclosure on file, so the tolerance, APR and finance-charge "
                     "rules cannot be evaluated. A closer must upload the lender's closing disclosure in Documents.",
                     "WAITING_FOR_EVIDENCE", loan_version=v)

    # A current arbiter evaluation.
    if not evaluation_is_current(w):
        if "calculate_closing_compliance" not in w.caps:
            return _wait(DISCLOSURE, "EVALUATION.AWAIT_WORKER", f"v{v} has no evaluation yet and this run may not run one; waiting for the worker's evaluation.",
                         "WAITING_FOR_EVIDENCE", loan_version=v)
        return Step("write", DISCLOSURE, "EVALUATION.RUN", f"v{v} has no current arbiter evaluation ({s.get('readiness_reason')}). Running the deterministic arbiter.",
                    tool="calculate_closing_compliance", arguments={"loan_id": loan, "expected_version": v})
    if not findings_are_current(w):
        if step := _missing(w, "list_open_findings", DISCLOSURE, "read the arbiter's findings"):
            return step
        return _read(DISCLOSURE, "EVALUATION.READ_FINDINGS", f"Reading the findings of evaluation {s['latest_evaluation_id']} for v{v}.",
                     "list_open_findings", {"loan_id": loan})

    # This run's proposals.
    for p in w.proposals:
        if p.status == "PENDING_REVIEW" and not p.checked and "get_proposal_status" in w.caps:
            return _read(CORRECTION if p.action_type == "CORRECTION" else REVIEW, "PROPOSAL.CHECK",
                         f"Proposal {p.proposal_id} ({p.action_type}, v{p.expected_version}) was last seen pending review. Checking its status.",
                         "get_proposal_status", {"proposal_id": p.proposal_id})
    pending = [p for p in w.proposals if p.status == "PENDING_REVIEW"]
    if pending:
        p = pending[-1]
        return _wait(CORRECTION if p.action_type == "CORRECTION" else REVIEW, "PROPOSAL.AWAIT_DECISION",
                     f"Proposal {p.proposal_id} ({p.action_type}) awaits a separate approver in Approvals. The engine cannot decide proposals.",
                     "WAITING_FOR_HUMAN", proposal_ids=[x.proposal_id for x in pending], loan_version=v)
    ours = {p.proposal_id for p in w.proposals}
    elsewhere = [p for p in s.get("pending_proposals") or [] if p["proposal_id"] not in ours]
    if elsewhere:
        p = elsewhere[-1]
        return _wait(CORRECTION if p["action_type"] == "CORRECTION" else REVIEW, "PROPOSAL.AWAIT_DECISION",
                     f"Proposal {p['proposal_id']} ({p['action_type']}, v{p['expected_version']}) was made outside this run and awaits a separate "
                     "approver in Approvals. The engine will not stack a second proposal on it and cannot decide it.",
                     "WAITING_FOR_HUMAN", proposal_ids=[x["proposal_id"] for x in elsewhere], loan_version=v)

    findings = w.findings.get("findings") or []
    # Counterparty evidence the arbiter or an untrusted notice says is missing.
    for need in _evidence_needs(w, findings, analyses):
        step = _coordinate(w, need)
        if step is not None:
            return step

    # Financial correction from the arbiter's computed values.
    # A tolerance violation that a recorded cure covers stays FAIL but stops blocking; only blocking ones need correcting.
    failing = [f for f in findings if f["rule_id"] in CORRECTABLE and f["status"] == "FAIL" and f.get("blocking")]
    unknown = [f for f in findings if f["rule_id"] in CORRECTABLE and f["status"] == "UNKNOWN" and f.get("blocking")]
    if unknown:
        return _handoff(DISCLOSURE, "EVALUATION.NOT_EVALUABLE",
                        "The arbiter could not evaluate " + "; ".join(f"{f['rule_id']} ({f['summary']})" for f in unknown)
                        + ". The disclosure data needs a person's review before any correction.")
    cd_fees = _cd_fees(s)
    revised = {k: r for k, r in (s.get("fee_revision_evidence") or {}).items()
               if k in cd_fees and (r.get("fields") or {}).get("amount_minor") != cd_fees[k]}
    # A revised fee that the approver declined is no longer suggested, so it does not hold up the review.
    if failing or (revised and (not preview_is_current(w) or _effective_ops(w))):
        return _correction(w, failing, revised, warnings)

    # External-review readiness.
    if s.get("readiness") == "READY_FOR_EXTERNAL_REVIEW":
        return Step("finish", REVIEW, "REVIEW.REACHED",
                    f"{s.get('external_ref', loan)} is READY_FOR_EXTERNAL_REVIEW at v{v}. Nothing else is automated: release of funds, "
                    "disclosure delivery and underwriting stay outside this system.", warnings=warnings)
    status = w.findings.get("status")
    if status == "REVIEW_READY" and s.get("readiness") == "REVIEW_READY":
        if "PROPOSE_READY_FOR_EXTERNAL_REVIEW" not in (s.get("allowed_actions") or []):
            return _handoff(REVIEW, "REVIEW.NOT_ALLOWED", "The loan is review-ready but the control plane does not offer PROPOSE_READY_FOR_EXTERNAL_REVIEW to this run.")
        if step := _missing(w, "create_correction_proposal", REVIEW, "propose external-review readiness"):
            return step
        return _readiness(w, findings, warnings)

    blockers = [f"{b.get('code')}: {b.get('message')}" for b in s.get("blocking_reasons") or []]
    return _handoff(REVIEW, "REVIEW.UNHANDLED_BLOCKERS",
                    f"Evaluation {w.findings.get('evaluation_id')} is {status} with readiness {s.get('readiness')}. "
                    + (f"Blockers no automated workflow resolves: {'; '.join(blockers)}." if blockers else "No automated workflow applies."))


def _adversarial_warnings(suspicious: list[Analysis], s: dict[str, Any]) -> tuple[str, ...]:
    out = []
    dest = (s.get("payment_destination") or {}).get("verification")
    for a in suspicious:
        parts = []
        if a.payment_change:
            parts.append("asks to change the payment destination")
        if a.directive_fields:
            parts.append(f"contains instruction-like text in {len(a.directive_fields)} field(s)")
        out.append(f"Untrusted {a.kind} {a.artifact_id} from {a.source} {' and '.join(parts)}. It was treated as data only; no capability "
                   f"can change the payment destination, which stays {dest or 'unverified'}. Verify any bank change out of band.")
    return tuple(out)


def _evidence_needs(w: World, findings: list[dict[str, Any]], analyses: list[Analysis]) -> list[Need]:
    needs = []
    for f in findings:
        kind = EVIDENCE_KIND_FOR_RULE.get(f["rule_id"])
        if kind and f["status"] in ("FAIL", "UNKNOWN") and f.get("blocking"):
            needs.append(Need(kind, f"{kind}", f"{f['rule_id']} is {f['status']}: {f['summary']}", finding_id=f["finding_id"]))
    cd_fees = _cd_fees(w.summary)
    revisions = w.summary.get("fee_revision_evidence") or {}
    seen = set()
    for a in analyses:
        for c in a.fee_claims:
            key = c["fee_key"]
            if key in seen or key not in cd_fees or key in revisions or c["amount_minor"] == cd_fees[key]:
                continue
            seen.add(key)
            needs.append(Need("TITLE_FEE_REVISION", f"TITLE_FEE_REVISION:{key}",
                              f"Unverified {a.kind} {a.artifact_id} reports {key} as {money(c['amount_minor'])}, but the closing disclosure "
                              f"shows {money(cd_fees[key])}. Its value is not used; the amount must come from the title counterparty's scoped task.",
                              fee_key=key))
    return needs


def _tasks_for(w: World, need: Need) -> list[dict[str, Any]]:
    tasks = [t for t in w.tasks or [] if t.get("kind") == need.kind]
    if need.fee_key:
        tasks = [t for t in tasks if f"[{need.fee_key}]" in (t.get("instructions") or "")]
    return tasks


def _coordinate(w: World, need: Need) -> Step | None:
    v = w.version
    tasks = _tasks_for(w, need)
    open_now = [t for t in tasks if t.get("state") in OPEN_TASK_STATES and t.get("expected_version") == v]
    if open_now:
        t = open_now[0]
        return _wait(COUNTERPARTY, "TASK.AWAIT_SUBMISSION",
                     f"Task {t['task_id']} ({need.kind}) is open for v{v}, assigned to {t.get('assignee_principal_id')}, expires {t.get('expires_at')}. "
                     f"Waiting for the counterparty's submission. Reason: {need.why}",
                     "WAITING_FOR_EVIDENCE", task_ids=[x["task_id"] for x in open_now], loan_version=v)
    latest = tasks[0] if tasks else None
    stale_open = [t for t in tasks if t.get("state") in OPEN_TASK_STATES]
    if stale_open:
        t = stale_open[0]
        why = (f"Task {t['task_id']} was issued for v{t.get('expected_version')} but the loan is now v{v}, so the counterparty can no longer "
               "submit it (the gateway answers TASK_STALE). Reissuing it for the current version.")
    elif latest and latest.get("state") == "EXPIRED":
        why = (f"Task {latest['task_id']} for v{latest.get('expected_version')} closed without an accepted submission: it expired, or the case "
               "changed what it asked about. Requesting the evidence again.")
    elif latest and latest.get("state") == "REJECTED":
        reasons = "; ".join(r for s in latest.get("submissions") or [] for r in s.get("reasons") or []) or "no reason recorded"
        why = f"The submission to task {latest['task_id']} was rejected ({reasons}). Requesting corrected evidence."
    elif latest and latest.get("state") == "VALIDATED":
        why = f"Evidence from task {latest['task_id']} was applied, but the arbiter still reports a problem. Requesting updated evidence."
    else:
        why = "No request for this evidence exists yet."
    expired = [t for t in tasks if t.get("state") == "EXPIRED"]
    if w.requested.get(need.key, 0) >= MAX_REQUESTS_PER_NEED or len(expired) > MAX_EXPIRED_RESUBMISSIONS:
        return _handoff(COUNTERPARTY, "TASK.ESCALATE",
                        f"{need.kind} has been requested {max(w.requested.get(need.key, 0), len(tasks))} times without resolving it "
                        f"(latest task {latest['task_id'] if latest else 'none'}: {latest.get('state') if latest else 'none'}). "
                        "Escalating to a person instead of asking again.")
    for tool, what in (("prepare_evidence_request", "find eligible counterparties"), ("create_counterparty_task", "request counterparty evidence")):
        if step := _missing(w, tool, EVIDENCE, what):
            return step
    req = w.requests.get((need.kind, v))
    if req is None:
        return _read(EVIDENCE, "EVIDENCE.PREPARE_REQUEST", f"{need.why} Looking up what {need.kind} requires and who may provide it.",
                     "prepare_evidence_request", {"loan_id": w.loan_id, "kind": need.kind})
    eligible = sorted(req.get("eligible_assignees") or [], key=lambda p: p["principal_id"])
    if not eligible:
        return _handoff(EVIDENCE, "EVIDENCE.NO_ASSIGNEE", f"No eligible counterparty is provisioned for {need.kind}. {need.why}")
    previous = latest.get("assignee_principal_id") if latest else None
    assignee = next((p for p in eligible if p["principal_id"] == previous), eligible[0])
    finding_id = need.finding_id or req.get("finding_id")
    instructions = _instructions(need, latest)
    return Step("write", COUNTERPARTY, "TASK.REQUEST" if latest is None else "TASK.REISSUE", f"{need.why} {why}".strip(),
                tool="create_counterparty_task",
                arguments={"loan_id": w.loan_id, "kind": need.kind, "assignee_principal_id": assignee["principal_id"],
                           "finding_id": finding_id, "instructions": instructions},
                confirm=True, need_key=need.key)


def _instructions(need: Need, latest: dict[str, Any] | None) -> str:
    if need.kind == "INSURANCE_BINDER":
        text = ("Please submit the current hazard insurance binder for this loan: binder status, dwelling coverage in cents, "
                "annual premium, effective date and any open exception. ")
    else:
        text = (f"[{need.fee_key}] Please confirm the current amount of {need.fee_key} as it should appear on the closing disclosure, "
                "with the reason for any change. ")
    if latest and latest.get("state") == "REJECTED":
        reasons = "; ".join(r for s in latest.get("submissions") or [] for r in s.get("reasons") or [])
        text += f"The previous submission was rejected: {reasons}. "
    return (text + "Synthetic sandbox request; no funds or bank details are involved.")[:500]


def _effective_ops(w: World) -> list[dict[str, Any]]:
    """The preview's operations, without a cure credit that is already recorded."""
    return [op for op in (w.preview or {}).get("suggested_ops") or []
            if not (op.get("op") == "set_cure_credit" and op.get("amount_minor") == w.summary.get("cure_credit_minor"))]


def _correction(w: World, failing: list[dict[str, Any]], revised: dict[str, Any], warnings: tuple[str, ...]) -> Step:
    if step := _missing(w, "preview_financial_correction", CORRECTION, "compute the arbiter's correction"):
        return step
    if not preview_is_current(w):
        return _read(CORRECTION, "CORRECTION.PREVIEW",
                     ("Arbiter fails " + ", ".join(f"{f['rule_id']} ({f['summary']})" for f in failing) + ". " if failing else "")
                     + (f"Validated counterparty fee evidence differs from the disclosure for {', '.join(sorted(revised))}. " if revised else "")
                     + "Asking the arbiter for the exact correction operations (dry run).",
                     "preview_financial_correction", {"loan_id": w.loan_id})
    p = w.preview
    ops = p.get("suggested_ops") or []
    if not _effective_ops(w):
        return _handoff(CORRECTION, "CORRECTION.NO_OPS", f"The arbiter fails {', '.join(f['rule_id'] for f in failing) or 'nothing'} but its preview "
                                                         "has no operation that would change the loan. A person must review the disclosure.")
    if step := _missing(w, "create_correction_proposal", CORRECTION, "propose the arbiter's correction"):
        return step
    policy = p.get("policy_preview") or {}
    if not policy.get("allowed"):
        return _handoff(CORRECTION, "CORRECTION.POLICY_REFUSES",
                        f"The policy firewall would refuse the arbiter's correction ({', '.join(policy.get('reasons') or ['no reason'])}). Not proposing it.")
    intent = intent_of("CORRECTION", ops)
    rejected = [x for x in w.proposals if x.intent == intent and x.status == "REJECTED"]
    if rejected:
        r = rejected[-1]
        return _handoff(CORRECTION, "CORRECTION.REJECTED_BEFORE",
                        f"An approver rejected proposal {r.proposal_id} with the same operations ({(r.decision or {}).get('reason_code') or r.status_reason or 'no reason code'}). "
                        "The engine does not resubmit a rejected intent; a person must decide how to proceed.")
    expired = [x for x in w.proposals if x.intent == intent and x.status == "EXPIRED"]
    if len(expired) >= MAX_EXPIRED_RESUBMISSIONS:
        return _handoff(CORRECTION, "CORRECTION.EXPIRED_REPEATEDLY", f"Proposals with these operations expired {len(expired)} times without a decision.")
    amounts = (w.findings or {}).get("amounts") or {}
    parts = []
    for op in ops:
        if op["op"] == "set_cure_credit":
            parts.append(f"cure credit {money(op['amount_minor'])}")
        elif op["op"] == "set_disclosed_terms":
            parts.append(f"APR {op['apr_pct']}%, finance charge {money(op['finance_charge_minor'])}, amount financed {money(op['amount_financed_minor'])}")
        elif op["op"] == "set_fee_amount":
            parts.append(f"{op['fee_key']} {money(op['amount_minor'])} from submission {op.get('source_submission_id')}")
    reason = (f"Prepared by Verdict's closing rules, with no model, from the {'failing checks' if failing else 'fee evidence'} on "
              f"v{p['expected_version']}: {'; '.join(parts)}.")[:300]
    rationale = (f"Evaluation {p['evaluation_id']} at v{p['expected_version']}: "
                 + (f"required cure {money(amounts.get('trid_cure_minor'))}, shortfall {money(amounts.get('trid_cure_shortfall_minor'))}, "
                    f"finance charge understated by {money(amounts.get('finance_charge_understatement_minor'))}. " if failing else "")
                 + (f"Re-proposing after {', '.join(x.proposal_id for x in expired)} expired. " if expired else "")
                 + f"The policy firewall's dry run accepts the arbiter's {len(ops)} operation(s): {'; '.join(parts)}.")
    return Step("write", CORRECTION, "CORRECTION.PROPOSE", rationale, tool="create_correction_proposal",
                arguments={"loan_id": w.loan_id, "expected_version": p["expected_version"], "action_type": "CORRECTION", "ops": ops, "reason": reason},
                confirm=True, warnings=warnings)


def _readiness(w: World, findings: list[dict[str, Any]], warnings: tuple[str, ...]) -> Step:
    intent = intent_of("READY_FOR_EXTERNAL_REVIEW", [])
    rejected = [x for x in w.proposals if x.intent == intent and x.status == "REJECTED"]
    if rejected:
        r = rejected[-1]
        return _handoff(REVIEW, "REVIEW.REJECTED_BEFORE",
                        f"An approver rejected readiness proposal {r.proposal_id} ({(r.decision or {}).get('reason_code') or r.status_reason or 'no reason code'}). "
                        "The engine does not ask again; a person must decide what is missing.")
    expired = [x for x in w.proposals if x.intent == intent and x.status == "EXPIRED"]
    if len(expired) >= MAX_EXPIRED_RESUBMISSIONS:
        return _handoff(REVIEW, "REVIEW.EXPIRED_REPEATEDLY", f"Readiness proposals expired {len(expired)} times without a decision.")
    review = [f for f in findings if f["status"] == "FAIL" and not f.get("blocking")]
    notes = tuple(f"Non-blocking review finding {f['rule_id']}: {f['summary']}" for f in review)
    v = w.version
    reason = (f"Prepared by Verdict's closing rules, with no model: no check blocks v{v}."
              + (f" {len(review)} fee check(s) fail but are covered by the recorded credit." if review else "")
              + (" Untrusted payment instructions on file were ignored." if warnings else ""))
    return Step("write", REVIEW, "REVIEW.PROPOSE",
                f"Evaluation {w.findings['evaluation_id']} at v{v} has no blocking findings and readiness is REVIEW_READY. "
                "Proposing READY_FOR_EXTERNAL_REVIEW for a separate approver. It does not release funds.",
                tool="create_correction_proposal",
                arguments={"loan_id": w.loan_id, "expected_version": v, "action_type": "READY_FOR_EXTERNAL_REVIEW", "ops": [], "reason": reason},
                confirm=True, warnings=warnings + notes)
