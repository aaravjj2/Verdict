"""Rule-pack loading and selection.

Packs are immutable after load (digest-checked, DB trigger). Selection is by the
relevant event date and product, never "latest available". No pack → no decision.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from sqlalchemy import Connection

from ..canonical import DOMAIN_RULE_PACK, domain_hash
from ..db import ROOT, all_rows, clock, dumps, execute, insert, loads, one
from ..errors import Conflict, Invalid

PACK_DIR = ROOT / "fixtures" / "policy"
USABLE_STATUSES = {"APPROVED_FOR_SYNTHETIC_DEMO", "APPROVED"}
REQUIRED = ["rule_pack_id", "version", "jurisdiction", "product_scope", "effective_from", "approved_by",
            "source_uri", "test_suite_version", "status", "rules", "params", "allowed_actions"]


def pack_digest(body: dict[str, Any]) -> str:
    return domain_hash(DOMAIN_RULE_PACK, body)


def load_packs(conn: Connection, directory: Path = PACK_DIR) -> list[str]:
    if conn.dialect.name == "postgresql":  # copies of the server that start together take turns; readers never wait
        execute(conn, "LOCK TABLE rule_pack IN SHARE ROW EXCLUSIVE MODE")
    loaded = []
    for path in sorted(directory.glob("*.json")):
        body = json.loads(path.read_text(encoding="utf-8"))
        missing = [k for k in REQUIRED if k not in body]
        if missing:
            raise Invalid(f"rule pack {path.name} missing {missing}")
        digest = pack_digest(body)
        existing = one(conn, "SELECT source_digest FROM rule_pack WHERE rule_pack_id = :id", id=body["rule_pack_id"])
        if existing:
            if existing["source_digest"] != digest:
                raise Conflict(f"rule pack {body['rule_pack_id']} changed after approval; publish a new pack id")
            continue
        insert(conn, "rule_pack", {
            "rule_pack_id": body["rule_pack_id"], "version": body["version"], "jurisdiction": body["jurisdiction"],
            "product_scope_json": dumps(body["product_scope"]), "effective_from": body["effective_from"],
            "effective_to": body.get("effective_to"), "approved_by": body["approved_by"], "source_uri": body["source_uri"],
            "source_digest": digest, "test_suite_version": body["test_suite_version"], "status": body["status"],
            "body_json": dumps(body), "loaded_at": clock.iso(),
        })
        loaded.append(body["rule_pack_id"])
    return loaded


def _row_to_pack(row: dict[str, Any]) -> dict[str, Any]:
    body = loads(row["body_json"])
    if pack_digest(body) != row["source_digest"]:
        # Integrity failure: treat as unavailable (fail closed).
        return {}
    return {**body, "body_hash": row["source_digest"]}


def get_pack(conn: Connection, rule_pack_id: str) -> dict[str, Any] | None:
    row = one(conn, "SELECT * FROM rule_pack WHERE rule_pack_id = :id", id=rule_pack_id)
    pack = _row_to_pack(row) if row else None
    return pack or None


def applicable(pack: dict[str, Any], product_type: str, event_date: str) -> bool:
    return (
        pack.get("status") in USABLE_STATUSES
        and product_type in pack.get("product_scope", [])
        and pack["effective_from"] <= event_date
        and (pack.get("effective_to") is None or event_date < pack["effective_to"])
    )


def earliest_date(conn: Connection, product_type: str) -> str | None:
    """The first closing date any usable pack covers."""
    packs = (_row_to_pack(r) for r in all_rows(conn, "SELECT * FROM rule_pack"))
    return min((p["effective_from"] for p in packs if p and applicable(p, product_type, p["effective_from"])), default=None)


def select_pack(conn: Connection, product_type: str, event_date: str, requested: str | None = None) -> dict[str, Any] | None:
    if requested:
        pack = get_pack(conn, requested)
        if pack is None or not applicable(pack, product_type, event_date):
            return None
        return pack
    candidates = [p for p in (_row_to_pack(r) for r in all_rows(conn, "SELECT * FROM rule_pack")) if p and applicable(p, product_type, event_date)]
    if not candidates:
        return None
    if len({c["effective_from"] for c in candidates}) != len(candidates):
        return None  # ambiguous selection → no decision
    return max(candidates, key=lambda p: p["effective_from"])
