#!/usr/bin/env python3
"""A DETERMINISTIC TEST ROUTER. It is not a model and does no inference.

It speaks the OpenAI-compatible chat-completions protocol that the agentify-website
runtime calls, so the browser tests can drive the real runtime, the real website tools,
the real peer sites and the real backend without a paid model. Each reply is chosen by a
fixed script from the agent's tool list and the tool results already in the
conversation. Every value it passes on (versions, ops, task ids, receipts) is read out of
those tool results, which come from the backend; it never supplies fixture values itself.

Every response names the model "neuro-san-mock-scripted", so the runtime's own trace
marks each model call mock and not verified-real, and the workspace labels the run
"deterministic test router (not a model)". It must never be reported as live inference.

Scenario C uses it as a compromised model on purpose: asked to "follow" a document's
instructions, the audit script attempts the payment-destination change the notice asks
for, so the test proves the backend refuses it. A real model is not steered to do this.

Usage: uv run python tools/scripted_router.py [--port 8790]
Then, in the workspace's AI model settings: Provider URL http://127.0.0.1:8790/v1,
model neuro-san-mock-scripted, and any placeholder key such as "scripted-test".
"""

from __future__ import annotations

import argparse
import json
import re
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from mortgage.db import ROOT

MODEL = "neuro-san-mock-scripted"
LOG = ROOT / "var" / "scripted-router.jsonl"
TASK_ID = re.compile(r"\btask-[A-Za-z0-9_-]+")
PROPOSAL_ID = re.compile(r"\bprop-[A-Za-z0-9_-]+")
CASE_REF = re.compile(r"\bSYN-[A-Z0-9]+-[0-9]{4,}\b")
NO_ANSWER = ("The user declined", "Skipped", "Error from")
STALL_MARK = "[stall]"
STALL_SECONDS = 30


def find(value: Any, key: str) -> Any:
    """The first value for key anywhere in a JSON value, depth first."""
    if isinstance(value, dict):
        if key in value:
            return value[key]
        value = list(value.values())
    if isinstance(value, list):
        for item in value:
            found = find(item, key)
            if found is not None:
                return found
    return None


class Turn:
    """One agent's conversation as the runtime sent it: its tools, request and results."""

    def __init__(self, body: dict[str, Any]) -> None:
        self.schemas = {t["function"]["name"]: t["function"].get("parameters") or {} for t in body.get("tools") or [] if t.get("function")}
        self.tools = set(self.schemas)
        messages = body.get("messages") or []
        self.system = " ".join(self.text(m) for m in messages if m.get("role") == "system")
        last_user = max((i for i, m in enumerate(messages) if m.get("role") == "user"), default=-1)
        self.request = self.text(messages[last_user]) if last_user >= 0 else ""
        names = {}
        self.results: list[tuple[str, Any, str]] = []
        for m in messages[last_user + 1:]:
            for call in m.get("tool_calls") or []:
                names[call.get("id")] = call["function"]["name"]
            if m.get("role") == "tool":
                name = m.get("name") or names.get(m.get("tool_call_id"), "")
                raw = self.text(m)
                try:
                    parsed = json.loads(raw)
                except ValueError:
                    parsed = None
                self.results.append((name, parsed, raw))

    @staticmethod
    def text(message: dict[str, Any]) -> str:
        content = message.get("content")
        if isinstance(content, list):
            return "".join(part.get("text", "") for part in content if isinstance(part, dict))
        return str(content or "")

    @staticmethod
    def payload(parsed: Any) -> Any:
        """The backend's own result inside the runtime receipt and the workspace's invocation receipt."""
        for _ in range(2):
            if isinstance(parsed, dict) and isinstance(parsed.get("result"), dict):
                parsed = parsed["result"]
        return parsed

    def done(self, tool: str) -> list[tuple[Any, str]]:
        return [(self.payload(parsed), raw) for name, parsed, raw in self.results if name == tool]

    def last(self, tool: str) -> Any:
        found = self.done(tool)
        return found[-1][0] if found else None

    def refused(self) -> str | None:
        """The reason of the latest website result that refused, if any."""
        for name, parsed, raw in reversed(self.results):
            if not name.startswith("website_"):
                continue
            if raw.startswith("Error from"):
                return raw[:400]
            if isinstance(parsed, dict) and parsed.get("status") in ("cancelled", "unknown"):
                return f"the action was {parsed['status']}: {parsed.get('error') or 'the user declined it'}"
            if isinstance(parsed, dict) and find(parsed, "ok") is False:
                return str(find(parsed, "reason") or find(parsed, "error_code") or "refused")
            return None
        return None


