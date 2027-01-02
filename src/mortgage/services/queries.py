"""Read models for the operational workspace. Every query is tenant-scoped and then
filtered by the principal's loan scope before anything is counted, so an aggregate
never includes a loan the caller could not open."""

from __future__ import annotations

from typing import Any

from sqlalchemy import Connection, String, bindparam, text

from ..canonical import sha256_bytes
from ..db import all_rows, clock, loads, one
from ..errors import NotFound
from ..policy.firewall import TASK_KIND_ROLE, Principal, authorize, authorize_loan, role_allows
from . import audit
from .evaluations import get_evaluation
from .loans import (COMPARISON, COMPARISON_ONLY, DECIDE_BLOCKER_MESSAGES, DEMO_DRAFT_RUN, DISCLOSURE_HELD, DISCLOSURE_HOLD, closing_workflow, decide_blocker, decode_loan_cursor,
                    get_loan_row, loan_filters, loan_page_data, loan_view, next_loan_cursor, page_rows, query_loan_page, run_loan_query)
from .proposals import proposal_views
from .tasks import PEER_ROLES, _view as task_view, format_task, submission_views

MAX_PORTFOLIO = 500
# Read-model windows. Scope and status predicates are applied in SQL ahead of these bounds, so a
# window can never hide a row the caller is authorized to see.
APPROVALS_WINDOW = 300
ASSIGNED_TASKS_WINDOW = 200
ENDED_RUN_STATES = {"COMPLETED", "FAILED", "CANCELLED", "BLOCKED", "STALE"}


def as_of_now(run: dict[str, Any]) -> dict[str, Any]:
    """A run past its deadline has failed, whether or not a later call ever came to record it."""
    if run["state"] in ENDED_RUN_STATES or clock.iso() < run["deadline_at"]:
        return run
    return {**run, "state": "FAILED", "state_reason": "DEADLINE_EXCEEDED"}


def scoped_loans(conn: Connection, p: Principal, *, limit: int = MAX_PORTFOLIO,
                 cursor: str | None = None, readiness: str | None = None, search: str | None = None) -> list[dict[str, Any]]:
    where, params = loan_filters(p, readiness=readiness, search=search)
    return query_loan_page(conn, where, params, after=decode_loan_cursor(cursor), limit=limit)


def portfolio_totals(conn: Connection, p: Principal) -> dict[str, Any]:
    """Aggregate the full authorized collection while returning only bounded detail rows elsewhere."""
    where, params = loan_filters(p)
    shortfall = ("json_extract(e.result_json, '$.amounts.trid_cure_shortfall_minor')" if conn.dialect.name == "sqlite"
                 else "(CAST(e.result_json AS JSON) #>> '{amounts,trid_cure_shortfall_minor}')")
    rows = run_loan_query(conn, f"""        WITH scoped AS (
            SELECT l.loan_id, l.current_version, l.latest_evaluation_id, {DISCLOSURE_HELD} AS held,
                   CASE WHEN l.purpose = '{COMPARISON}' THEN '{COMPARISON_ONLY}' ELSE l.readiness END AS readiness
            FROM loan l WHERE {where}
        )
        SELECT CASE WHEN s.held = 1 THEN 'HELD' ELSE s.readiness END AS effective_readiness,
               COUNT(*) AS n, COALESCE(SUM(CAST({shortfall} AS BIGINT)), 0) AS shortfall,
               COALESCE(SUM((SELECT COUNT(*) FROM finding f
                 WHERE f.tenant_id = :t AND f.evaluation_id = e.evaluation_id
                   AND f.blocking = 1 AND f.state IN ('OPEN', 'EVIDENCE_REQUESTED'))), 0) AS blocking
        FROM scoped s LEFT JOIN evaluation e ON s.held = 0 AND e.tenant_id = :t
          AND e.loan_id = s.loan_id AND e.evaluation_id = s.latest_evaluation_id AND e.loan_version = s.current_version
        GROUP BY CASE WHEN s.held = 1 THEN 'HELD' ELSE s.readiness END""", params).all()
    by_readiness = {row["effective_readiness"]: row["n"] for row in rows}
    return {"loan_count": sum(by_readiness.values()), "by_readiness": by_readiness,
            "held_count": by_readiness.get("HELD", 0), "review_ready_count": by_readiness.get("REVIEW_READY", 0),
            "open_blocking_finding_count": sum(int(row["blocking"]) for row in rows),
            "total_cure_shortfall_minor": sum(int(row["shortfall"]) for row in rows)}


