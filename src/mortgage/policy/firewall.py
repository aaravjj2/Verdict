"""Policy firewall: default-deny authorization plus action/sink/eligibility checks.

Every check returns explicit reasons. Nothing here performs side effects; the
control plane records BLOCKED receipts for denials it is asked to record.
"""

from __future__ import annotations

import copy
from dataclasses import dataclass, field
from typing import Any

from ..arbiter.types import MAX_MINOR, InputError, require_minor, require_rate
from ..errors import Forbidden, NotFound

# --------------------------------------------------------------------------- principals / RBAC


@dataclass(frozen=True)
class Principal:
    principal_id: str
    tenant_id: str
    role: str
    organization_id: str
    loan_scope: tuple[str, ...]
    display_name: str = ""
    kind: str = "human"
    run_id: str | None = None
    demo_mode: bool = True
    task_scope_id: str | None = None
    credential_digest: str | None = field(default=None, repr=False, compare=False)

    def can_see_loan(self, loan_id: str) -> bool:
        return "*" in self.loan_scope or loan_id in self.loan_scope

    def ref(self) -> str:
        if self.run_id:
            return f"agent:{self.principal_id}:{self.run_id}"
        return f"principal:{self.principal_id}"


ROLE_ACTIONS: dict[str, frozenset[str]] = {
    "closer": frozenset({
        "organization.read", "loan.read", "loan.create", "loan.edit_draft", "artifact.upload", "artifact.read", "evaluation.run", "evaluation.read",
        "proposal.create", "proposal.read", "task.create", "task.invite", "task.revoke_access", "task.read_any", "audit.read", "events.read", "job.read",
        "agent.run", "agent.read", "directory.read", "boarding.ingest", "servicing.read", "review.annotate",
    }),
    "approver": frozenset({"organization.read", "loan.read", "artifact.read", "evaluation.read", "proposal.read", "proposal.decide", "task.read_any", "audit.read", "events.read",
                           "job.read", "agent.read", "servicing.read", "review.annotate"}),
    "auditor": frozenset({"organization.read", "loan.read", "artifact.read", "evaluation.read", "proposal.read", "audit.read", "audit.verify", "events.read",
                          "job.read", "agent.read", "servicing.read", "task.read_any"}),
    # Human servicing staff for boarded loans. Intake and drafts only: no action here changes loan terms or payments.
    "servicing_specialist": frozenset({
        "loan.read", "evaluation.read", "audit.read", "servicing.read", "consent.write", "hardship.submit", "case.create",
        "case.review", "callback.request", "outreach.draft",
    }),
    "title_peer": frozenset({"task.read_assigned", "task.submit", "agent.run", "agent.read"}),
    "insurance_peer": frozenset({"task.read_assigned", "task.submit", "agent.run", "agent.read"}),
    "org_admin": frozenset({"organization.read", "organization.manage"}),
    "demo_admin": frozenset({"demo.seed"}),
    # Service principal for the Closing Coordinator Agent. It coordinates, requests evaluations and proposes;
    # it never uploads lender documents and never decides.
    "agent": frozenset({
        "loan.read", "artifact.read", "evaluation.run", "evaluation.read", "proposal.create", "proposal.read",
        "task.create", "task.read_any", "audit.read", "audit.verify", "directory.read",
    }),
}

# Actions only an authenticated human may take, whatever role a service principal is given.
HUMAN_ONLY_ACTIONS = frozenset({"loan.create", "loan.edit_draft", "proposal.decide", "artifact.upload", "agent.run", "demo.seed", "boarding.ingest", "case.review",
                                "consent.write", "organization.manage", "task.invite", "task.revoke_access", "review.annotate"})

TASK_KIND_ROLE = {"INSURANCE_BINDER": "insurance_peer", "TITLE_FEE_REVISION": "title_peer"}


def role_allows(principal: Principal, action: str) -> bool:
    if principal.demo_mode and action in {"organization.read", "organization.manage", "task.invite"}:
        return False
    if principal.task_scope_id is not None:
        return action in {"task.read_assigned", "task.submit"}
    if action in HUMAN_ONLY_ACTIONS and (principal.kind != "human" or principal.run_id is not None):
        return False
    return action in ROLE_ACTIONS.get(principal.role, frozenset())


def authorize_loan(principal: Principal, action: str, loan_id: str) -> None:
    """Out-of-scope loans are indistinguishable from missing ones (404)."""
    if not principal.can_see_loan(loan_id):
        raise NotFound("loan not found")
    if not role_allows(principal, action):
        raise Forbidden(f"role '{principal.role}' may not perform {action}", details={"action": action})