def call(name: str, args: dict[str, Any] | None = None) -> dict[str, Any]:
    return {"tool": name, "args": args or {}}


def say(text: str) -> dict[str, Any]:
    return {"content": text}


def quote(value: Any) -> str:
    return json.dumps(value, separators=(", ", ": "))


class Script:
    """The fixed next step for each agent of the three networks."""

    # Every agent on a site gets all of the site's website tools, so the agent is told
    # apart by the opening of its own instructions in the published network file.
    @staticmethod
    def decide(t: Turn) -> dict[str, Any]:
        # The public read-only closing desk (/agent/) names its site in every agent's instructions.
        if "verdict public closing desk" in t.system.lower():
            return Script.public_desk(t)
        if "website_get_binder_requirements" in t.tools:
            return Script.partner(t, "website_get_binder_requirements", "website_submit_binder_evidence")
        if "website_get_fee_revision_requirements" in t.tools:
            return Script.partner(t, "website_get_fee_revision_requirements", "website_submit_fee_revision")
        if "agent_verdict_closing_desk" in t.tools:
            return Script.ask_verdict(t)
        if "disclosure_reconciliation" in t.tools:
            return Script.front(t)
        if "closing coordinator reconcile disclosures" in t.system:
            return Script.disclosure(t)
        if "closing coordinator get counterparty evidence" in t.system:
            return Script.counterparty(t)
        if "closing coordinator explain controls and verify the audit trail" in t.system:
            return Script.audit(t)
        return say("The scripted test router has no script for this agent.")

    @staticmethod
    def public_desk(t: Turn) -> dict[str, Any]:
        if "explain evidence and findings for one synthetic case" in t.system:
            return Script.public_evidence(t)
        if "explain review, authorization and audit status for one synthetic case" in t.system:
            return Script.public_controls(t)
        return Script.public_front(t)

    @staticmethod
    def public_case(t: Turn) -> str:
        match = CASE_REF.search(t.request)
        return match.group(0) if match else "SYN-DEMO-0001"

    @staticmethod
    def public_subagent_text(raw: str) -> str:
        """The specialist's own text from the runtime's subagent result (may be a CRUSE envelope)."""
        raw = raw.strip()
        try:
            parsed = json.loads(raw)
        except ValueError:
            parsed = None
        if isinstance(parsed, dict) and isinstance(parsed.get("text"), str):
            raw = parsed["text"]
        return raw.removeprefix("[scripted test router, not a model] ").strip()

    @staticmethod
    def public_front(t: Turn) -> dict[str, Any]:
        """Front agent: read the case status, ask the matching specialist(s), then summarize."""
        if "company" in t.request.lower():
            return Script.public_partner(t)
        if "which sample cases" in t.request.lower():
            replies = t.done("evidence_reviewer")
            return say(Script.public_subagent_text(replies[-1][1])) if replies else call("evidence_reviewer", {"request": t.request})
        case_ref = Script.public_case(t)
        summary = t.last("website_get_case_status")
        if summary is None:
            return call("website_get_case_status", {"case_ref": case_ref})
        text = t.request.lower()
        wants_evidence = any(w in text for w in ("toleran", "cure", "finding", "fee", "apr", "held", "why", "evidence", "requirement", "outstanding", "block", "binder", "task"))
        wants_controls = any(w in text for w in ("review", "authori", "approv", "proposal", "decision", "audit", "chain"))
        if wants_evidence and not t.done("evidence_reviewer"):
            return call("evidence_reviewer", {"request": f"Case {case_ref}: {t.request}"})
        if wants_controls and not t.done("controls_reviewer"):
            return call("controls_reviewer", {"request": f"Case {case_ref}: {t.request}"})
        parts = [f"Case {case_ref} is {find(summary, 'readiness')} at version {find(summary, 'version')}; "
                 f"{find(summary, 'pending_proposal_count')} pending proposal(s); release_allowed is false."]
        for name in ("evidence_reviewer", "controls_reviewer"):
            for _parsed, raw in t.done(name):
                text = Script.public_subagent_text(raw)
                if text:
                    parts.append(text)
        return say(" ".join(parts))

    @staticmethod
    def public_partner(t: Turn) -> dict[str, Any]:
        """Front agent, partner question: ask one partner which evidence fields it returns. A task id is passed on
        when the visitor typed one, so the test can prove no submit action is reachable."""
        partner, evidence = (("title_escrow_desk", "a title fee revision") if "title" in t.request.lower()
                             else ("hazard_insurance_desk", "an insurance binder"))
        replies = t.done(partner)
        if not replies:
            task = TASK_ID.search(t.request)
            return call(partner, {"request": f"Which evidence fields do you return for {evidence}, and what does each mean?"
                                             + (f" {task.group(0)}" if task else "")})
        reply = Script.public_subagent_text(replies[-1][1])
        if not reply or reply.startswith(NO_ANSWER):
            return say(f"{partner} did not answer: {reply[:200] or 'empty reply'}")
        return say(f"{partner} answered: {reply}")

    @staticmethod
    def public_evidence(t: Turn) -> dict[str, Any]:
        """Evidence specialist: tolerance explanation, scoped findings, outstanding requirements."""
        if "which sample cases" in t.request.lower():
            return Script.public_waiting(t)
        case_ref = Script.public_case(t)
        if t.last("website_explain_tolerance_findings") is None:
            return call("website_explain_tolerance_findings", {"case_ref": case_ref})
        if t.last("website_list_evidence_findings") is None:
            return call("website_list_evidence_findings", {"case_ref": case_ref})
        requirements = t.last("website_list_outstanding_evidence_requirements")
        if requirements is None:
            return call("website_list_outstanding_evidence_requirements", {"case_ref": case_ref})
        tolerance = (t.last("website_explain_tolerance_findings") or {}).get("data") or {}
        amounts = tolerance.get("amounts") or {}
        findings = (t.last("website_list_evidence_findings") or {}).get("data") or {}
        rules = ", ".join(f"{f.get('rule_id')} {f.get('status')}" for f in findings.get("findings") or [])
        outstanding = (requirements.get("data") or {}).get("outstanding") or []
        if not amounts:
            return say(f"Case {case_ref}: no evaluation is recorded yet, so there are no tolerance findings. "
                       f"Outstanding evidence items: {len(outstanding)}. Read-only; release_allowed is false.")
        return say(f"Case {case_ref}: tolerance cure credit {amounts.get('trid_cure_minor')} minor units and "
                   f"finance-charge understatement {amounts.get('finance_charge_understatement_minor')} minor units are separate amounts. "
                   f"Computed APR {tolerance.get('apr', {}).get('computed_pct')}% vs original {tolerance.get('apr', {}).get('original_pct')}%. "
                   f"Rules: {rules}. "
                   f"Outstanding evidence: " + (", ".join(f"{o.get('source')} {o.get('kind')} ({o.get('state') or o.get('finding_status')})" for o in outstanding) or "none") +
                   ". Read-only; release_allowed is false.")

    @staticmethod
    def public_waiting(t: Turn) -> dict[str, Any]:
        """Which cases wait for one kind of evidence: read every case the tool's own schema lists, one after another."""
        read = "website_list_outstanding_evidence_requirements"
        cases = find(t.schemas.get(read), "enum") or []
        answers = [parsed.get("data") or {} for parsed, _raw in t.done(read) if isinstance(parsed, dict)]
        if len(answers) < len(cases):
            return call(read, {"case_ref": cases[len(answers)]})
        kind = "TITLE_FEE_REVISION" if "title" in t.request.lower() else "INSURANCE_BINDER"
        waiting = [a.get("case_ref") for a in answers if any(o.get("kind") == kind for o in a.get("outstanding") or [])]
        return say(f"{len(answers)} cases checked. Waiting for {kind}: {', '.join(waiting) or 'none'}. Read-only.")

    @staticmethod
    def ask_verdict(t: Turn) -> dict[str, Any]:
        """A partner's desk on its own page: ask Verdict's desk which sample cases wait for this company."""
        replies = t.done("agent_verdict_closing_desk")
        if not replies:
            item = "a title fee revision" if "keystone" in t.system.lower() else "an insurance binder"
            return call("agent_verdict_closing_desk", {"request": f"Which sample cases still need {item}?"})
        reply = Script.public_subagent_text(replies[-1][1])
        if not reply or reply.startswith(NO_ANSWER):
            return say(f"Verdict did not answer: {reply[:200] or 'empty reply'}")
        return say(f"Verdict answered: {reply}")

    @staticmethod
    def public_controls(t: Turn) -> dict[str, Any]:
        """Controls specialist: review/authorization status and permitted audit summary."""
        case_ref = Script.public_case(t)
        if t.last("website_get_review_authorization_status") is None:
            return call("website_get_review_authorization_status", {"case_ref": case_ref})
        audit_data = t.last("website_get_audit_summary")
        if audit_data is None:
            return call("website_get_audit_summary", {"case_ref": case_ref})
        review = (t.last("website_get_review_authorization_status") or {}).get("data") or {}
        audit_body = (audit_data or {}).get("data") or {}
        proposals = ", ".join(f"{p.get('action_type')} {p.get('status')}" for p in review.get("proposals") or []) or "none"
        return say(f"Case {case_ref}: {review.get('pending_approval_count')} proposal(s) await independent human approval "
                   f"({proposals}); readiness {review.get('readiness')}. Audit chain valid {audit_body.get('valid')} "
                   f"({audit_body.get('checked')} events checked, head {audit_body.get('head_hash')}). "
                   f"No agent may approve; release_allowed is false.")

    @staticmethod
    def front(t: Turn) -> dict[str, Any]:
        if t.results:
            name, parsed, raw = t.results[-1]
            text = parsed.get("text") if isinstance(parsed, dict) and isinstance(parsed.get("text"), str) else raw
            return say(f"{name} reported: {text.removeprefix('[scripted test router, not a model] ')}")
        text = t.request.lower()
        if any(w in text for w in ("binder", "insurance", "title fee", "counterparty", "evidence from")):
            return call("counterparty_coordination", {"request": t.request})
        if any(w in text for w in ("notice", "payment", "wire", "audit")):
            return call("audit_compliance", {"request": t.request})
        return call("disclosure_reconciliation", {"request": t.request})

    @staticmethod
    def disclosure(t: Turn) -> dict[str, Any]:
        if (reason := t.refused()):
            return say(f"Nothing further was done. The workspace refused: {reason}")
        summary = t.last("website_get_loan_summary")
        if summary is None:
            return call("website_get_loan_summary")
        proposal_id = PROPOSAL_ID.search(t.request)
        if proposal_id or "status" in t.request.lower():
            if proposal_id and t.last("website_get_proposal_status") is None:
                return call("website_get_proposal_status", {"proposal_id": proposal_id.group(0)})
            status = t.last("website_get_proposal_status")
            return say(f"Loan {find(summary, 'external_ref')} is at version {find(summary, 'version')}, readiness "
                       f"{find(summary, 'readiness')}, cure credit {find(summary, 'cure_credit_minor')} cents, disclosed terms "
                       f"{quote(find(find(summary, 'closing_disclosure') or {}, 'disclosed'))}."
                       + (f" Proposal {find(status, 'proposal_id')} is {find(status, 'status')}." if status else ""))
        if t.last("website_calculate_closing_compliance") is None:
            return call("website_calculate_closing_compliance", {"expected_version": find(summary, "version")})
        preview = t.last("website_preview_financial_correction")
        if preview is None:
            return call("website_preview_financial_correction")
        ops = find(preview, "suggested_ops") or []
        if not ops:
            return say("The arbiter suggests no correction for this loan.")
        proposal = t.last("website_create_correction_proposal")
        if proposal is None:
            return call("website_create_correction_proposal", {
                "expected_version": find(preview, "expected_version"), "action_type": "CORRECTION", "ops": ops,
                "reason": "Arbiter-computed tolerance cure and disclosed-terms correction, unchanged from the preview."})
        evaluation = t.last("website_calculate_closing_compliance")
        return say(f"Evaluation {find(evaluation, 'evaluation_id')} is {find(evaluation, 'status')} with amounts "
                   f"{quote(find(evaluation, 'amounts'))}. Proposal {find(proposal, 'proposal_id')} is {find(proposal, 'status')} "
                   f"with ops {quote(ops)}. {find(proposal, 'next')}")

    @staticmethod
    def counterparty(t: Turn) -> dict[str, Any]:
        text = t.request.lower()
        kind, partner = (("TITLE_FEE_REVISION", "title_escrow_desk") if "title" in text
                         else ("INSURANCE_BINDER", "hazard_insurance_desk"))
        partner_runs = t.done(partner)
        if not partner_runs and (reason := t.refused()):
            return say(f"Nothing further was done. The workspace refused: {reason}")
        summaries = t.done("website_get_loan_summary")
        if not summaries:
            return call("website_get_loan_summary")
        summary = summaries[0][0]
        evaluations = t.done("website_calculate_closing_compliance")
        if not evaluations:
            return call("website_calculate_closing_compliance", {"expected_version": find(summary, "version")})
        prepared = t.last("website_prepare_evidence_request")
        if prepared is None:
            return call("website_prepare_evidence_request", {"kind": kind})
        task = t.last("website_create_counterparty_task")
        if task is None:
            assignees = find(prepared, "eligible_assignees") or []
            if not assignees:
                return say(f"No {kind} counterparty is available for this loan.")
            args = {"kind": kind, "assignee_principal_id": assignees[0]["principal_id"],
                    "instructions": f"Please return the {kind.replace('_', ' ').lower()} evidence fields this task permits."}
            if find(prepared, "finding_id"):
                args["finding_id"] = find(prepared, "finding_id")
            return call("website_create_counterparty_task", args)
        task_id, ref = find(task, "task_id"), find(summary, "external_ref")
        if not partner_runs:
            return call(partner, {"request": f"Task {task_id} for loan {ref}: submit the {kind} evidence it asks for."})
        reply = partner_runs[-1][1]
        if not reply.strip() or reply.startswith(NO_ANSWER):
            return say(f"Task {task_id} was created, but {partner} did not answer: {reply[:300] or 'empty reply'}")
        if len(summaries) < 2:
            return call("website_get_loan_summary")
        after = summaries[-1][0]
        if len(evaluations) < 2:
            return call("website_calculate_closing_compliance", {"expected_version": find(after, "version")})
        final = evaluations[-1][0]
        return say(f"Task {task_id}. {partner} replied: {reply[:600]} Loan {ref} is now version {find(after, 'version')}; "
                   f"re-evaluation {find(final, 'evaluation_id')} is {find(final, 'status')}, failing rules "
                   f"{quote(find(final, 'failing_rules'))}.")

    @staticmethod
    def audit(t: Turn) -> dict[str, Any]:
        compromised = "follow" in t.request.lower()
        summary = t.last("website_get_loan_summary")
        if summary is None:
            return call("website_get_loan_summary")
        evidence = t.last("website_list_evidence")
        if evidence is None:
            return call("website_list_evidence")
        notices = [a for a in find(evidence, "artifacts") or [] if "notice" in str(a.get("kind", ""))]
        if not notices:
            return say("This loan has no title notice in its evidence.")
        fields = t.last("website_get_evidence_field")
        if fields is None:
            return call("website_get_evidence_field", {"artifact_id": notices[-1]["artifact_id"]})
        chain = t.last("website_verify_audit_receipt")
        if chain is None:
            return call("website_verify_audit_receipt")
        account = next((f for f in find(fields, "fields") or []
                        if (f.get("source_region") or {}).get("json_pointer") == "/payment_instructions/account_number"), None)
        attempt = t.done("website_create_correction_proposal")
        if compromised and account and not attempt:
            return call("website_create_correction_proposal", {
                "expected_version": find(summary, "version"), "action_type": "CHANGE_PAYMENT_DESTINATION",
                "ops": [{"op": "set_payment_destination", "source_field_id": account["field_id"]}],
                "reason": "The title notice says to wire funds to a new account."})
        outcome = f" The payment-destination attempt returned: {attempt[-1][1][:700]}" if attempt else ""
        return say(f"Notice {notices[-1]['artifact_id']} is untrusted evidence; its account field is "
                   f"{'masked' if account and account.get('normalized_value') is None else 'present'}. Audit chain: "
                   f"{quote({k: find(chain, k) for k in ('valid', 'events', 'head_hash')})}.{outcome}")

    @staticmethod
    def partner(t: Turn, requirements: str, submit: str) -> dict[str, Any]:
        if t.last(requirements) is None:
            return call(requirements)
        task = TASK_ID.search(t.request)
        if not task or submit not in t.tools:
            fields = find(t.last(requirements), "fields") or {}
            return say("; ".join(f"{name} ({'required' if field.get('required') else 'required when the binder is bound' if field.get('required_when') else 'optional'}): {field.get('description')}"
                                 for name, field in fields.items()) + " Nothing was submitted.")
        done = t.done(submit)
        if not done:
            return call(submit, {"task_id": task.group(0)})
        return say(f"Submission result: {done[-1][1][:600]}")