def portfolio_items(conn: Connection, p: Principal, rows: list[dict], now: str):
    tasks: dict[str, list[dict]] = {}
    for task in page_rows(conn, """SELECT task_id, loan_id, kind, state, assignee_principal_id, expires_at, created_at
             FROM task WHERE tenant_id = :t AND loan_id IN :ids AND state IN ('CREATED', 'INVITED')""",
                          p.tenant_id, [row["loan_id"] for row in rows]):
        tasks.setdefault(task["loan_id"], []).append(task)
    for row, (view, ev, snap, pending, gate) in zip(rows, loan_page_data(conn, p, rows, snapshots=True), strict=True):
        loan_tasks = tasks.get(row["loan_id"], [])
        open_tasks = [task for task in loan_tasks if task["expires_at"] > now]
        # A comparison case's terms are placeholders, so no list shows them.
        terms, amounts = {} if row["purpose"] == COMPARISON else snap.get("loan", {}), ev.get("amounts", {})
        item = {
            **view,
            "principal_minor": terms.get("principal_minor"),
            "note_rate_pct": terms.get("note_rate_pct"),
            "term_months": terms.get("term_months"),
            "updated_at": row["updated_at"],
            "evaluation_status": ev.get("status"),
            "blocking_finding_count": sum(1 for finding in ev.get("findings", []) if finding["blocking"]),
            "required_cure_minor": amounts.get("trid_cure_minor"),
            "cure_shortfall_minor": amounts.get("trid_cure_shortfall_minor"),
            "finance_charge_understatement_minor": amounts.get("finance_charge_understatement_minor"),
            "cure_credit_minor": snap.get("cure_credit_minor"),
            "open_task_count": len(open_tasks),
            "assigned_counterparties": sorted({task["assignee_principal_id"] for task in open_tasks}),
            "pending_proposal_count": sum(1 for proposal in pending if proposal["expires_at"] > now),
        }
        if snap and (not p.demo_mode or row["run_id"] == DEMO_DRAFT_RUN):
            active_proposal = role_allows(p, "proposal.read") and any(
                proposal["expires_at"] >= now and proposal["expected_version"] == item["version"]
                and proposal["evaluation_id"] == item["latest_evaluation_id"] for proposal in pending
            )
            item["workflow"] = closing_workflow(item, p, snap, pending=active_proposal, disclosure_state=gate["state"],
                                                disclosure_of_record_state=gate["of_record_state"], awaiting=open_tasks,
                                                disclosure_failed=gate["failed"])
        yield row, item, ev, loan_tasks, pending


def portfolio(conn: Connection, p: Principal, *, limit: int = MAX_PORTFOLIO, cursor: str | None = None,
              readiness: str | None = None, search: str | None = None) -> dict[str, Any]:
    authorize(p, "loan.read")
    rows = scoped_loans(conn, p, limit=limit + 1, cursor=cursor, readiness=readiness, search=search)
    items = [item for _, item, _, _, _ in portfolio_items(conn, p, rows[:limit], clock.iso())]
    if not p.run_id and p.role not in PEER_ROLES and role_allows(p, "agent.read"):
        visible = {item["loan_id"]: item for item in items if p.can_see_loan(item["loan_id"])}
        latest = page_rows(conn, """
            SELECT ranked.*, (SELECT count(*) FROM (
                SELECT DISTINCT tenant_id, run_id, report_hash, claim_group, claim_index
                FROM claim_review WHERE tenant_id = :t AND loan_id IN :ids
            ) c WHERE c.run_id = ranked.run_id AND c.report_hash = ranked.report_hash) AS reviewed
            FROM (
                SELECT a.loan_id, a.run_id, r.report_hash, r.report_json,
                       row_number() OVER (PARTITION BY a.loan_id ORDER BY a.created_at DESC, a.run_id DESC) AS position
                FROM agent_run a JOIN evidence_review_report r ON r.tenant_id = a.tenant_id AND r.run_id = a.run_id
                WHERE a.tenant_id = :t AND a.loan_id IN :ids AND a.state = 'COMPLETED'
            ) ranked WHERE ranked.position = 1""", p.tenant_id, list(visible))
        for row in latest:
            item = visible[row["loan_id"]]
            if sha256_bytes(row["report_json"].encode()) != row["report_hash"]:
                item["review_error"] = True
                continue
            report = loads(row["report_json"])
            claims = sum(len(report["model_review"].get(group, [])) for group in ("observations", "conflicts"))
            item["review_version"] = report["loan_version"]
            item["unreviewed_claims"] = claims - row["reviewed"]
    nxt = next_loan_cursor(rows, limit)
    return {"items": items, "has_more_loans": nxt is not None, "next_cursor": nxt, "release_allowed": False}


