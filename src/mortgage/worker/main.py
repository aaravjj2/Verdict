"""Durable worker: leased jobs, outbox delivery, uncertainty reconciliation, expiry sweeps,
offline-automation resumption, session retention, and a heartbeat for health checks.

Run:   uv run python -m mortgage.worker.main
Check: uv run python -m mortgage.worker.main --check   (exit 0 when a worker heartbeat is fresh)
"""

from __future__ import annotations

import argparse
import os
import random
import signal
import socket
import sys
from datetime import UTC, datetime, timedelta
from threading import Event, Thread
from typing import Any

from .. import automation
from ..automation import engine as automation_engine
from ..adapters.base import (
    DeliveryAdapter,
    DeliveryOutcomeUnknown,
    LocalEventLogAdapter,
    PermanentDeliveryError,
    RefusingPaymentAdapter,
    TransientDeliveryError,
)
from ..db import Database, Settings, all_rows, clock, dumps, execute, loads, new_id, one
from ..errors import DomainError
from ..logs import configure_logging, log
from ..metrics import metrics
from ..policy.firewall import Principal
from ..services import agents, artifacts, audit, events
from ..services.evaluations import run_evaluation
from ..services.loans import DISCLOSURE_HOLD, Ctx, lock_loan

OUTBOX_MAX_ATTEMPTS = 5
AUTOMATION_JOB_ATTEMPTS = 4
HEARTBEAT_STALE_SECONDS = 30