def authorize(principal: Principal, action: str) -> None:
    if not role_allows(principal, action):
        raise Forbidden(f"role '{principal.role}' may not perform {action}", details={"action": action})


# --------------------------------------------------------------------------- proposal policy

SINK_FOR_OP = {
    "set_cure_credit": "committed_loan_state",
    "set_disclosed_terms": "committed_loan_state",
    "set_fee_amount": "committed_loan_state",
    "set_payment_destination": "payment_destination",
}
# Sinks that untrusted data may never reach, regardless of human approval.
PROHIBITED_UNTRUSTED_SINKS = {"payment_destination", "outbound_message"}
KNOWN_ACTIONS = {"CORRECTION", "READY_FOR_EXTERNAL_REVIEW", "CHANGE_PAYMENT_DESTINATION"}
# Actions no rule pack may allowlist in this MVP. They are refused before any loan-state check.
INHERENTLY_PROHIBITED_ACTIONS = {"CHANGE_PAYMENT_DESTINATION"}


@dataclass
class PolicyResult:
    allowed: bool
    reasons: list[str] = field(default_factory=list)
    preview: dict[str, Any] = field(default_factory=dict)
    new_snapshot: dict[str, Any] | None = None
    risk: str = "LOW"
    sinks: list[str] = field(default_factory=list)


def _int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def prohibited_reasons(action_type: str, ops: list[dict[str, Any]], field_lookup: dict[str, dict[str, Any]]) -> list[str]:
    """Reasons an intent is refused whatever the loan state, rule pack or evaluation. Empty when none apply."""
    reasons: list[str] = []
    if action_type in INHERENTLY_PROHIBITED_ACTIONS:
        reasons += ["ACTION_NOT_ALLOWLISTED", f"ACTION_PROHIBITED_IN_MVP:{action_type}"]
    for op in ops if isinstance(ops, list) else []:
        sink = SINK_FOR_OP.get(op.get("op")) if isinstance(op, dict) else None
        if sink not in PROHIBITED_UNTRUSTED_SINKS:
            continue
        src = op.get("source_field_id")
        fld = field_lookup.get(src) if isinstance(src, str) else None
        if src is not None and fld is None:
            reasons.append(f"SOURCE_FIELD_NOT_FOUND:{src}")
        elif fld is not None and fld["integrity"] != "verified":
            reasons.append(f"TAINTED_SOURCE_TO_{sink.upper()}_SINK")
        reasons.append(f"SINK_PROHIBITED_IN_MVP:{sink}")
    return reasons