def dashboard(conn: Connection, p: Principal) -> dict[str, Any]:
    authorize(p, "loan.read")
    now = clock.iso()
    rows = scoped_loans(conn, p, limit=MAX_PORTFOLIO + 1)
    items = [item for _, item, _, _, _ in portfolio_items(conn, p, rows[:MAX_PORTFOLIO], now)]
    ids = [i["loan_id"] for i in items]
    by_eval = {i["latest_evaluation_id"]: i for i in items if i["latest_evaluation_id"]}
    findings = []
    for finding in page_rows(conn, """SELECT evaluation_id, finding_id, rule_id, status, severity, blocking, amount_minor, state
            FROM finding WHERE tenant_id = :t AND evaluation_id IN :ids AND state IN ('OPEN', 'EVIDENCE_REQUESTED')
            ORDER BY rule_id""", p.tenant_id, list(by_eval)):
        item = by_eval[finding.pop("evaluation_id")]
        findings.append({**finding, "blocking": bool(finding["blocking"]), "loan_id": item["loan_id"], "external_ref": item["external_ref"]})
    findings.sort(key=lambda finding: finding["loan_id"])
    tasks = [t for t in page_rows(conn, """SELECT task_id, loan_id, kind, state, expires_at, assignee_principal_id FROM task
                         WHERE tenant_id = :t AND loan_id IN :ids AND state IN ('CREATED', 'INVITED')""", p.tenant_id, ids)
             if t["expires_at"] > now]
    approvals = [r for r in page_rows(conn, """SELECT proposal_id, loan_id, action_type, created_at, expires_at FROM proposal
                             WHERE tenant_id = :t AND loan_id IN :ids AND status = 'PENDING_REVIEW' ORDER BY created_at""", p.tenant_id, ids)
                 if r["expires_at"] > now]
    events = [dict(e, payload=loads(e.pop("payload_json"))) for e in page_rows(conn,
                """SELECT event_id, loan_id, seq, event_type, loan_version, occurred_at, actor_ref, correlation_id, payload_json
                   FROM domain_event WHERE tenant_id = :t AND loan_id IN :ids ORDER BY occurred_at DESC LIMIT 25""", p.tenant_id, ids)]
    scope_all = "*" in p.loan_scope
    run_query = text(f"""SELECT run_id, loan_id, agent_kind, network_name, state, steps_used, max_steps, created_at, updated_at, deadline_at
                      FROM agent_run WHERE tenant_id = :t AND (loan_id IN :ids{' OR loan_id IS NULL' if scope_all else ''})
                      ORDER BY created_at DESC LIMIT 10""").bindparams(bindparam("ids", expanding=True, type_=String))
    runs = [{k: v for k, v in as_of_now(dict(row)).items() if k not in ("deadline_at", "state_reason")}
            for row in conn.execute(run_query, {"t": p.tenant_id, "ids": ids}).mappings()]
    cures = [{"loan_id": i["loan_id"], "external_ref": i["external_ref"], "required_cure_minor": i["required_cure_minor"],
              "cure_shortfall_minor": i["cure_shortfall_minor"], "cure_credit_minor": i["cure_credit_minor"], "version": i["version"]}
             for i in items if i["required_cure_minor"]]
    return {
        "as_of": now,
        **portfolio_totals(conn, p),
        "has_more_loans": len(rows) > MAX_PORTFOLIO,
        "detail_window": {"loans_included": len(items), "loan_limit": MAX_PORTFOLIO},
        "open_findings": findings,
        "outstanding_tasks": tasks,
        "pending_approvals": approvals,
        "required_cures": cures,
        "recent_events": events,
        "agent_runs": runs,
        "release_allowed": False,
        "synthetic": True,
    }


def loan_artifacts(conn: Connection, p: Principal, loan_id: str) -> dict[str, Any]:
    authorize_loan(p, "artifact.read", loan_id)
    get_loan_row(conn, p.tenant_id, loan_id)
    rows = all_rows(conn, """SELECT a.artifact_id, a.kind, a.mime, a.sha256, a.size_bytes, a.source, a.received_by, a.received_at,
                                    pr.state, pr.reason, pr.job_id,
                                    (SELECT COUNT(*) FROM field_evidence f WHERE f.tenant_id = a.tenant_id AND f.artifact_id = a.artifact_id) AS field_count
                             FROM artifact a JOIN artifact_processing pr ON pr.tenant_id = a.tenant_id AND pr.artifact_id = a.artifact_id
                             WHERE a.tenant_id = :t AND a.loan_id = :l ORDER BY a.received_at DESC""", t=p.tenant_id, l=loan_id)
    versions = {r["cause"].split(":", 1)[1]: r["version"] for r in all_rows(
        conn, "SELECT version, cause FROM loan_version WHERE tenant_id = :t AND loan_id = :l AND cause LIKE 'evidence.received:%'",
        t=p.tenant_id, l=loan_id)}
    return {"items": [{**r, "applied_to_version": versions.get(r["artifact_id"])} for r in rows]}


def loan_tasks(conn: Connection, p: Principal, loan_id: str) -> dict[str, Any]:
    authorize_loan(p, "task.read_any", loan_id)
    get_loan_row(conn, p.tenant_id, loan_id)
    ids = all_rows(conn, """SELECT task_id FROM task WHERE tenant_id = :t AND loan_id = :l
                             ORDER BY created_at DESC, task_id""", t=p.tenant_id, l=loan_id)
    return {"items": _task_views(conn, p.tenant_id, [r["task_id"] for r in ids], peer=False)}


def _task_views(conn: Connection, tenant_id: str, task_ids: list[str], *, peer: bool) -> list[dict[str, Any]]:
    """Task list projection: three statements for the whole list instead of about four per task.

    Uses the same formatter as the single-task read, so a list entry and the task resource cannot diverge.
    """
    if not task_ids:
        return []
    rows = {row["task_id"]: row for row in page_rows(conn, """SELECT t.*, l.external_ref, p.display_name AS assignee_name FROM task t
            LEFT JOIN loan l ON l.tenant_id = t.tenant_id AND l.loan_id = t.loan_id
            LEFT JOIN membership m ON m.tenant_id = t.tenant_id AND m.principal_id = t.assignee_principal_id
            LEFT JOIN principal p ON p.principal_id = m.principal_id
            WHERE t.tenant_id = :t AND t.task_id IN :ids""", tenant_id, task_ids)}
    submissions = submission_views(conn, tenant_id, task_ids, peer=peer)
    items = []
    for task_id in task_ids:
        row = rows.get(task_id)
        if row is None:
            continue
        view = format_task(row, loan_ref=row["external_ref"], peer=peer, restricted=False)
        if not peer:
            view["assignee_name"] = row["assignee_name"]
        view["created_at"] = row["created_at"]
        if not peer:
            # The loan revision is fleet-internal bookkeeping; the peer detail read never carries it either.
            view["expected_version"] = row["expected_version"]
            view["created_by"] = row["created_by"]
        view["submissions"] = submissions.get(task_id, [])
        items.append(view)
    return items