class Worker:
    def __init__(self, db: Database, settings: Settings, adapters: dict[str, DeliveryAdapter] | None = None,
                 worker_id: str | None = None, lease_seconds: int = 30) -> None:
        self.db = db
        self.settings = settings
        self.tenant_mode = "demo" if settings.demo_mode else "workspace"
        self.store = artifacts.open_store(settings, db)
        self.worker_id = worker_id or f"{socket.gethostname()}-{new_id('w')}"
        self.lease_seconds = lease_seconds
        self.adapters: dict[str, DeliveryAdapter] = adapters or {
            "local_event_log": LocalEventLogAdapter(settings.artifact_dir.parent / "outbox" / "events.jsonl"),
            "payment": RefusingPaymentAdapter(),
        }

    def _ctx(self, tenant_id: str, correlation_id: str) -> Ctx:
        return Ctx(self.db, self.settings, Principal("system-worker", tenant_id, "system", "org-system", ("*",), "worker"), correlation_id)

    # ------------------------------------------------------------------ jobs

    def claim(self) -> dict[str, Any] | None:
        exhausted: list[dict[str, Any]] = []
        claimed = None
        lock = "" if self.db.is_sqlite else " FOR UPDATE SKIP LOCKED"
        with self.db.tx() as conn:
            now_dt = clock.now()
            now = clock.iso(now_dt)
            lease = clock.iso(now_dt + timedelta(seconds=self.lease_seconds))
            cands = all_rows(conn, """SELECT job_id FROM job WHERE
                                      ((state = 'QUEUED' AND run_after <= :now)
                                      OR (state = 'RUNNING' AND lease_expires_at < :now))
                                      AND EXISTS (SELECT 1 FROM tenant t WHERE t.tenant_id = job.tenant_id
                                                  AND t.operation_mode = :mode)
                                      ORDER BY created_at LIMIT 5""" + lock,
                             now=now, mode=self.tenant_mode)
            for c in cands:
                n = execute(conn, """UPDATE job SET state = 'RUNNING', lease_owner = :w, lease_expires_at = :lease, attempt = attempt + 1,
                                     updated_at = :now WHERE job_id = :j AND ((state = 'QUEUED' AND run_after <= :now)
                                     OR (state = 'RUNNING' AND lease_expires_at < :now))""", w=self.worker_id, lease=lease, now=now, j=c["job_id"])
                if n == 1:
                    row = one(conn, "SELECT * FROM job WHERE job_id = :j", j=c["job_id"])
                    if row["attempt"] > row["max_attempts"]:
                        exhausted.append(row)
                        continue
                    claimed = row
                    break
        # Buried after the claim commits: it takes a loan lock, which must not be taken while holding other job rows.
        for row in exhausted:
            self._finish(row, "DEAD", error="retry budget exhausted")
        return claimed

    def heartbeat(self, job_id: str) -> bool:
        with self.db.tx() as conn:
            return execute(conn, """UPDATE job SET lease_expires_at = :l
                WHERE job_id = :j AND lease_owner = :w AND state = 'RUNNING' AND lease_expires_at >= :now""",
                           l=clock.iso(clock.now() + timedelta(seconds=self.lease_seconds)), j=job_id, w=self.worker_id,
                           now=clock.iso()) == 1

    def _renew_job_lease(self, job_id: str, stop: Event) -> None:
        while not stop.wait(self.lease_seconds / 3):
            try:
                if not self.heartbeat(job_id):
                    return
            except Exception:
                log.exception("job lease renewal failed", extra={"job_id": job_id})

    def _finish(self, job: dict[str, Any], state: str, error: str | None = None, retry: bool = False) -> None:
        ingest = job["kind"] == "ingest_artifact"
        with self.db.tx() as conn:
            if retry and job["attempt"] < job["max_attempts"]:
                delay = min(2 ** job["attempt"], 60) * random.uniform(0.5, 1.5)
                execute(conn, """UPDATE job SET state = 'QUEUED', lease_owner = NULL, lease_expires_at = NULL, run_after = :ra,
                                     last_error = :e, updated_at = :n
                                     WHERE job_id = :j AND lease_owner = :w AND attempt = :a AND state = 'RUNNING'""",
                        ra=clock.iso(clock.now() + timedelta(seconds=delay)), e=error, n=clock.iso(), j=job["job_id"],
                        w=self.worker_id, a=job["attempt"])
                metrics.inc("job_retries")
                return
            if retry:
                state = "DEAD"
            payload = loads(job["payload_json"]) if ingest and state == "DEAD" else None
            if payload:  # loan before job, the order upload() takes them
                lock_loan(conn, self.db, job["tenant_id"], payload["loan_id"])
            finished = execute(conn, """UPDATE job SET state = :s, last_error = :e, lease_owner = NULL, lease_expires_at = NULL, updated_at = :n
                WHERE job_id = :j AND lease_owner = :w AND attempt = :a AND state = 'RUNNING'""",
                    s=state, e=error, n=clock.iso(), j=job["job_id"], w=self.worker_id, a=job["attempt"])
            if payload and finished:
                artifacts.intake_failed(conn, self._ctx(job["tenant_id"], job["correlation_id"]),
                                        payload["artifact_id"], payload["loan_id"])
            if state == "DEAD":
                metrics.inc("jobs_dead_lettered")

    def handle(self, job: dict[str, Any]) -> dict[str, Any]:
        payload = loads(job["payload_json"])
        ctx = self._ctx(job["tenant_id"], job["correlation_id"])
        if job["kind"] == "ingest_artifact":
            return artifacts.ingest(ctx, self.store, payload["artifact_id"])
        if job["kind"] == "evaluate_loan":
            with self.db.tx() as conn:
                loan = one(conn, "SELECT current_version FROM loan WHERE tenant_id = :t AND loan_id = :l", t=job["tenant_id"], l=payload["loan_id"])
                if loan is None or loan["current_version"] != payload["version"]:
                    return {"skipped": "version superseded"}
                try:
                    ev = run_evaluation(conn, ctx, payload["loan_id"], payload["version"])
                except DomainError as exc:
                    if exc.code == DISCLOSURE_HOLD:
                        return {"skipped": "newer disclosure must be accepted first"}
                    raise
                return {"evaluation_id": ev["evaluation_id"], "status": ev["status"]}
        if job["kind"] == "advance_automation":
            return automation.resume_waiting(self.db, self.settings, job["tenant_id"], payload["run_id"], int(payload["fence"]),
                                             owner=f"worker:{self.worker_id}:{job['job_id']}")
        raise artifacts.PermanentIngestError(f"unknown job kind {job['kind']}")

    def run_job(self, job: dict[str, Any]) -> None:
        stop_renewal = Event()
        renewal = Thread(target=self._renew_job_lease, args=(job["job_id"], stop_renewal), daemon=True)
        renewal.start()
        try:
            result = self.handle(job)
        except (artifacts.PermanentIngestError, DomainError) as exc:
            # Permanent validation failure → dead-letter with sanitized reason.
            self._finish(job, "DEAD", error=f"{type(exc).__name__}: {str(exc)[:200]}")
            log.warning("job dead-lettered", extra={"job_id": job["job_id"], "kind": job["kind"], "correlation_id": job["correlation_id"]})
            return
        except Exception as exc:  # transient / unexpected → bounded retry
            self._finish(job, "QUEUED", error=f"{type(exc).__name__}", retry=True)
            log.warning("job retry scheduled", extra={"job_id": job["job_id"], "kind": job["kind"], "correlation_id": job["correlation_id"]})
            return
        finally:
            stop_renewal.set()
            renewal.join()
        with self.db.tx() as conn:
            execute(conn, """UPDATE job SET state = 'SUCCEEDED', checkpoint_json = :c, lease_owner = NULL,
                lease_expires_at = NULL, updated_at = :n
                WHERE job_id = :j AND lease_owner = :w AND attempt = :a AND state = 'RUNNING'""",
                    c=dumps(result), n=clock.iso(), j=job["job_id"], w=self.worker_id, a=job["attempt"])

    # ------------------------------------------------------------------ outbox

    def _claim_delivery(self) -> dict[str, Any] | None:
        now = clock.iso()
        token = new_id("delivery")
        with self.db.tx() as conn:
            lock = "" if self.db.is_sqlite else " FOR UPDATE SKIP LOCKED"
            row = one(conn, """SELECT * FROM outbox WHERE state = 'PENDING' AND claim_token IS NULL
                AND (run_after IS NULL OR run_after <= :now)
                AND EXISTS (SELECT 1 FROM tenant t WHERE t.tenant_id = outbox.tenant_id AND t.operation_mode = :mode)
                ORDER BY created_at, outbox_id LIMIT 1""" + lock, now=now, mode=self.tenant_mode)
            if row is None:
                return None
            lease = clock.iso(clock.now() + timedelta(seconds=self.lease_seconds))
            execute(conn, """UPDATE outbox SET claim_token = :token, claim_expires_at = :lease,
                attempts = attempts + 1, updated_at = :now WHERE tenant_id = :t AND outbox_id = :o""",
                    token=token, lease=lease, now=now, t=row["tenant_id"], o=row["outbox_id"])
            return {**row, "claim_token": token, "attempts": row["attempts"] + 1}

    def _finish_delivery(self, row: dict[str, Any], state: str, *, request_id: str | None = None,
                         error: str | None = None, retry_at: str | None = None) -> bool:
        with self.db.tx() as conn:
            changed = execute(conn, """UPDATE outbox SET state = :s, provider_request_id = :p, last_error = :e,
                updated_at = :n, run_after = :r, claim_token = NULL, claim_expires_at = NULL
                WHERE tenant_id = :t AND outbox_id = :o AND state = 'PENDING' AND claim_token = :token""",
                              s=state, p=request_id, e=error, n=clock.iso(), r=retry_at,
                              t=row["tenant_id"], o=row["outbox_id"], token=row["claim_token"])
            if changed != 1:
                return False
            if state == "UNCERTAIN":
                ev = one(conn, "SELECT loan_id, loan_version FROM domain_event WHERE tenant_id = :t AND event_id = :e",
                         t=row["tenant_id"], e=row["event_id"])
                if ev:
                    events.emit(conn, self.db, tenant_id=row["tenant_id"], loan_id=ev["loan_id"], event_type="delivery.uncertain",
                                loan_version=ev["loan_version"], actor_ref="principal:system-worker", correlation_id=new_id("corr"),
                                causation_id=row["event_id"], payload={"outbox_id": row["outbox_id"]}, outbox_destination=None)
                metrics.inc("external_uncertain")
            return True

    def _recover_deliveries(self, limit: int) -> None:
        with self.db.read() as conn:
            expired = all_rows(conn, """SELECT * FROM outbox WHERE state = 'PENDING' AND claim_expires_at < :now
                AND EXISTS (SELECT 1 FROM tenant t WHERE t.tenant_id = outbox.tenant_id AND t.operation_mode = :mode)
                ORDER BY claim_expires_at LIMIT :n""", now=clock.iso(), n=limit, mode=self.tenant_mode)
        for row in expired:
            self._finish_delivery(row, "UNCERTAIN", error="delivery claim expired before outcome was recorded")

    def deliver_outbox(self, limit: int = 50) -> int:
        self._recover_deliveries(limit)
        delivered = 0
        for _ in range(limit):
            row = self._claim_delivery()
            if row is None:
                break
            adapter = self.adapters.get(row["destination"])
            state, req_id, err, retry_at = "DELIVERED", None, None, None
            try:
                if adapter is None:
                    raise PermanentDeliveryError("no adapter for destination")
                req_id = adapter.deliver(row["idempotency_key"], loads(row["payload_json"]))
                if not req_id:
                    raise DeliveryOutcomeUnknown()
            except TransientDeliveryError:
                err = "transport failed before write"
                state = "DEAD" if row["attempts"] >= OUTBOX_MAX_ATTEMPTS else "PENDING"
                if state == "PENDING":
                    delay = min(2 ** row["attempts"], 60) * random.uniform(0.5, 1.5)
                    retry_at = clock.iso(clock.now() + timedelta(seconds=delay))
            except DeliveryOutcomeUnknown:
                state, err = "UNCERTAIN", "timeout after possible write; reconciliation required"
            except PermanentDeliveryError:
                state, err = "DEAD", "adapter rejected configuration or credentials"
            except Exception:
                state, err = "UNCERTAIN", "adapter failed without a confirmed outcome"
            if self._finish_delivery(row, state, request_id=req_id, error=err, retry_at=retry_at) and state == "DELIVERED":
                delivered += 1
        return delivered

    def reconcile_uncertain(self, limit: int = 100) -> int:
        """Resolve UNCERTAIN deliveries by provider readback. Never re-sends."""
        fixed = 0
        with self.db.read() as conn:
            rows = all_rows(conn, """SELECT * FROM outbox WHERE state = 'UNCERTAIN'
                AND EXISTS (SELECT 1 FROM tenant t WHERE t.tenant_id = outbox.tenant_id AND t.operation_mode = :mode)
                ORDER BY updated_at, outbox_id LIMIT :n""", n=limit, mode=self.tenant_mode)
        for r in rows:
            adapter = self.adapters.get(r["destination"])
            try:
                req_id = adapter.readback(r["idempotency_key"]) if adapter else None
            except Exception:
                metrics.inc("outbox_readback_failures")
                req_id = None
            with self.db.tx() as conn:
                if req_id:
                    fixed += execute(conn, """UPDATE outbox SET state = 'DELIVERED', provider_request_id = :p, last_error = NULL,
                        updated_at = :n WHERE tenant_id = :t AND outbox_id = :o AND state = 'UNCERTAIN'""",
                                     p=req_id, n=clock.iso(), t=r["tenant_id"], o=r["outbox_id"])
                else:
                    # Rotate unresolved rows so they cannot starve later delivery readbacks.
                    execute(conn, """UPDATE outbox SET updated_at = :n WHERE tenant_id = :t AND outbox_id = :o
                        AND state = 'UNCERTAIN' AND updated_at = :previous""",
                            n=clock.iso(), t=r["tenant_id"], o=r["outbox_id"], previous=r["updated_at"])
        return fixed

    # ------------------------------------------------------------------ sweeps

    def sweep_expired(self, limit: int = 200) -> dict[str, int]:
        now = clock.iso()
        counts = {"proposals": 0, "tasks": 0, "agent_runs": 0}
        ended = ", ".join(f"'{s}'" for s in sorted(agents.TERMINAL))
        with self.db.read() as conn:
            proposals = all_rows(conn, """SELECT * FROM proposal WHERE status = 'PENDING_REVIEW' AND expires_at < :n
                AND EXISTS (SELECT 1 FROM tenant t WHERE t.tenant_id = proposal.tenant_id AND t.operation_mode = :mode)
                ORDER BY expires_at LIMIT :l""", n=now, l=limit, mode=self.tenant_mode)
            tasks = all_rows(conn, """SELECT * FROM task WHERE state IN ('CREATED', 'INVITED') AND expires_at < :n
                AND EXISTS (SELECT 1 FROM tenant t WHERE t.tenant_id = task.tenant_id AND t.operation_mode = :mode)
                ORDER BY expires_at LIMIT :l""", n=now, l=limit, mode=self.tenant_mode)
            runs = all_rows(conn, f"""SELECT tenant_id, run_id FROM agent_run WHERE state NOT IN ({ended}) AND deadline_at <= :n
                AND EXISTS (SELECT 1 FROM tenant t WHERE t.tenant_id = agent_run.tenant_id AND t.operation_mode = :mode)
                ORDER BY deadline_at LIMIT :l""", n=now, l=limit, mode=self.tenant_mode)
        for p in proposals:
            with self.db.tx() as conn:
                tx_now = clock.iso()
                loan = lock_loan(conn, self.db, p["tenant_id"], p["loan_id"])
                if execute(conn, """UPDATE proposal SET status = 'EXPIRED', status_reason = 'approval window elapsed', updated_at = :n
                    WHERE tenant_id = :t AND proposal_id = :p AND status = 'PENDING_REVIEW' AND expires_at < :n""",
                           n=tx_now, t=p["tenant_id"], p=p["proposal_id"]) != 1:
                    continue
                corr = new_id("corr")
                env = audit.append(conn, self.db, tenant_id=p["tenant_id"], loan_id=p["loan_id"], event_type="proposal.expired",
                                   actor_ref="principal:system-worker", correlation_id=corr, intent_hash=p["intent_hash"],
                                   details={"proposal_id": p["proposal_id"]})
                events.emit(conn, self.db, tenant_id=p["tenant_id"], loan_id=p["loan_id"], event_type="proposal.expired",
                            loan_version=loan["current_version"], actor_ref="principal:system-worker", correlation_id=corr,
                            causation_id=env["event_id"], payload={"proposal_id": p["proposal_id"], "status": "EXPIRED"})
                counts["proposals"] += 1
        for t in tasks:
            with self.db.tx() as conn:
                tx_now = clock.iso()
                loan = lock_loan(conn, self.db, t["tenant_id"], t["loan_id"])
                if execute(conn, """UPDATE task SET state = 'EXPIRED', updated_at = :n
                    WHERE tenant_id = :t AND task_id = :k AND state IN ('CREATED', 'INVITED') AND expires_at < :n""",
                           n=tx_now, t=t["tenant_id"], k=t["task_id"]) != 1:
                    continue
                corr = new_id("corr")
                env = audit.append(conn, self.db, tenant_id=t["tenant_id"], loan_id=t["loan_id"], event_type="task.expired",
                                   actor_ref="principal:system-worker", correlation_id=corr, details={"task_id": t["task_id"]})
                events.emit(conn, self.db, tenant_id=t["tenant_id"], loan_id=t["loan_id"], event_type="task.expired",
                            loan_version=loan["current_version"], actor_ref="principal:system-worker", correlation_id=corr,
                            causation_id=env["event_id"], payload={"task_id": t["task_id"]})
                counts["tasks"] += 1
        for r in runs:
            with self.db.tx() as conn:
                run = one(conn, "SELECT * FROM agent_run WHERE tenant_id = :t AND run_id = :r" + self.db.for_update(),
                          t=r["tenant_id"], r=r["run_id"])
                if run is None or run["state"] in agents.TERMINAL or clock.iso() < run["deadline_at"]:
                    continue
                # Reuse _finish so state, outcome, token revocation, and audit/domain events match invoke().
                agents._finish(conn, self._ctx(run["tenant_id"], new_id("corr")), run, "FAILED", "DEADLINE_EXCEEDED")
                counts["agent_runs"] += 1
        return counts

    def sweep_sessions(self, limit: int = 100) -> dict[str, int]:
        """Retention for expired sandbox sessions: delete their credentials and deactivate their identities.

        Strictly per session tenant. Locks ``demo_session`` first (same Level-4 lock as resource quotas
        and lease acquisition) so a concurrent run creation, lease acquisition or sibling sweeper cannot
        race retirement. Loan versions, evaluations, decisions and the audit chain are immutable and stay.
        """
        counts = {"ended": 0, "kept_live": 0}
        if self.tenant_mode != "demo" and not self.settings.showcase_mode:
            return counts
        now = clock.iso()
        with self.db.read() as conn:
            due = all_rows(conn, """SELECT session_id, tenant_id FROM demo_session WHERE expires_at < :n AND ended_at IS NULL
                                    ORDER BY expires_at LIMIT :l""", n=now, l=limit)
        for s in due:
            with self.db.tx() as conn:
                ds = one(conn, "SELECT session_id, tenant_id, expires_at, ended_at FROM demo_session WHERE session_id = :s" + self.db.for_update(),
                         s=s["session_id"])
                tx_now = clock.iso()
                if ds is None or ds["ended_at"] is not None or ds["expires_at"] >= tx_now:
                    continue
                live = one(conn, "SELECT COUNT(*) AS n FROM credential WHERE tenant_id = :t AND revoked = 0 AND expires_at >= :n",
                           t=ds["tenant_id"], n=tx_now)["n"]
                leased = one(conn, """SELECT COUNT(*) AS n FROM automation_state WHERE tenant_id = :t AND lease_owner IS NOT NULL
                                      AND lease_expires_at >= :n""", t=ds["tenant_id"], n=tx_now)["n"]
                # A request or sign-in still running holds one of these rows: leave the session for the next pass, never wait.
                skip = "" if self.db.is_sqlite else " FOR UPDATE SKIP LOCKED"
                busy = False
                for rows in ("SELECT principal_id FROM membership WHERE tenant_id = :t", "SELECT token_hash FROM credential WHERE tenant_id = :t"):
                    busy = busy or len(all_rows(conn, rows + skip, t=ds["tenant_id"])) < len(all_rows(conn, rows, t=ds["tenant_id"]))
                if live or leased or busy:
                    counts["kept_live"] += 1
                    continue
                execute(conn, "DELETE FROM credential WHERE tenant_id = :t AND (revoked = 1 OR expires_at < :n)", t=ds["tenant_id"], n=tx_now)
                execute(conn, "UPDATE membership SET active = 0 WHERE tenant_id = :t", t=ds["tenant_id"])
                if execute(conn, "UPDATE demo_session SET ended_at = :n WHERE session_id = :s AND ended_at IS NULL",
                           n=tx_now, s=ds["session_id"]) == 1:
                    counts["ended"] += 1
        if counts["ended"]:
            metrics.inc("sessions_retired", counts["ended"])
        return counts

    def sweep_rate_windows(self) -> int:
        with self.db.tx() as conn:
            return execute(conn, "DELETE FROM rate_window WHERE window_start < :c", c=clock.iso(clock.now() - timedelta(hours=2)))

    # ------------------------------------------------------------------ offline automation

    def wake_automation(self, limit: int = 50) -> int:
        """Queue one resume job per waiting run that has an unseen relevant event. The dedupe key is the
        run's fence, so repeated scans and duplicate events for the same state queue a single job."""
        queued = 0
        for s in automation.due_for_resume(self.db, limit):
            dead = False
            with self.db.tx() as conn:
                key = f"automation:{s['tenant_id']}:{s['run_id']}:{s['fence']}"
                job = one(conn, "SELECT job_id, state FROM job WHERE dedupe_key = :k", k=key)
                if job:
                    dead = job["state"] == "DEAD"
                else:
                    events.enqueue_job(conn, tenant_id=s["tenant_id"], kind="advance_automation", dedupe_key=key,
                                       payload={"run_id": s["run_id"], "loan_id": s["loan_id"], "fence": s["fence"], "wake_seq": s.get("wake_seq")},
                                       correlation_id=new_id("corr"), max_attempts=AUTOMATION_JOB_ATTEMPTS)
                    queued += 1
            if dead:
                # Exit the transaction above before _mark acquires its own SQLite write lock.
                automation_engine._mark(self.db, s["tenant_id"], s["run_id"], s["fence"], "RESUME_LIMIT",
                                        "Automatic resume failed; continue it from the workspace.")
        return queued

    # ------------------------------------------------------------------ liveness

    def beat(self, state: str = "RUNNING", detail: dict[str, Any] | None = None) -> None:
        now = clock.iso()
        with self.db.tx() as conn:
            execute(conn, """INSERT INTO worker_heartbeat (worker_id, hostname, state, started_at, beat_at, detail_json)
                VALUES (:w, :h, :s, :n, :n, :d) ON CONFLICT (worker_id) DO UPDATE
                SET state = :s, beat_at = :n, detail_json = :d""",
                    w=self.worker_id, h=socket.gethostname(), s=state, n=now, d=dumps(detail or {}))

    def run_until_idle(self, max_jobs: int = 100, stop: Event | None = None) -> int:
        n = 0
        while n < max_jobs and not (stop is not None and stop.is_set()):
            job = self.claim()
            if job is None:
                break
            self.run_job(job)
            n += 1
        self.deliver_outbox()
        return n

    def tick(self, stop: Event | None = None) -> dict[str, Any]:
        """One pass of the loop. Each part runs even if an earlier one failed."""
        detail: dict[str, Any] = {}
        for name, step in (("woken", self.wake_automation), ("jobs", lambda: self.run_until_idle(stop=stop)),
                           ("reconciled", self.reconcile_uncertain), ("expired", self.sweep_expired),
                           ("sessions", self.sweep_sessions), ("rate_windows", self.sweep_rate_windows)):
            if stop is not None and stop.is_set():
                break
            try:
                detail[name] = step()
            except Exception:
                detail[name] = "error"
                metrics.inc("worker_loop_errors")
                log.exception("worker loop error", extra={"worker_id": self.worker_id, "step": name})
        return detail

    def run_forever(self, poll_seconds: float = 1.0, stop: Event | None = None) -> None:
        """Loop until ``stop`` is set. Shutdown is graceful: the job in hand finishes and records its
        outcome, nothing new is claimed, and the heartbeat ends as STOPPED."""
        log.info("worker started", extra={"worker_id": self.worker_id})
        stop = stop or Event()
        self.beat("RUNNING", {"poll_seconds": poll_seconds})
        while not stop.is_set():
            detail = self.tick(stop)
            try:
                self.beat("STOPPING" if stop.is_set() else "RUNNING", detail)
            except Exception:
                log.exception("worker heartbeat failed", extra={"worker_id": self.worker_id})
            stop.wait(poll_seconds)
        try:
            self.beat("STOPPED", {"reason": "stop requested"})
        except Exception:  # pragma: no cover - the database may be gone at shutdown
            log.exception("worker final heartbeat failed", extra={"worker_id": self.worker_id})
        log.info("worker stopped", extra={"worker_id": self.worker_id})