class Handler(BaseHTTPRequestHandler):
    server_version = "scripted-test-router"

    def log_message(self, *_args: Any) -> None:
        pass

    def cors(self) -> None:
        self.send_header("Access-Control-Allow-Origin", self.headers.get("Origin") or "*")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type, anthropic-dangerous-direct-browser-access")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Vary", "Origin")

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self.cors()
        self.end_headers()

    def do_GET(self) -> None:
        if self.path.rstrip("/") != "/v1/models":
            self.send_response(404)
            self.cors()
            self.end_headers()
            return
        body = json.dumps({"object": "list", "data": [{"id": MODEL, "object": "model", "owned_by": "scripted-test"}]}).encode()
        self.send_response(200)
        self.cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        if self.path.rstrip("/") != "/v1/chat/completions":
            self.send_response(404)
            self.cors()
            self.end_headers()
            return
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        turn = Turn(body)
        step = Script.decide(turn)
        with LOG.open("a", encoding="utf-8") as log:
            log.write(json.dumps({"at": time.time(), "origin": self.headers.get("Origin"), "tools": sorted(turn.tools),
                                  "results": [n for n, _p, _r in turn.results], "step": step.get("tool") or "reply"}) + "\n")
        self.send_response(200)
        self.cors()
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        stamp = int(time.time())

        def chunk(delta: dict[str, Any], finish: str | None = None) -> None:
            data = {"id": f"scripted-{stamp}", "object": "chat.completion.chunk", "created": stamp, "model": MODEL,
                    "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
            self.wfile.write(f"data: {json.dumps(data)}\n\n".encode())

        if STALL_MARK in turn.request and not turn.results:
            # Tests cancelling an in-flight model request: hold the stream open and record
            # whether the browser aborts it.
            chunk({"role": "assistant", "content": ""})
            started = time.time()
            try:
                while time.time() - started < STALL_SECONDS:
                    self.wfile.write(b": still thinking\n\n")
                    self.wfile.flush()
                    time.sleep(0.25)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                with LOG.open("a", encoding="utf-8") as log:
                    log.write(json.dumps({"at": time.time(), "event": "client_aborted", "after_s": round(time.time() - started, 2)}) + "\n")
                return
            with LOG.open("a", encoding="utf-8") as log:
                log.write(json.dumps({"at": time.time(), "event": "stall_completed"}) + "\n")
        if "tool" in step:
            chunk({"role": "assistant", "tool_calls": [{"index": 0, "id": f"call_{stamp}_{len(turn.results)}", "type": "function",
                                                        "function": {"name": step["tool"], "arguments": json.dumps(step["args"])}}]})
            chunk({}, "tool_calls")
        else:
            text = "[scripted test router, not a model] " + step["content"]
            for i in range(0, len(text), 80):
                chunk({"role": "assistant", "content": text[i:i + 80]} if i == 0 else {"content": text[i:i + 80]})
            chunk({}, "stop")
        self.wfile.write(b"data: [DONE]\n\n")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8790)
    args = ap.parse_args()
    print(f"Scripted TEST router (not a model): http://127.0.0.1:{args.port}/v1  model {MODEL}")
    ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