# ----------------------------------------------------------------------------- work queue

SEVERITY_RANK = {"block": 0, "warn": 1, "info": 2}


def _money(minor: int | None) -> str:
    n = int(minor or 0)
    return f"{'-' if n < 0 else ''}${abs(n) // 100:,}.{abs(n) % 100:02d}"


def _kind_label(code: str) -> str:
    return code.replace("_", " ").capitalize()


def _item(kind: str, ref: str, *, loan: dict[str, Any] | None, headline: str, severity: str, waiting_role: str,
          waiting_principal: str | None = None, next_action: str | None, actionable: bool, unavailable: dict[str, str] | None = None,
          due_at: str | None = None, since: str | None = None, refs: dict[str, Any] | None = None, detail: str | None = None,
          peer: bool = False) -> dict[str, Any]:
    item = {
        "item_id": f"{kind.lower()}:{ref}", "kind": kind,
        "loan_ref": loan["external_ref"] if loan else None,
        "headline": headline, "detail": detail, "severity": severity,
        "waiting_on": {"role": waiting_role, "principal_id": waiting_principal},
        "next_action": next_action, "actionable_by_me": actionable, "unavailable": unavailable,
        "due_at": due_at, "since": since, "refs": refs or {},
    }
    if not peer and loan:
        item.update({"loan_id": loan["loan_id"], "loan_version": loan["version"]})
    return item


def _loan_step(item: dict[str, Any], ev: dict[str, Any]) -> dict[str, Any] | None:
    """The next step for a loan with no pending proposal or open counterparty task, independent of who is asking.
    `actionable_by_me` comes from the caller's own server-derived allowed actions."""
    blockers = item["blocking_reasons"]
    first = blockers[0]["message"] if blockers else None
    mine = set(item["allowed_actions"])
    common = {"loan": item, "since": item["updated_at"], "refs": {"evaluation_id": item["latest_evaluation_id"]}}
    workflow = item.get("workflow") or {}
    if item["readiness"] == COMPARISON_ONLY:
        return None
    draft = {"LOAN_ESTIMATE_REQUIRED": ("Loan Estimate required", "ENTER_LOAN_ESTIMATE"),
             "CLOSING_DISCLOSURE_REQUIRED": ("Closing Disclosure required", "UPLOAD_CLOSING_DISCLOSURE")}
    if workflow.get("stage") in draft:
        headline, action = draft[workflow["stage"]]
        return _item("LOAN_NEXT_STEP", item["loan_id"], headline=headline, severity="warn",
                     waiting_role="closer", next_action=action, actionable=workflow["actionable_by_me"], **common)
    if item["readiness_reason"] == DISCLOSURE_HOLD:
        # Same authority as the case view: who must act (the worker, or the closer re-uploading) comes from the
        # workflow projection, never from this read model's own guess.
        return _item("LOAN_BLOCKER", item["loan_id"], headline="Closing disclosure not yet accepted", detail=first,
                     severity="block", waiting_role=workflow.get("responsible_role") or "system",
                     next_action=workflow.get("next_action_for_role"), actionable=bool(workflow.get("actionable_by_me")),
                     **common)
    if not item["latest_evaluation_id"]:
        return _item("LOAN_NEXT_STEP", item["loan_id"], headline=f"Version {item['version']} has not been evaluated",
                     severity="warn", waiting_role="closer", next_action="RUN_EVALUATION", actionable="RUN_EVALUATION" in mine, **common)
    rec = ev.get("recommended_actions", [])
    if item["readiness"] == "HELD":
        action = "PROPOSE_CORRECTION" if "PROPOSE_CORRECTION" in rec else "REQUEST_EVIDENCE" if "REQUEST_EVIDENCE" in rec else None
        headline = (f"{_money(item['cure_shortfall_minor'])} TRID cure required" if item["cure_shortfall_minor"]
                    else first or "Held by a blocking finding")
        rules = [b["rule_id"] for b in blockers if b.get("rule_id") and b["rule_id"] != "TRID_CURE"]
        detail = f"Blocking: {', '.join(rules)}" if rules and item["cure_shortfall_minor"] else None
        return _item("LOAN_BLOCKER", item["loan_id"], headline=headline, detail=detail, severity="block", waiting_role="closer",
                     next_action=action, actionable=bool(action and action in mine), **common)
    if item["readiness"] == "REVIEW_READY" and "PROPOSE_READY_FOR_EXTERNAL_REVIEW" in rec:
        return _item("LOAN_NEXT_STEP", item["loan_id"], headline="Clean evaluation, ready to propose external review", severity="info",
                     waiting_role="closer", next_action="PROPOSE_READY_FOR_EXTERNAL_REVIEW",
                     actionable="PROPOSE_READY_FOR_EXTERNAL_REVIEW" in mine, **common)
    return None