def worker_health(db: Database, stale_seconds: int = HEARTBEAT_STALE_SECONDS) -> dict[str, Any]:
    """Aggregate liveness for probes. No host names or worker ids leave this function."""
    now = clock.now()
    cutoff = clock.iso(now - timedelta(seconds=stale_seconds))
    with db.read() as conn:
        beats = all_rows(conn, "SELECT state, beat_at FROM worker_heartbeat")
        dead = one(conn, "SELECT COUNT(*) AS n FROM job WHERE state = 'DEAD'")["n"]
        queued = one(conn, "SELECT COUNT(*) AS n, MIN(run_after) AS oldest FROM job WHERE state = 'QUEUED' AND run_after <= :n",
                     n=clock.iso(now))
        uncertain = one(conn, "SELECT COUNT(*) AS n FROM outbox WHERE state = 'UNCERTAIN'")["n"]
    fresh = [b for b in beats if b["state"] == "RUNNING" and b["beat_at"] >= cutoff]
    newest = max((b["beat_at"] for b in beats if b["state"] == "RUNNING"), default=None)
    oldest_age = None
    if queued["oldest"]:
        oldest = datetime.strptime(queued["oldest"], "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=UTC)
        oldest_age = round((now - oldest).total_seconds(), 1)
    return {"status": "ok" if fresh else "stale" if beats else "none", "running_workers": len(fresh), "newest_beat_at": newest,
            "dead_jobs": dead, "due_jobs": queued["n"], "oldest_due_job_age_seconds": oldest_age, "uncertain_deliveries": uncertain}


def install_signal_handlers(stop: Event) -> None:
    """SIGTERM (container stop) and SIGINT (Ctrl+C) request a graceful stop; SIGBREAK too on Windows."""
    def request_stop(signum, _frame):
        log.info("worker stop requested", extra={"signal": signum})
        stop.set()
    for name in ("SIGTERM", "SIGINT", "SIGBREAK"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), request_stop)


def main(argv: list[str] | None = None) -> None:  # pragma: no cover - process entry point
    ap = argparse.ArgumentParser(prog="mortgage.worker.main")
    ap.add_argument("--check", action="store_true", help="print worker health as JSON; exit 0 only if a heartbeat is fresh")
    ap.add_argument("--poll-seconds", type=float, default=float(os.environ.get("WORKER_POLL_SECONDS", "1.0")))
    args = ap.parse_args(argv)
    configure_logging()
    settings = Settings.from_env()
    db = Database(settings.database_url)
    if args.check:
        health = worker_health(db)
        print(dumps(health))
        sys.exit(0 if health["status"] == "ok" else 1)
    db.migrate()
    stop = Event()
    install_signal_handlers(stop)
    Worker(db, settings).run_forever(poll_seconds=args.poll_seconds, stop=stop)


if __name__ == "__main__":  # pragma: no cover
    main()
