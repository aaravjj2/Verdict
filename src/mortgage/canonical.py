"""Canonical serialization and domain-separated hashing.

Canonical form: JSON restricted to str / int / bool / None / list / dict with
string keys, keys sorted, no insignificant whitespace, UTF-8. For this restricted
type set the output is RFC 8785 (JCS) compatible for ASCII keys. Floats are
rejected outright so that no binary floating point ever reaches a hash or a
financial value — rates travel as decimal strings.
"""

from __future__ import annotations

import hashlib
import json
from typing import Any

# Domain-separation tags: a hash computed for one purpose can never be replayed
# as a hash for another purpose.
DOMAIN_INTENT = "mortgage-cp/intent/v1"
DOMAIN_AUDIT = "mortgage-cp/audit/v1"
DOMAIN_SNAPSHOT = "mortgage-cp/snapshot/v1"
DOMAIN_EVAL_INPUT = "mortgage-cp/evaluation-input/v1"
DOMAIN_EVAL_RESULT = "mortgage-cp/evaluation-result/v1"
DOMAIN_REQUEST = "mortgage-cp/request/v1"
DOMAIN_RULE_PACK = "mortgage-cp/rule-pack/v1"


class CanonicalizationError(ValueError):
    pass


def _check(value: Any, path: str = "$") -> None:
    if isinstance(value, str):
        if not value.isascii():
            try:
                value.encode("utf-8")
            except UnicodeEncodeError:
                raise CanonicalizationError(f"text that is not valid Unicode at {path}") from None
        return
    if value is None or isinstance(value, bool):
        return
    if isinstance(value, int):
        return
    if isinstance(value, float):
        raise CanonicalizationError(f"float not permitted in canonical data at {path}")
    if isinstance(value, (list, tuple)):
        for i, v in enumerate(value):
            _check(v, f"{path}[{i}]")
        return
    if isinstance(value, dict):
        for k, v in value.items():
            if not isinstance(k, str):
                raise CanonicalizationError(f"non-string key at {path}")
            _check(k, path)
            _check(v, f"{path}.{k}")
        return
    raise CanonicalizationError(f"unsupported type {type(value).__name__} at {path}")


def canonical_json(value: Any) -> str:
    _check(value)
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def domain_hash(domain: str, value: Any) -> str:
    """SHA-256 over `domain || 0x00 || canonical_json(value)`, hex encoded."""
    payload = domain.encode("utf-8") + b"\x00" + canonical_json(value).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()