def work_queue(conn: Connection, p: Principal, *, mine: bool = False, limit: int = MAX_PORTFOLIO,
               cursor: str | None = None, readiness: str | None = None) -> dict[str, Any]:
    """Everything open, one entry per thing someone has to do, with who it is waiting on and whether the caller can act.

    Lender roles see their loan scope; counterparties see only tasks assigned to their organization. Nothing here
    grants anything: each `next_action` is still authorized by its own endpoint."""
    now = clock.iso()
    items: list[dict[str, Any]] = []
    nxt = None
    if p.role in PEER_ROLES:
        if cursor or readiness:
            from ..errors import Invalid
            raise Invalid("loan pagination filters are only available to lender roles")
        authorize(p, "task.read_assigned")
        rows = all_rows(conn, """SELECT t.task_id, t.kind, t.assignee_principal_id, t.expires_at, t.created_at, l.external_ref, l.loan_id,
                                        l.current_version AS version
                                 FROM task t JOIN loan l ON l.tenant_id = t.tenant_id AND l.loan_id = t.loan_id
                                 JOIN membership m ON m.tenant_id = t.tenant_id AND m.principal_id = t.assignee_principal_id
                                 WHERE t.tenant_id = :t AND t.state IN ('CREATED', 'INVITED') AND t.expires_at > :now
                                 AND (m.principal_id = :p OR (m.active = 1 AND m.role = :role AND m.organization_id = :org))
                                 AND (CAST(:task_scope AS TEXT) IS NULL OR (t.task_id = :task_scope AND t.assignee_principal_id = :p))""",
                            t=p.tenant_id, now=now, p=p.principal_id, role=p.role, org=p.organization_id, task_scope=p.task_scope_id)
        for r in rows:
            if TASK_KIND_ROLE.get(r["kind"]) == p.role:
                items.append(_item("COUNTERPARTY_TASK", r["task_id"], loan=None if p.task_scope_id else r, peer=True, headline=f"{_kind_label(r['kind'])} requested",
                                   severity="warn", waiting_role=p.role, waiting_principal=r["assignee_principal_id"],
                                   next_action="SUBMIT_EVIDENCE", actionable=True, due_at=r["expires_at"], since=r["created_at"],
                                   refs={"task_id": r["task_id"]}))
    else:
        authorize(p, "loan.read")
        scoped = scoped_loans(conn, p, limit=limit + 1, cursor=cursor, readiness=readiness)
        nxt = next_loan_cursor(scoped, limit)
        for row, loan, ev, tasks, pending in portfolio_items(conn, p, scoped[:limit], now):
            hold = loan["readiness_reason"] == DISCLOSURE_HOLD
            busy = False
            for prop in pending:
                busy = True
                refs = {"proposal_id": prop["proposal_id"]}
                if now > prop["expires_at"] or hold or row["current_version"] != prop["expected_version"] \
                        or row["latest_evaluation_id"] != prop["evaluation_id"]:
                    expired = now > prop["expires_at"]
                    items.append(_item("STALE_PROPOSAL", prop["proposal_id"], loan=loan, refs=refs, since=prop["created_at"],
                                       headline=f"{_kind_label(prop['action_type'])} proposal {'expired' if expired else 'is out of date'}",
                                       detail=DECIDE_BLOCKER_MESSAGES["PROPOSAL_EXPIRED" if expired else "PROPOSAL_STALE"],
                                       severity="warn", waiting_role="closer",
                                       next_action="RUN_EVALUATION" if not loan["latest_evaluation_id"] else "RECREATE_PROPOSAL",
                                       actionable=role_allows(p, "proposal.create")))
                    continue
                code = decide_blocker(p, prop, row, disclosure_hold=hold, now=now)
                items.append(_item("DECISION", prop["proposal_id"], loan=loan, refs=refs, since=prop["created_at"], due_at=prop["expires_at"],
                                   headline=f"{_kind_label(prop['action_type'])} proposal awaiting a decision",
                                   detail=f"Proposed by {prop['created_by'].split('@')[0]}", severity="warn", waiting_role="approver",
                                   next_action="DECIDE_PROPOSAL", actionable=code is None,
                                   unavailable={"reason": code, "message": DECIDE_BLOCKER_MESSAGES[code]} if code else None))
            for t in tasks:
                busy = True
                refs = {"task_id": t["task_id"]}
                if t["expires_at"] <= now:
                    items.append(_item("EXPIRED_TASK", t["task_id"], loan=loan, refs=refs, since=t["expires_at"],
                                       headline=f"{_kind_label(t['kind'])} request expired unanswered", severity="warn",
                                       waiting_role="closer", next_action="CREATE_TASK", actionable="CREATE_TASK" in loan["allowed_actions"]))
                    continue
                items.append(_item("COUNTERPARTY_TASK", t["task_id"], loan=loan, refs=refs, since=t["created_at"], due_at=t["expires_at"],
                                   headline=f"{_kind_label(t['kind'])} requested", severity="warn",
                                   waiting_role=TASK_KIND_ROLE.get(t["kind"], "counterparty"),
                                   waiting_principal=t["assignee_principal_id"], next_action="SUBMIT_EVIDENCE", actionable=False))
            if not busy:
                step = _loan_step(loan, ev)
                if step:
                    items.append(step)
    if mine:
        items = [i for i in items if i["actionable_by_me"]]
    items.sort(key=lambda i: (not i["actionable_by_me"], SEVERITY_RANK[i["severity"]], i["due_at"] or "~", i["loan_ref"] or "", i["item_id"]))
    by_severity = {s: sum(1 for i in items if i["severity"] == s) for s in SEVERITY_RANK}
    return {
        "as_of": now,
        "items": items,
        "has_more_loans": nxt is not None,
        "next_cursor": nxt,
        "counts_scope": "page",
        "counts": {"total": len(items), "actionable_by_me": sum(1 for i in items if i["actionable_by_me"]), "by_severity": by_severity},
        "release_allowed": False,
    }


