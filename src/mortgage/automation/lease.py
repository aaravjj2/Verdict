"""Database lease with a fencing token for one offline automation run.

Only the holder of an unexpired lease may advance a run. Acquiring increments the run's fence.
The holder passes its lease into the gateway (``Ctx.fence``), which re-checks owner, fence and
expiry inside the same transaction as each write, so a process that stalled past its lease
(paused, partitioned, or simply slow) cannot commit after another process took over.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta
from typing import Any

from sqlalchemy import Connection

from ..db import Database, clock, dumps, execute, one
from ..errors import Conflict

LEASE_SECONDS = 30


class LeaseLost(Conflict):
    def __init__(self, message: str = "another process now holds this run's automation lease") -> None:
        super().__init__(message, code="LEASE_LOST")


class _LeaseRefused(Exception):
    pass


def _lock_state(conn: Connection, db: Database, tenant_id: str, run_id: str) -> dict[str, Any] | None:
    return one(conn, "SELECT lease_owner, lease_expires_at, fence FROM automation_state WHERE tenant_id = :t AND run_id = :r"
               + db.for_update(), t=tenant_id, r=run_id)


@dataclass(frozen=True)
class Lease:
    db: Database
    tenant_id: str
    run_id: str
    owner: str
    fence: int
    seconds: int = LEASE_SECONDS

    def check(self, conn: Connection) -> None:
        """Raise LeaseLost unless this lease is still the current, unexpired one. Call inside the write's transaction."""
        row = _lock_state(conn, self.db, self.tenant_id, self.run_id)
        now = clock.iso()
        if row is None or row["lease_owner"] != self.owner or row["fence"] != self.fence or (row["lease_expires_at"] or "") < now:
            raise LeaseLost()

    def renew(self) -> None:
        with self.db.tx() as conn:
            _lock_state(conn, self.db, self.tenant_id, self.run_id)
            ds = one(conn, "SELECT ended_at FROM demo_session WHERE tenant_id = :t" + self.db.for_update(), t=self.tenant_id)
            if ds is not None and ds["ended_at"] is not None:
                raise LeaseLost()
            now_dt = clock.now()
            now = clock.iso(now_dt)
            n = execute(conn, """UPDATE automation_state SET lease_expires_at = :exp
                WHERE tenant_id = :t AND run_id = :r AND lease_owner = :o AND fence = :f AND lease_expires_at >= :now""",
                        exp=clock.iso(now_dt + timedelta(seconds=self.seconds)), t=self.tenant_id, r=self.run_id,
                        o=self.owner, f=self.fence, now=now)
            if n != 1:
                raise LeaseLost()

    def release(self, result: dict[str, Any] | None, *, event_cursor: int | None, resumed: bool, error: str | None = None) -> bool:
        """Record where the run stopped and give the lease up. ``result`` None keeps the previous
        status (the advance failed unexpectedly). False if the lease was already lost or expired."""
        params: dict[str, Any] = {"t": self.tenant_id, "r": self.run_id, "o": self.owner, "f": self.fence,
                                  "e": error, "c": event_cursor,
                                  "inc": 1 if resumed and error is None and result is not None else 0}
        sets = "last_error = :e, resumes = resumes + :inc, event_cursor = COALESCE(:c, event_cursor)"
        if result is not None:
            sets += ", status = :s, message = :m, pending_json = :p, waiting_json = :w"
            params.update(s=result["status"], m=(result.get("message") or "")[:2000],
                          p=dumps(result["pending"]) if result.get("pending") else None,
                          w=dumps(result["waiting"]) if result.get("waiting") else None)
        with self.db.tx() as conn:
            _lock_state(conn, self.db, self.tenant_id, self.run_id)
            params["now"] = clock.iso()
            return execute(conn, f"""UPDATE automation_state SET {sets}, lease_owner = NULL, lease_expires_at = NULL, updated_at = :now
                WHERE tenant_id = :t AND run_id = :r AND lease_owner = :o AND fence = :f AND lease_expires_at >= :now""", **params) == 1


def acquire(db: Database, tenant_id: str, run_id: str, loan_id: str, owner: str, seconds: int = LEASE_SECONDS,
            expect_fence: int | None = None) -> Lease | None:
    """Take the run's lease if nobody holds an unexpired one (and, with ``expect_fence``, only if the
    run is still in the state the caller saw). Returns None otherwise."""
    try:
        with db.tx() as conn:
            execute(conn, """INSERT INTO automation_state (tenant_id, run_id, loan_id, status, event_cursor, resumes, fence, created_at, updated_at)
                VALUES (:t, :r, :l, 'NEW', 0, 0, 0, :now, :now) ON CONFLICT (tenant_id, run_id) DO NOTHING""",
                    t=tenant_id, r=run_id, l=loan_id, now=clock.iso())
            _lock_state(conn, db, tenant_id, run_id)
            ds = one(conn, "SELECT ended_at FROM demo_session WHERE tenant_id = :t" + db.for_update(), t=tenant_id)
            if ds is not None and ds["ended_at"] is not None:
                raise _LeaseRefused()
            now_dt = clock.now()
            now = clock.iso(now_dt)
            n = execute(conn, """UPDATE automation_state SET lease_owner = :o, lease_expires_at = :exp, fence = fence + 1, updated_at = :now
                WHERE tenant_id = :t AND run_id = :r AND (lease_owner IS NULL OR lease_expires_at < :now)"""
                        + ("" if expect_fence is None else " AND fence = :ef"),
                        o=owner, exp=clock.iso(now_dt + timedelta(seconds=seconds)), now=now, t=tenant_id, r=run_id, ef=expect_fence)
            if n != 1:
                return None
            fence = one(conn, "SELECT fence FROM automation_state WHERE tenant_id = :t AND run_id = :r", t=tenant_id, r=run_id)["fence"]
    except _LeaseRefused:
        return None
    return Lease(db, tenant_id, run_id, owner, fence, seconds)


def read_state(conn: Connection, tenant_id: str, run_id: str) -> dict[str, Any] | None:
    return one(conn, "SELECT * FROM automation_state WHERE tenant_id = :t AND run_id = :r", t=tenant_id, r=run_id)
