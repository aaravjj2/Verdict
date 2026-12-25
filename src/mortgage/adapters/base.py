"""Constrained delivery adapters. Adapters accept only already-approved outbox
payloads; they have no shell, model or general network access."""

from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any, Protocol


class TransientDeliveryError(Exception):
    """Safe to retry (e.g. read failure before any write)."""


class PermanentDeliveryError(Exception):
    """Validation / configuration failure: dead-letter, operator intervention."""


class DeliveryOutcomeUnknown(Exception):
    """Timeout after a write may have happened: mark UNCERTAIN, reconcile, never blind-retry."""


class DeliveryAdapter(Protocol):
    name: str

    def deliver(self, idempotency_key: str, payload: dict[str, Any]) -> str: ...

    def readback(self, idempotency_key: str) -> str | None: ...


class LocalEventLogAdapter:
    """Appends delivered events to a local JSONL file. Local only; no egress."""

    name = "local_event_log"

    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = threading.Lock()

    def _index(self) -> dict[str, str]:
        if not self.path.exists():
            return {}
        out: dict[str, str] = {}
        for raw in self.path.read_bytes().split(b"\n"):
            if not raw.strip():
                continue
            try:
                rec = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                continue
            if not isinstance(rec, dict):
                continue
            key, req_id = rec.get("idempotency_key"), rec.get("provider_request_id")
            if isinstance(key, str) and key and isinstance(req_id, str) and req_id:
                out[key] = req_id
        return out

    def deliver(self, idempotency_key: str, payload: dict[str, Any]) -> str:
        with self._lock:
            idx = self._index()
            if idempotency_key in idx:  # consumer-side dedupe
                return idx[idempotency_key]
            self.path.parent.mkdir(parents=True, exist_ok=True)
            max_num = max(
                (int(v[6:]) for v in idx.values() if v.startswith("local-") and v[6:].isdigit()),
                default=0,
            )
            req_id = f"local-{max(len(idx), max_num) + 1:08d}"
            prefix = ""
            if self.path.exists() and self.path.stat().st_size > 0:
                with self.path.open("rb") as fh:
                    fh.seek(-1, 2)
                    if fh.read(1) != b"\n":
                        prefix = "\n"
            record = json.dumps({"idempotency_key": idempotency_key, "provider_request_id": req_id, "payload": payload}, sort_keys=True)
            with self.path.open("a", encoding="utf-8") as fh:
                fh.write(f"{prefix}{record}\n")
            return req_id

    def readback(self, idempotency_key: str) -> str | None:
        with self._lock:
            return self._index().get(idempotency_key)


class RefusingPaymentAdapter:
    """There is no payment capability in the MVP. Any call is a defect and is counted."""

    name = "payment"

    def __init__(self) -> None:
        self.calls = 0

    def deliver(self, idempotency_key: str, payload: dict[str, Any]) -> str:
        self.calls += 1
        raise PermanentDeliveryError("payment initiation is prohibited in this build")

    def readback(self, idempotency_key: str) -> str | None:
        return None