def assigned_tasks(conn: Connection, p: Principal) -> dict[str, Any]:
    authorize(p, "task.read_assigned")
    if p.task_scope_id is not None:
        row = one(conn, """SELECT task_id FROM task WHERE tenant_id = :t AND task_id = :k
                            AND assignee_principal_id = :p AND access_revoked_at IS NULL""",
                  t=p.tenant_id, k=p.task_scope_id, p=p.principal_id)
        return {"items": [task_view(conn, p.tenant_id, p.task_scope_id, peer=True, restricted=True)] if row else []}
    # The assignee's role and organization are part of the predicate, not a post-filter, so an older
    # task still surfaces when newer tasks for other peer organizations exist in the same tenant.
    kinds = [kind for kind, role in TASK_KIND_ROLE.items() if role == p.role]
    items: list[dict[str, Any]] = []
    if kinds:
        # A revoked request is closed to the counterparty on every read, so it must not stay enumerable here.
        query = text("""SELECT t.task_id FROM task t
                        JOIN membership m ON m.tenant_id = t.tenant_id AND m.principal_id = t.assignee_principal_id
                        WHERE t.tenant_id = :t AND t.kind IN :kinds AND t.access_revoked_at IS NULL
                          AND (t.assignee_principal_id = :p OR (m.active = 1 AND m.role = :role AND m.organization_id = :org))
                        ORDER BY t.created_at DESC, t.task_id LIMIT :n""").bindparams(bindparam("kinds", expanding=True, type_=String))
        ids = [row["task_id"] for row in conn.execute(query, {"t": p.tenant_id, "kinds": kinds, "p": p.principal_id,
                                                              "role": p.role, "org": p.organization_id,
                                                              "n": ASSIGNED_TASKS_WINDOW}).mappings()]
        items = _task_views(conn, p.tenant_id, ids, peer=True)
    return {"items": items, "organization_id": p.organization_id, "note": "Counterparties see only tasks assigned to their organization."}


TASK_REQUIREMENTS = {
    "INSURANCE_BINDER": {
        "binder_status": {"type": "string", "required": True, "enum": ["BOUND", "EXCEPTION", "PENDING", "CANCELLED"],
                          "description": "Binder state reported by the insurer."},
        "coverage_amount_minor": {"type": "integer", "required": False, "required_when": {"binder_status": "BOUND"},
                                  "description": "Dwelling coverage in cents. Must be sent when the binder is bound; not needed otherwise."},
        "annual_premium_minor": {"type": "integer", "required": False, "description": "Annual premium in cents. Optional: a binder can be sent without it, bound or not."},
        "effective_date": {"type": "string", "required": False, "required_when": {"binder_status": "BOUND"},
                           "description": "Policy effective date, YYYY-MM-DD. Must be sent when the binder is bound; not needed otherwise."},
        "open_exception": {"type": "string|null", "required": False, "description": "Open underwriting exception code, or null if none."},
    },
    "TITLE_FEE_REVISION": {
        "fee_key": {"type": "string", "required": True, "description": "Fee key exactly as it appears on the current closing disclosure."},
        "amount_minor": {"type": "integer", "required": True, "description": "Revised fee amount in cents."},
        "reason": {"type": "string", "required": False, "description": "Why the fee changed (invoice correction, etc.)."},
    },
}


def task_requirements(kind: str) -> dict[str, Any]:
    if kind not in TASK_REQUIREMENTS:
        raise NotFound("unknown task kind")
    return {"kind": kind, "fields": TASK_REQUIREMENTS[kind]}