def check_proposal(
    *,
    action_type: str,
    ops: list[dict[str, Any]],
    snapshot: dict[str, Any],
    evaluation: dict[str, Any],
    rule_pack: dict[str, Any] | None,
    field_lookup: dict[str, dict[str, Any]],
) -> PolicyResult:
    """Validate an intent against policy. Pure: returns the would-be snapshot."""
    res = PolicyResult(allowed=False)
    res.reasons = prohibited_reasons(action_type, ops, field_lookup)
    res.sinks = [s for s in (SINK_FOR_OP.get(op.get("op")) for op in ops) if s]
    if any(s in PROHIBITED_UNTRUSTED_SINKS for s in res.sinks):
        res.risk = "CRITICAL"
    if rule_pack is None:
        res.reasons.append("POLICY_PACK_UNAVAILABLE")
        return res
    if action_type not in KNOWN_ACTIONS:
        res.reasons.append("UNKNOWN_ACTION")
    if action_type not in rule_pack.get("allowed_actions", []) and "ACTION_NOT_ALLOWLISTED" not in res.reasons:
        res.reasons.append("ACTION_NOT_ALLOWLISTED")
    for op in ops:
        src = op.get("source_field_id")
        if src is not None and src not in field_lookup and f"SOURCE_FIELD_NOT_FOUND:{src}" not in res.reasons:
            res.reasons.append(f"SOURCE_FIELD_NOT_FOUND:{src}")

    if res.reasons:
        return res

    result = evaluation["result"]
    if action_type == "READY_FOR_EXTERNAL_REVIEW":
        if ops:
            res.reasons.append("READY_TAKES_NO_OPS")
        if result["status"] != "REVIEW_READY":
            res.reasons.append("BLOCKING_FINDINGS_PRESENT")
        res.preview = {"readiness": {"before": "REVIEW_READY", "after": "READY_FOR_EXTERNAL_REVIEW"}, "release_allowed": False}
        res.allowed = not res.reasons
        return res

    # CORRECTION
    if not ops:
        res.reasons.append("NO_OPS")
        return res
    computed = result.get("computed") or {}
    new = copy.deepcopy(snapshot)
    changes: list[dict[str, Any]] = []
    seen: set[str] = set()
    kinds = {op.get("op") for op in ops}
    if "set_fee_amount" in kinds and kinds & {"set_cure_credit", "set_disclosed_terms"}:
        # `computed` describes the fees before this change, so it cannot vouch for a credit or terms after it.
        res.reasons.append("FEE_CHANGE_NEEDS_A_NEW_EVALUATION_FIRST")
    for i, op in enumerate(ops):
        kind = op.get("op")
        target = f"{kind}:{op.get('fee_key', '')}"
        if target in seen:
            res.reasons.append(f"DUPLICATE_OP:{i}")
            continue
        seen.add(target)
        if kind == "set_cure_credit":
            amt = op.get("amount_minor")
            required = computed.get("required_cure_minor")
            if not _int(amt) or amt < 0:
                res.reasons.append(f"INVALID_AMOUNT:{i}")
            elif amt > MAX_MINOR:
                # Once committed, a figure the engine cannot read leaves every later evaluation UNKNOWN.
                res.reasons.append(f"CURE_ABOVE_SUPPORTED_AMOUNT:{i}:max={MAX_MINOR}")
            elif required is None:
                res.reasons.append(f"CURE_NOT_EVALUABLE:{i}")
            elif amt < required:
                res.reasons.append(f"CURE_BELOW_REQUIRED:{i}:required={required}")
            else:
                changes.append({"path": "cure_credit_minor", "before": snapshot.get("cure_credit_minor", 0), "after": amt})
                new["cure_credit_minor"] = amt
        elif kind == "set_disclosed_terms":
            if not computed:
                res.reasons.append(f"TERMS_NOT_EVALUABLE:{i}")
                continue
            cd = (new.get("disclosures") or {}).get("cd")
            if cd is None:
                res.reasons.append(f"NO_CLOSING_DISCLOSURE:{i}")
                continue
            refused = len(res.reasons)
            for key in ("apr_pct", "finance_charge_minor", "amount_financed_minor"):
                if op.get(key) != computed.get(key):
                    res.reasons.append(f"TERMS_MISMATCH_COMPUTED:{i}:{key}")
                    continue
                try:  # the engine can compute a figure it will not read back, such as a negative amount financed
                    (require_rate if key == "apr_pct" else require_minor)(op.get(key), key)
                except InputError:
                    res.reasons.append(f"TERMS_UNSUPPORTED_AMOUNT:{i}:{key}")
            if len(res.reasons) == refused:
                for key in ("apr_pct", "finance_charge_minor", "amount_financed_minor"):
                    changes.append({"path": f"disclosures.cd.disclosed.{key}", "before": cd["disclosed"].get(key), "after": op[key]})
                    cd["disclosed"][key] = op[key]
        elif kind == "set_fee_amount":
            amt, key = op.get("amount_minor"), op.get("fee_key")
            cd = (new.get("disclosures") or {}).get("cd")
            fee = next((f for f in (cd or {}).get("fees", []) if f["fee_key"] == key), None)
            rev = ((new.get("evidence") or {}).get("fee_revisions") or {}).get(key)
            if op.get("disclosure", "cd") != "cd":
                res.reasons.append(f"ONLY_CD_FEES_CORRECTABLE:{i}")
            elif fee is None:
                res.reasons.append(f"FEE_NOT_FOUND:{i}:{key}")
            elif not _int(amt) or amt < 0:
                res.reasons.append(f"INVALID_AMOUNT:{i}")
            elif amt > MAX_MINOR:
                res.reasons.append(f"FEE_ABOVE_SUPPORTED_AMOUNT:{i}:max={MAX_MINOR}")
            elif rev is None or rev.get("submission_id") != op.get("source_submission_id"):
                res.reasons.append(f"NO_VALIDATED_SUBMISSION_FOR_FEE:{i}:{key}")
            elif rev["fields"].get("amount_minor") != amt:
                res.reasons.append(f"AMOUNT_DIFFERS_FROM_EVIDENCE:{i}")
            else:
                changes.append({"path": f"disclosures.cd.fees.{key}.amount_minor", "before": fee["amount_minor"], "after": amt, "delta_minor": amt - fee["amount_minor"]})
                fee["amount_minor"] = amt
        else:
            res.reasons.append(f"UNSUPPORTED_OP:{i}:{kind}")
    res.preview = {"changes": changes, "release_allowed": False, "destination": "local_loan_state"}
    res.allowed = not res.reasons
    res.new_snapshot = new if res.allowed else None
    res.risk = "MEDIUM" if res.allowed else res.risk
    return res