def approvals(conn: Connection, p: Principal, status: str | None = None) -> dict[str, Any]:
    authorize(p, "proposal.read")
    where, params = "tenant_id = :t", {"t": p.tenant_id}
    if "*" not in p.loan_scope:
        where += " AND loan_id IN :scope"
        params["scope"] = p.loan_scope
    if status:
        where += " AND status = :status"
        params["status"] = status
    rows = [dict(row) for row in run_loan_query(
        conn, f"SELECT proposal_id, loan_id, status FROM proposal WHERE {where} ORDER BY created_at DESC, proposal_id LIMIT :n",
        {**params, "n": APPROVALS_WINDOW})]
    now = clock.iso()
    # One batched loan read for the page instead of a lookup per proposal.
    loans = {row["loan_id"]: row for row in page_rows(conn, f"""SELECT l.loan_id, l.external_ref, l.current_version,
            l.latest_evaluation_id, {DISCLOSURE_HELD} AS disclosure_held
            FROM loan l WHERE l.tenant_id = :t AND l.loan_id IN :ids""", p.tenant_id, [r["loan_id"] for r in rows])}
    views = proposal_views(conn, p.tenant_id, [r["proposal_id"] for r in rows])
    out = []
    for r in rows:
        if not p.can_see_loan(r["loan_id"]):
            continue
        view = views[r["proposal_id"]]
        loan = loans[r["loan_id"]]
        hold = bool(loan["disclosure_held"])
        # One decision gate: the same predicate the decision endpoint enforces.
        blocker = decide_blocker(p, view, loan, disclosure_hold=hold, now=now)
        view["external_ref"] = loan["external_ref"]
        view["loan_current_version"] = loan["current_version"]
        view["is_fresh"] = (view["status"] == "PENDING_REVIEW" and not hold
                            and loan["current_version"] == view["expected_version"]
                            and loan["latest_evaluation_id"] == view["evaluation_id"])
        view["decide_blocker"] = blocker
        view["decide_blocker_message"] = DECIDE_BLOCKER_MESSAGES.get(blocker) if blocker else None
        view["can_decide"] = view["status"] == "PENDING_REVIEW" and blocker is None
        out.append(view)
    return {"items": out}


def _actions(p: Principal) -> set[str]:
    from ..policy.firewall import ROLE_ACTIONS, role_allows
    return {a for a in ROLE_ACTIONS.get(p.role, ()) if role_allows(p, a)}


def loan_evaluations(conn: Connection, p: Principal, loan_id: str) -> dict[str, Any]:
    authorize_loan(p, "evaluation.read", loan_id)
    get_loan_row(conn, p.tenant_id, loan_id)
    rows = all_rows(conn, """SELECT evaluation_id, loan_version, status, rule_pack_id, result_hash, created_at, created_by FROM evaluation
                             WHERE tenant_id = :t AND loan_id = :l ORDER BY created_at DESC""", t=p.tenant_id, l=loan_id)
    return {"items": rows}


def audit_actor_names(conn: Connection, tenant_id: str, events: list[dict]) -> dict[str, str]:
    """Current display names for this page's actors, separate from the original hash-linked envelopes."""
    ids = {e["actor_ref"].removeprefix("principal:") for e in events if e.get("actor_ref", "").startswith("principal:")}
    return {r["principal_id"]: r["display_name"] for r in page_rows(conn, """
        SELECT m.principal_id, p.display_name FROM membership m JOIN principal p ON p.principal_id = m.principal_id
        WHERE m.tenant_id = :t AND m.principal_id IN :ids""", tenant_id, sorted(ids))}


def audit_export(conn: Connection, p: Principal, loan_id: str) -> dict[str, Any]:
    authorize_loan(p, "audit.read", loan_id)
    loan = get_loan_row(conn, p.tenant_id, loan_id)
    chain = audit.load_chain(conn, p.tenant_id, loan_id)
    verification = audit.verify_loan_chain(conn, p.tenant_id, loan_id)
    head = one(conn, "SELECT last_seq, last_hash FROM audit_chain_head WHERE chain_id = :c", c=audit.chain_id_for(p.tenant_id, loan_id))
    return {
        "format": "mortgage-cp/audit-export/v1",
        "loan_id": loan_id, "external_ref": loan["external_ref"], "current_version": loan["current_version"],
        "exported_at": clock.iso(), "exported_by": p.ref(),
        "head": head, "verification": verification, "items": chain,
        "verify_with": "python tools/verify_audit.py <this file>",
        "integrity_note": "Hash chain is tamper evidence only; not WORM storage, not a signed checkpoint, not legal authorization.",
        "synthetic": True, "release_allowed": False,
    }


def directory(conn: Connection, p: Principal) -> dict[str, Any]:
    authorize(p, "directory.read")
    rows = all_rows(conn, """SELECT m.principal_id, m.role, m.organization_id, p.display_name, p.kind FROM membership m
                             JOIN principal p ON p.principal_id = m.principal_id
                             WHERE m.tenant_id = :t AND m.active = 1 AND m.role IN ('title_peer', 'insurance_peer') AND p.kind = 'human'
                               AND m.task_scope_id IS NULL
                             ORDER BY m.role, m.principal_id""", t=p.tenant_id)
    return {"counterparties": rows, "simulated": True}


def whoami(p: Principal) -> dict[str, Any]:
    return {"principal_id": p.principal_id, "tenant_id": p.tenant_id, "role": p.role, "organization_id": p.organization_id,
            "display_name": p.display_name, "kind": p.kind, "run_id": p.run_id, "loan_scope": list(p.loan_scope),
            "actions": sorted(_actions(p)), "peer": p.role in PEER_ROLES}


# ----------------------------------------------------------------------------- agent-readable status (PRD §18, Tier R)

LIFECYCLE = {"COLLECTING": "PRE_CLOSING_COLLECTION", "EVALUATING": "PRE_CLOSING_COLLECTION", "HELD": "PRE_CLOSING_RECONCILIATION",
             "REVIEW_READY": "PRE_CLOSING_REVIEW", "READY_FOR_EXTERNAL_REVIEW": "READY_FOR_EXTERNAL_REVIEW"}


def _bps(pct: str | None) -> str | None:
    """Percent string → basis points string, exact (Decimal; never a float)."""
    from decimal import Decimal
    return None if pct is None else format(Decimal(pct) * 100, "f")


def loan_status(conn: Connection, p: Principal, loan_id: str) -> dict[str, Any]:
    """retrieve_authorized_loan_status: committed state, its digest, and the deterministic figures behind it."""
    authorize_loan(p, "loan.read", loan_id)
    view = loan_view(conn, p, get_loan_row(conn, p.tenant_id, loan_id))
    ev = get_evaluation(conn, p.tenant_id, view["latest_evaluation_id"]) if view["latest_evaluation_id"] else {}
    amounts = (ev or {}).get("amounts") or {}
    apr = (ev or {}).get("apr") or {}
    boarded = one(conn, "SELECT servicing_account_id FROM servicing_account WHERE tenant_id = :t AND loan_id = :l", t=p.tenant_id, l=loan_id)
    return {
        "loan_id": view["loan_id"], "loan_ref": view["external_ref"], "loan_version": view["version"], "state_digest": view["state_digest"],
        "lifecycle_stage": "BOARDED_TO_SERVICING" if boarded else LIFECYCLE.get(view["readiness"], view["readiness"]),
        "readiness": view["readiness"], "blocking_reason_codes": [b["code"] for b in view["blocking_reasons"]],
        "pending_cures_cents": amounts.get("trid_cure_shortfall_minor"),
        "finance_charge_understatement_cents": amounts.get("finance_charge_understatement_minor"),
        "apr_before_bps": _bps(apr.get("original_pct")), "apr_corrected_bps": _bps(apr.get("computed_pct")),
        "regulatory_accuracy": (ev or {}).get("regulatory_accuracy"),
        "calc_receipt_id": (ev or {}).get("calc_receipt_id"), "evaluation_id": view["latest_evaluation_id"],
        "servicing_account_id": boarded["servicing_account_id"] if boarded else None,
        "release_allowed": False, "is_synthetic_demo": True,
    }


# Tier R = read only; Tier D = reversible draft or intake (no legal obligation changes); Tier C = consequential commit,
# authenticated human only. Agent credentials can never reach Tier C (HUMAN_ONLY_ACTIONS in the policy firewall).
CAPABILITY_TIERS = [
    {"tool": "retrieve_authorized_loan_status", "tier": "R", "endpoint": "GET /v1/loans/{loan_id}/status", "action": "loan.read"},
    {"tool": "retrieve_payment_schedule", "tier": "R", "endpoint": "GET /v1/loans/{loan_id}/payment-schedule", "action": "servicing.read",
     "failure": "409 NOT_BOARDED before a verified closing confirmation"},
    {"tool": "verify_supporting_evidence", "tier": "R/D", "endpoint": "POST /v1/loans/{loan_id}/artifacts", "action": "artifact.upload",
     "failure": "quarantined, hashed (idempotent by SHA-256) and validated before use"},
    {"tool": "submit_borrower_hardship_report", "tier": "D", "endpoint": "POST /v1/servicing/hardship-reports", "action": "hardship.submit",
     "failure": "Idempotency-Key + active consent required; DRAFT_INCOMPLETE with exact missing items"},
    {"tool": "create_assistance_case", "tier": "D", "endpoint": "POST /v1/servicing/assistance-cases", "action": "case.create",
     "failure": "403 POLICY_D2_1_01 unless borrower-initiated or >=30 days past due"},
    {"tool": "request_human_callback", "tier": "D", "endpoint": "POST /v1/servicing/callback-requests", "action": "callback.request",
     "failure": "403 DO_NOT_CONTACT / CONSENT_REQUIRED / OUTSIDE_CONTACT_WINDOW; 409 RETRY_CAP_REACHED"},
    {"tool": "draft_approved_outreach", "tier": "D", "endpoint": "POST /v1/servicing/outreach-drafts", "action": "outreach.draft",
     "failure": "403 PROMISE_LANGUAGE_BLOCKED; drafts are PENDING_HUMAN_REVIEW and never sent"},
    {"tool": "transfer_call_with_context", "tier": "D", "endpoint": None, "action": None,
     "failure": "Voice service (separate repository, PRD §16); not part of this backend"},
    {"tool": "record_human_decision", "tier": "C", "endpoint": "POST /v1/proposals/{proposal_id}/decisions", "action": "proposal.decide",
     "failure": "403 SEGREGATION_OF_DUTIES; 409 STALE_STATE / PROPOSAL_STALE; 409 PROPOSAL_EXPIRED; agents always refused"},
]


def capability_tiers(p: Principal) -> dict[str, Any]:
    from ..policy.firewall import role_allows
    return {"items": [{**c, "allowed_for_you": bool(c["action"]) and role_allows(p, c["action"])} for c in CAPABILITY_TIERS],
            "tiers": {"R": "read only", "D": "reversible draft or intake; no legal obligation changes",
                      "C": "consequential commit; authenticated human only, never an agent credential"}}
