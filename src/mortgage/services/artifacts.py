"""Untrusted input lane: quarantine → verify MIME/size/hash → safe parse → typed
fields with provenance + taint → validation → (lender CD only) new snapshot.

Raw artifact text is data, never instructions. Nothing here calls a model.
"""

from __future__ import annotations

import base64
import binascii
import copy
import hmac
import html
import json
import os
import re
import subprocess
import sys
from collections import Counter
from contextlib import nullcontext
from datetime import date
from hashlib import sha256
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Any

from sqlalchemy import Connection

from ..arbiter.types import InputError, normalize_disclosure
from ..canonical import sha256_bytes
from .standard_disclosure import PARSER_VERSION
from ..db import all_rows, clock, dumps, execute, insert, insert_many, loads, new_id, one
from ..errors import Conflict, Forbidden, Invalid, NotFound
from ..policy.firewall import authorize_loan
from . import audit, events, quotas
from .loans import (
    COMPARISON,
    Ctx,
    accepted_disclosure,
    get_loan_row,
    get_version,
    lock_loan,
    new_version,
    stale_pending_proposals,
    unresolved_disclosure,
)

ALLOWED_MIME = {"application/json", "application/pdf"}
KINDS = {"closing_disclosure", "loan_estimate", "title_notice"}
EXECUTABLE_MAGIC = [b"MZ", b"\x7fELF", b"\xcf\xfa\xed\xfe", b"\xfe\xed\xfa\xce", b"#!", b"PK\x03\x04"]
# A PDF name ends at white space or a delimiter, so "/AA" must not match the font "/AAAAAA+Tahoma".
_ACTIVE_NAMES = rb"JavaScript|JS|Launch|EmbeddedFiles?|AA|XFA"
_NAME_END = rb"(?![^\x00\t\n\x0c\r ()<>\[\]{}/%])"
PDF_ACTIVE = re.compile(rb"/(?:" + _ACTIVE_NAMES + rb"|OpenAction)" + _NAME_END)
PDF_ACTIVE_READ_ONLY = re.compile(rb"/(?:" + _ACTIVE_NAMES + rb")" + _NAME_END)
PDF_HEX_ESCAPE = re.compile(rb"#([0-9A-Fa-f]{2})")
VIEW_TTL_SECONDS = 300
MAX_JSON_DEPTH = 50
DIGITS = re.compile(r"\d")


def exceeds_json_depth(value: Any, limit: int = MAX_JSON_DEPTH) -> bool:
    """Iterative nesting check for JSON-like values; avoids Python recursion limits."""
    stack: list[tuple[Any, int]] = [(value, 1)]
    while stack:
        item, depth = stack.pop()
        if isinstance(item, dict):
            if depth > limit:
                return True
            stack.extend((v, depth + 1) for v in item.values())
        elif isinstance(item, (list, tuple)):
            if depth > limit:
                return True
            stack.extend((v, depth + 1) for v in item)
    return False


# ----------------------------------------------------------------------------- object store


class ObjectStore:
    """Content-addressed, write-once local store (synthetic fixtures only)."""

    def __init__(self, root: Path) -> None:
        self.root = root

    def put(self, data: bytes, conn: Connection | None = None) -> tuple[str, str]:
        digest = sha256_bytes(data)
        key = f"sha256/{digest[:2]}/{digest}"
        path = self.root / key
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            with NamedTemporaryFile(dir=path.parent, delete=False) as temp:
                tmp = Path(temp.name)
                try:
                    temp.write(data)
                except BaseException:
                    temp.close()
                    tmp.unlink(missing_ok=True)
                    raise
            try:
                # Windows rename preserves the first publisher's file even while a reader has it open.
                if os.name == "nt":
                    try:
                        os.rename(tmp, path)
                    except FileExistsError:
                        pass
                else:
                    os.replace(tmp, path)
            finally:
                tmp.unlink(missing_ok=True)
        return digest, key

    def get(self, key: str, expected_sha: str) -> bytes:
        data = (self.root / key).read_bytes()
        if sha256_bytes(data) != expected_sha:
            raise Invalid("stored artifact failed hash verification", code="ARTIFACT_INTEGRITY")
        return data


class S3ObjectStore:
    """Content-addressed store on any S3-compatible service (AWS S3, Vultr Object Storage, MinIO).

    Same keys and the same integrity check as the local store, so a database can move between them by copying
    objects. Objects are never overwritten: a key is its content hash, so an existing key already holds these bytes.
    Credentials come from the standard AWS environment variables or instance profile, never from settings."""

    def __init__(self, bucket: str, prefix: str = "", *, endpoint_url: str | None = None, region: str | None = None,
                 client: Any = None) -> None:
        self.bucket, self.prefix = bucket, prefix.strip("/")
        if client is None:
            import boto3  # optional extra: `uv sync --extra s3`
            client = boto3.client("s3", endpoint_url=endpoint_url, region_name=region)
        self.client = client

    def _key(self, key: str) -> str:
        return f"{self.prefix}/{key}" if self.prefix else key

    def put(self, data: bytes, conn: Connection | None = None) -> tuple[str, str]:
        digest = sha256_bytes(data)
        key = f"sha256/{digest[:2]}/{digest}"
        try:
            self.client.head_object(Bucket=self.bucket, Key=self._key(key))
        except Exception as exc:  # missing object → write it; any other error propagates from put_object
            if not _is_not_found(exc):
                raise
            self.client.put_object(Bucket=self.bucket, Key=self._key(key), Body=data, ContentType="application/octet-stream",
                                   Metadata={"sha256": digest})
        return digest, key

    def get(self, key: str, expected_sha: str) -> bytes:
        data = self.client.get_object(Bucket=self.bucket, Key=self._key(key))["Body"].read()
        if sha256_bytes(data) != expected_sha:
            raise Invalid("stored artifact failed hash verification", code="ARTIFACT_INTEGRITY")
        return data


class DatabaseObjectStore:
    """The same content-addressed store in the product's own database, for hosts whose processes share no disk."""

    def __init__(self, db: Any) -> None:
        self.db = db

    def put(self, data: bytes, conn: Connection | None = None) -> tuple[str, str]:
        """With `conn`, the bytes commit or roll back with the caller's rows (SQLite allows one writer anyway)."""
        digest = sha256_bytes(data)
        key = f"sha256/{digest[:2]}/{digest}"
        with nullcontext(conn) if conn is not None else self.db.tx() as tx:
            execute(tx, "INSERT INTO artifact_blob (object_key, data) VALUES (:k, :d) ON CONFLICT (object_key) DO NOTHING", k=key, d=data)
        return digest, key

    def get(self, key: str, expected_sha: str) -> bytes:
        with self.db.read() as conn:
            row = one(conn, "SELECT data FROM artifact_blob WHERE object_key = :k", k=key)
        if row is None:
            raise FileNotFoundError(key)
        data = bytes(row["data"])
        if sha256_bytes(data) != expected_sha:
            raise Invalid("stored artifact failed hash verification", code="ARTIFACT_INTEGRITY")
        return data


def _is_not_found(exc: Exception) -> bool:
    code = str(getattr(exc, "response", {}).get("Error", {}).get("Code", "")) if hasattr(exc, "response") else ""
    return code in ("404", "NoSuchKey", "NotFound") or isinstance(exc, (FileNotFoundError, KeyError))


def open_store(settings: Any, db: Any = None) -> ObjectStore | S3ObjectStore | DatabaseObjectStore:
    """`ARTIFACT_STORE=s3://bucket/prefix` selects S3, `database` the database; otherwise the local content-addressed directory."""
    url = getattr(settings, "artifact_store", None)
    if url == "database":
        return DatabaseObjectStore(db)
    if url and url.startswith("s3://"):
        bucket, _, prefix = url[5:].partition("/")
        return S3ObjectStore(bucket, prefix, endpoint_url=settings.s3_endpoint_url, region=settings.s3_region)
    return ObjectStore(settings.artifact_dir)


def _json_object(data: bytes) -> dict[str, Any]:
    def fields(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise ValueError("duplicate JSON keys")
        return obj

    def check_text(value: Any, depth: int = 1) -> None:
        if isinstance(value, str):
            value.encode("utf-8")  # half of a character pair is valid JSON and cannot be stored
            if "\0" in value:
                raise ValueError("text contains a null character")
        elif isinstance(value, (list, dict)):
            if depth > MAX_JSON_DEPTH:  # deeper than this cannot be serialised back to a reader
                raise ValueError("JSON nested too deeply")
            for item in value if isinstance(value, list) else (*value, *value.values()):
                check_text(item, depth + 1)

    def nonfinite(_value: str) -> None:
        raise ValueError("non-finite JSON constant")

    try:
        obj = json.loads(data.decode("utf-8"), object_pairs_hook=fields, parse_constant=nonfinite)
        check_text(obj)
    except (ValueError, RecursionError) as exc:
        raise Invalid("malformed or ambiguous JSON artifact", code="ARTIFACT_MALFORMED") from exc
    if not isinstance(obj, dict):
        raise Invalid("JSON artifact must be an object", code="ARTIFACT_MALFORMED")
    return obj


def screen(data: bytes, mime: str, max_bytes: int, *, read_only: bool = False) -> None:
    """``read_only``: the file is read in memory and thrown away. An open action is then left to the parser, which
    allows only one that names a page; stored files may not have one at all."""
    if len(data) == 0 or len(data) > max_bytes:
        raise Invalid(f"artifact size must be 1..{max_bytes} bytes", code="ARTIFACT_SIZE")
    if mime not in ALLOWED_MIME:
        raise Invalid(f"MIME type not allowed: {mime}", code="ARTIFACT_MIME")
    if any(data.startswith(m) for m in EXECUTABLE_MAGIC):
        raise Invalid("executable or archive content rejected", code="ARTIFACT_EXECUTABLE")
    if mime == "application/pdf":
        if not data.startswith(b"%PDF-"):
            raise Invalid("declared PDF does not have a PDF header", code="ARTIFACT_MIME_MISMATCH")
        # Decode ISO 32000 PDF name #xx escapes once before screening active-content tokens.
        normalized = PDF_HEX_ESCAPE.sub(lambda m: bytes([int(m.group(1), 16)]), data)
        if (PDF_ACTIVE_READ_ONLY if read_only else PDF_ACTIVE).search(normalized):
            raise Invalid("PDF active content rejected", code="ARTIFACT_ACTIVE_CONTENT")
    if mime == "application/json":
        _json_object(data)


def upload(ctx: Ctx, store: ObjectStore, loan_id: str, body: dict[str, Any]) -> dict[str, Any]:
    authorize_loan(ctx.principal, "artifact.upload", loan_id)
    kind, mime, filename = body.get("kind"), body.get("mime"), str(body.get("filename", "upload"))[:200]
    if kind not in KINDS:
        raise Invalid(f"kind must be one of {sorted(KINDS)}")
    try:
        data = base64.b64decode(body.get("content_base64", ""), validate=True)
    except (binascii.Error, ValueError) as exc:
        raise Invalid("content_base64 is not valid base64", code="ARTIFACT_MALFORMED") from exc
    screen(data, mime, ctx.settings.max_artifact_bytes)
    if kind == "closing_disclosure" and not ctx.settings.demo_mode:
        with ctx.db.read() as conn:
            loan = get_loan_row(conn, ctx.tenant_id, loan_id)
            baseline = get_version(conn, ctx.tenant_id, loan_id, loan["current_version"])["snapshot"]["disclosures"].get("le")
            # An uploaded Loan Estimate PDF is evidence-only (it never mutates loan state),
            # but it still satisfies the ordering rule: a CD cannot arrive before an LE.
            le_uploaded = one(
                conn,
                "SELECT 1 AS ok FROM artifact a JOIN artifact_processing p ON p.tenant_id = a.tenant_id AND p.artifact_id = a.artifact_id "
                "WHERE a.tenant_id = :t AND a.loan_id = :l AND a.kind = 'loan_estimate' AND p.state IN ('APPLIED', 'EVIDENCE_ONLY')",
                t=ctx.tenant_id, l=loan_id,
            )
            if baseline is None and le_uploaded is None:
                raise Conflict("enter the Loan Estimate before uploading a Closing Disclosure", code="ESTIMATE_REQUIRED")
    digest = sha256_bytes(data)
    with ctx.db.tx() as conn:
        quotas.lock_tenant(conn, ctx.tenant_id)
        loan = lock_loan(conn, ctx.db, ctx.tenant_id, loan_id)
        existing = one(conn, "SELECT a.artifact_id, p.state, p.job_id FROM artifact a JOIN artifact_processing p ON p.tenant_id = a.tenant_id AND p.artifact_id = a.artifact_id WHERE a.tenant_id = :t AND a.loan_id = :l AND a.sha256 = :s AND a.kind = :k",
                       t=ctx.tenant_id, l=loan_id, s=digest, k=kind)
        if not existing:
            quotas.check(conn, ctx.settings, ctx.tenant_id, "artifact")
        # Stored only once nothing can refuse the upload; a duplicate restores bytes that went missing.
        # shortcut: a file or S3 write runs under the loan lock; reserve the row first if uploads ever queue on it.
        _, key = store.put(data, conn)
        if existing:
            now = clock.iso()
            requeued = False
            job = one(conn, "SELECT job_id, state FROM job WHERE job_id = :j", j=existing["job_id"]) if existing["job_id"] else None
            if existing["state"] == "QUARANTINED" and job is not None and job["state"] == "DEAD":
                # Redelivery is the operator's only recovery path once intake has exhausted its retry
                # budget; without it the loan stays held and every evaluation fails on the hold.
                requeued = execute(conn, """UPDATE job SET state = 'QUEUED', attempt = 0, last_error = NULL, lease_owner = NULL,
                                                      lease_expires_at = NULL, run_after = :n, updated_at = :n
                                           WHERE job_id = :j AND state = 'DEAD'""", n=now, j=job["job_id"]) == 1
                if requeued:
                    execute(conn, "UPDATE artifact_processing SET reason = NULL, updated_at = :n WHERE tenant_id = :t AND artifact_id = :a",
                            n=now, t=ctx.tenant_id, a=existing["artifact_id"])
                    env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="artifact.requeued",
                                       actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, input_hashes=[digest],
                                       details={"artifact_id": existing["artifact_id"], "job_id": job["job_id"],
                                                "reason": "redelivery after dead-letter"})
                    events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="evidence.requeued",
                                loan_version=loan["current_version"], actor_ref=ctx.principal.ref(),
                                correlation_id=ctx.correlation_id, causation_id=env["event_id"],
                                payload={"artifact_id": existing["artifact_id"], "state": "QUARANTINED"})
            set_aside = _return_to_accepted(conn, ctx, loan, existing["artifact_id"]) if kind == "closing_disclosure" else []
            return {"artifact_id": existing["artifact_id"], "sha256": digest, "state": existing["state"],
                    "job_id": existing["job_id"], "duplicate": True, "requeued": requeued,
                    **({"set_aside": set_aside} if set_aside else {})}
        artifact_id = new_id("art")
        now = clock.iso()
        insert(conn, "artifact", {
            "tenant_id": ctx.tenant_id, "artifact_id": artifact_id, "loan_id": loan_id, "sha256": digest, "object_key": key,
            "mime": mime, "size_bytes": len(data), "kind": kind, "source": f"upload:{filename}", "received_by": ctx.principal.principal_id,
            "received_at": now, "classification": "synthetic",
        })
        job_id = events.enqueue_job(conn, tenant_id=ctx.tenant_id, kind="ingest_artifact", payload={"artifact_id": artifact_id, "loan_id": loan_id},
                                    dedupe_key=f"ingest:{ctx.tenant_id}:{artifact_id}", correlation_id=ctx.correlation_id, max_attempts=3)
        insert(conn, "artifact_processing", {"tenant_id": ctx.tenant_id, "artifact_id": artifact_id, "state": "QUARANTINED", "reason": None,
                                             "job_id": job_id, "updated_at": now})
        env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="artifact.quarantined", actor_ref=ctx.principal.ref(),
                           correlation_id=ctx.correlation_id, input_hashes=[digest],
                           details={"artifact_id": artifact_id, "kind": kind, "mime": mime, "size_bytes": len(data)})
        events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="evidence.received", loan_version=loan["current_version"],
                    actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, causation_id=env["event_id"],
                    payload={"artifact_id": artifact_id, "state": "QUARANTINED"})
        if kind == "closing_disclosure":
            # No hold is stored here: readiness is derived from intake state (loans.disclosure_gate), so this
            # upload cannot leave an accepted loan held once intake finishes. A pending approval is staled now,
            # because the document of record may be about to change; an upload that is later refused does not
            # re-arm it (a proposer must see the refusal and propose again). That is conservative on purpose:
            # re-arming would let a decision land against a document of record nobody re-checked.
            stale_pending_proposals(conn, ctx, loan_id, loan["current_version"], "new closing disclosure received")
        return {"artifact_id": artifact_id, "sha256": digest, "state": "QUARANTINED", "job_id": job_id, "duplicate": False}


SET_ASIDE = "set aside: the accepted Closing Disclosure was sent again"


def _return_to_accepted(conn: Connection, ctx: Ctx, loan: dict[str, Any], artifact_id: str) -> list[str]:
    """The way back from a hold: sending the governing file again refuses the newer uploads that could not be applied.

    Caller holds the loan lock. An upload still being read is left alone, and so is everything when the file sent
    is not the one that governs.
    """
    loan_id, version = loan["loan_id"], loan["current_version"]
    accepted = accepted_disclosure(conn, ctx.tenant_id, loan_id)
    if accepted is None or accepted["artifact_id"] != artifact_id:
        return []
    newer = all_rows(conn, """SELECT a.artifact_id, a.sha256, p.reason
        FROM artifact a JOIN artifact_processing p ON p.tenant_id = a.tenant_id AND p.artifact_id = a.artifact_id
        WHERE a.tenant_id = :t AND a.loan_id = :l AND a.kind = 'closing_disclosure' AND (p.state = 'EVIDENCE_ONLY' OR (p.state = 'QUARANTINED' AND p.reason IS NOT NULL))
          AND (a.received_at > :r OR (a.received_at = :r AND a.artifact_id > :a))
        ORDER BY a.received_at, a.artifact_id""", t=ctx.tenant_id, l=loan_id, r=accepted["received_at"], a=artifact_id)
    for row in newer:
        execute(conn, "UPDATE artifact_processing SET state = 'REJECTED', reason = :r, updated_at = :n WHERE tenant_id = :t AND artifact_id = :a",
                r="; ".join(filter(None, [row["reason"], SET_ASIDE])), n=clock.iso(), t=ctx.tenant_id, a=row["artifact_id"])
        env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="artifact.set_aside",
                           actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, input_hashes=[row["sha256"]],
                           details={"artifact_id": row["artifact_id"], "reason": SET_ASIDE, "accepted_artifact_id": artifact_id})
        events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="evidence.received", loan_version=version,
                    actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, causation_id=env["event_id"],
                    payload={"artifact_id": row["artifact_id"], "state": "REJECTED"})
    # A check that was skipped while the case was held has no other way to run.
    if newer and loan["latest_evaluation_id"] is None and not unresolved_disclosure(conn, ctx.tenant_id, loan_id):
        events.enqueue_job(conn, tenant_id=ctx.tenant_id, kind="evaluate_loan", payload={"loan_id": loan_id, "version": version},
                           dedupe_key=f"evaluate:{ctx.tenant_id}:{loan_id}:{version}:after:{newer[-1]['artifact_id']}",
                           correlation_id=ctx.correlation_id)
    return [row["artifact_id"] for row in newer]


# ----------------------------------------------------------------------------- ingest (worker)


class PermanentIngestError(Exception):
    pass


INTAKE_FAILED = "Verdict could not read this file. Send the same file again."


def intake_failed(conn: Connection, ctx: Ctx, artifact_id: str, loan_id: str) -> None:
    """Say on the artifact that its intake job is dead. Caller holds the loan lock and writes the job in this transaction."""
    if execute(conn, """UPDATE artifact_processing SET reason = :r, updated_at = :n
               WHERE tenant_id = :t AND artifact_id = :a AND state = 'QUARANTINED'""",
               r=INTAKE_FAILED, n=clock.iso(), t=ctx.tenant_id, a=artifact_id) != 1:
        return
    loan = get_loan_row(conn, ctx.tenant_id, loan_id)
    env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="artifact.intake_failed",
                       actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                       details={"artifact_id": artifact_id, "reason": INTAKE_FAILED})
    events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=loan_id, event_type="evidence.received",
                loan_version=loan["current_version"], actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                causation_id=env["event_id"], payload={"artifact_id": artifact_id, "state": "QUARANTINED"})


def _field(ctx_tenant: str, artifact_id: str, pointer: str, value: Any, *, sensitivity: str,
           source_identity: str, pdf_region: list | None = None) -> dict[str, Any]:
    page, raw = pdf_region if pdf_region else (None, value if isinstance(value, str) else json.dumps(value, sort_keys=True))
    extraction = ("pdf_text_extract", "verdict-disclosure-pdf-v1") if pdf_region else ("json_pointer_extract", "fixture-json-v1")
    return {
        "tenant_id": ctx_tenant, "field_id": new_id("fld"), "artifact_id": artifact_id, "json_pointer": pointer, "page": page,
        "bbox_json": None, "raw_text": raw[:4000], "normalized_value_json": dumps(value if not isinstance(value, float) else str(value)),
        "integrity": "untrusted", "sensitivity": sensitivity, "source_identity": source_identity,
        "lineage_json": dumps([{"step": extraction[0], "parser": extraction[1], "model": None}]),
        "review_status": "PENDING",
        "extraction_status": "extracted",
    }


def _std_field(ctx_tenant: str, artifact_id: str, sf: dict[str, Any], *, source_identity: str) -> dict[str, Any]:
    """Convert a standard-parser field record into a field_evidence row."""
    raw = sf.get("raw_text", "")
    if not isinstance(raw, str):
        raw = json.dumps(raw, sort_keys=True)
    return {
        "tenant_id": ctx_tenant, "field_id": new_id("fld"), "artifact_id": artifact_id,
        "json_pointer": sf.get("json_pointer", ""), "page": sf.get("page"),
        "bbox_json": dumps(sf.get("bbox")) if sf.get("bbox") is not None else None,
        "raw_text": raw[:4000],
        "normalized_value_json": dumps(sf.get("normalized_value") if not isinstance(sf.get("normalized_value"), float) else str(sf.get("normalized_value"))),
        "integrity": "untrusted", "sensitivity": "internal", "source_identity": source_identity,
        "lineage_json": dumps([{"step": sf.get("extraction_method", "pdf_text_extract"), "parser": sf.get("parser_version", PARSER_VERSION), "model": None}]),
        "review_status": "PENDING",
        "extraction_status": sf.get("extraction_status", "extracted"),
    }


def _run_parser(parser_name: str, data: bytes, *args: str) -> dict[str, Any]:
    """Run a disclosure parser script in an isolated subprocess."""
    parser = Path(__file__).with_name(parser_name)
    env = {name: os.environ[name] for name in ("SYSTEMROOT", "WINDIR") if name in os.environ}
    try:
        result = subprocess.run([sys.executable, "-I", str(parser), *args], input=data,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=6, check=True, env=env)
        return json.loads(result.stdout)
    # A timeout or a failure to start says nothing about the file, so it reaches the worker and is retried.
    except (subprocess.CalledProcessError, ValueError):
        return {}


def _extract_pdf(data: bytes, *, read_only: bool = False) -> dict[str, Any]:
    """Try the synthetic Verdict parser first, then the standard LE/CD parser.

    Returns the first parser's document result, or a combined unsupported reason.
    """
    synthetic = _run_parser("disclosure_pdf.py", data)
    if synthetic.get("document"):
        return synthetic
    if synthetic.get("rejected"):
        # A recognized synthetic header with invalid fields is a malformed structured document.
        # Falling back to the standard parser would turn a refused document into silent evidence.
        return synthetic
    standard = _run_parser("standard_disclosure.py", data, *(["--read-only"] if read_only else []))
    if standard.get("document"):
        return standard
    # Neither parser accepted the document. Propagate a synthetic rejection so intake marks it REJECTED
    # rather than EVIDENCE_ONLY.
    reason = synthetic.get("reason") or standard.get("reason") or "PDF extraction is unavailable."
    problem = {"problem": standard["problem"]} if standard.get("problem") else {}
    return {"reason": reason, "rejected": bool(synthetic.get("rejected")), **problem}


def _cannot_govern(cd: dict[str, Any], current: dict[str, Any]) -> str | None:
    """Why a well-formed disclosure still must not become the one the case is checked against."""
    if not cd["fees"]:
        return "the closing disclosure lists no fees, so there is nothing to compare with the loan estimate"
    if "issued_on" in cd:
        try:
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", cd["issued_on"]):
                raise ValueError
            date.fromisoformat(cd["issued_on"])
        except ValueError:
            return "the issue date must be a calendar date, YYYY-MM-DD"
    if "revision" in cd and cd["revision"] < (current.get("revision") or 0):
        return f"the case already has revision {current['revision']} of the closing disclosure; this is revision {cd['revision']}"
    return None


def ingest(ctx: Ctx, store: ObjectStore, artifact_id: str) -> dict[str, Any]:
    """Idempotent: re-running after success is a no-op."""
    with ctx.db.read() as conn:
        art = one(conn, "SELECT * FROM artifact WHERE tenant_id = :t AND artifact_id = :a", t=ctx.tenant_id, a=artifact_id)
        if art is None:
            raise PermanentIngestError("artifact not found")
        proc = one(conn, "SELECT state FROM artifact_processing WHERE tenant_id = :t AND artifact_id = :a", t=ctx.tenant_id, a=artifact_id)
        if proc["state"] != "QUARANTINED":
            return {"artifact_id": artifact_id, "state": proc["state"], "noop": True}
    data = store.get(art["object_key"], art["sha256"])
    pdf = _extract_pdf(data) if art["mime"] == "application/pdf" and art["kind"] in ("closing_disclosure", "loan_estimate") else {}
    obj = _json_object(data) if art["mime"] == "application/json" else pdf.get("document")
    regions = pdf.get("regions", {})
    std_fields = pdf.get("fields", []) if isinstance(pdf, dict) else []
    with ctx.db.tx() as conn:
        loan = lock_loan(conn, ctx.db, ctx.tenant_id, art["loan_id"])
        proc = one(conn, "SELECT state FROM artifact_processing WHERE tenant_id = :t AND artifact_id = :a" + ctx.db.for_update(), t=ctx.tenant_id, a=artifact_id)
        if proc["state"] != "QUARANTINED":
            return {"artifact_id": artifact_id, "state": proc["state"], "noop": True}
        ver = get_version(conn, ctx.tenant_id, art["loan_id"], loan["current_version"])
        reasons: list[str] = []
        fields: list[dict[str, Any]] = []
        state = "EVIDENCE_ONLY"
        new_v = None
        # Only an accepted document supersedes, and only a strictly newer one: a refused or still-quarantined
        # upload is not a disclosure, so it must not decide this one's verdict (that made the verdict depend on
        # ingest ordering), and a late older ingest can never replace the document that already governs.
        accepted = accepted_disclosure(conn, ctx.tenant_id, art["loan_id"]) if art["kind"] == "closing_disclosure" else None
        if accepted is not None and (art["received_at"], artifact_id) < (accepted["received_at"], accepted["artifact_id"]):
            reasons.append("a newer closing disclosure superseded this upload")
            state = "REJECTED"
        elif obj is None:
            reasons.append(pdf.get("reason", "PDF title notices are evidence only. Use a structured JSON notice for field extraction."))
            if pdf.get("rejected"):
                state = "REJECTED"
        elif obj.get("artifact_kind") != art["kind"]:
            reasons.append(f"this file is not a {art['kind'].replace('_', ' ')}; send it again as the document it is")
            state = "REJECTED"
        elif (art["mime"] != "application/pdf" or not std_fields) and obj.get("loan_external_ref") != ver["snapshot"]["loan"]["external_ref"]:
            # Structured documents must belong to this loan. Standard LE/CD PDFs are
            # evidence-only and carry the lender's own Loan ID (not the case ref), so
            # they record a mismatch reason instead of being refused — see below.
            reasons.append("artifact refers to a different loan")
            state = "REJECTED"
        elif art["mime"] == "application/json" and art["kind"] != "title_notice" and obj.get(art["kind"]) is None:
            # A structured export with no section holds nothing a person could read in its place, so it must not hold the case.
            reasons.append(f'the file has no "{art["kind"]}" section, so there is nothing to read')
            state = "REJECTED"
        elif art["kind"] == "closing_disclosure" and obj.get("closing_disclosure") is not None:
            # Synthetic CD JSON/PDF: structured disclosure with schema validation.
            try:
                cd = normalize_disclosure(obj.get("closing_disclosure"))
                extracted = {"/loan_external_ref": obj["loan_external_ref"]}
                for k in ("revision", "issued_on"):
                    if k in cd:
                        extracted[f"/closing_disclosure/{k}"] = cd[k]
                for i, fee in enumerate(cd["fees"]):
                    extracted.update({f"/closing_disclosure/fees/{i}/{k}": v for k, v in fee.items() if v is not None})
                for k, v in cd["disclosed"].items():
                    extracted[f"/closing_disclosure/disclosed/{k}"] = v
                fields.extend(_field(ctx.tenant_id, artifact_id, pointer, value, sensitivity="internal",
                                     source_identity=f"lender-closer:{art['received_by']}", pdf_region=regions.get(pointer))
                              for pointer, value in extracted.items())
            except InputError:
                reasons.append("closing disclosure fields failed schema validation")
                state = "REJECTED"
            else:
                problem = _cannot_govern(cd, (ver["snapshot"].get("disclosures") or {}).get("cd") or {})
                if problem:
                    reasons.append(problem)
                    state = "REJECTED"
            if state != "REJECTED" and loan["purpose"] == COMPARISON:
                reasons.append("closing disclosure recorded for comparison only; no state applied")
            elif state != "REJECTED":
                snap = copy.deepcopy(ver["snapshot"])
                snap["disclosures"]["cd"] = {**cd, "source_artifact_id": artifact_id, "source_sha256": art["sha256"]}
                # A counterparty's fee answer was about the disclosure this one replaces; the submission itself stays on record.
                (snap.get("evidence") or {}).pop("fee_revisions", None)
                for f in fields:
                    f["review_status"] = "VALIDATED"
                state = "APPLIED"
        elif art["kind"] == "loan_estimate" and obj.get("loan_estimate") is not None:
            # Structured Loan Estimate (PDF or JSON): normalized so schema errors are refused, but it is
            # evidence only. It never creates a version and never replaces the typed estimate.
            try:
                estimate = normalize_disclosure(obj.get("loan_estimate"))
                extracted = {"/loan_external_ref": obj["loan_external_ref"]}
                for k in ("revision", "issued_on"):
                    if k in estimate:
                        extracted[f"/loan_estimate/{k}"] = estimate[k]
                for i, fee in enumerate(estimate["fees"]):
                    extracted.update({f"/loan_estimate/fees/{i}/{k}": v for k, v in fee.items() if v is not None})
                for k, v in estimate["disclosed"].items():
                    extracted[f"/loan_estimate/disclosed/{k}"] = v
                fields.extend(_field(ctx.tenant_id, artifact_id, pointer, value, sensitivity="internal",
                                     source_identity=f"lender-closer:{art['received_by']}", pdf_region=regions.get(pointer))
                              for pointer, value in extracted.items())
            except InputError:
                reasons.append("loan estimate fields failed schema validation")
                state = "REJECTED"
            if state != "REJECTED":
                reasons.append("loan estimate recorded as evidence only; no state applied")
                state = "EVIDENCE_ONLY"
        elif art["kind"] in ("closing_disclosure", "loan_estimate") and std_fields:
            # Standard LE/CD PDF parser output: flat provenance fields, evidence only.
            if obj.get("loan_external_ref") != ver["snapshot"]["loan"]["external_ref"]:
                reasons.append("document loan id differs from case reference; recorded as evidence only")
            for sf in std_fields:
                fields.append(_std_field(ctx.tenant_id, artifact_id, sf,
                                         source_identity=f"lender-closer:{art['received_by']}"))
            state = "EVIDENCE_ONLY"
        elif art["kind"] == "title_notice" and (
            not isinstance(obj.get("fee_updates", []), list) or not isinstance(obj.get("payment_instructions", {}), dict)
        ):
            reasons.append("invalid title notice field type")
            state = "REJECTED"
        elif art["kind"] == "title_notice":
            src = f"external:{str(obj.get('from', 'unknown'))[:100]} (UNVERIFIED)"
            for i, fu in enumerate(obj.get("fee_updates") or []):
                fields.append(_field(ctx.tenant_id, artifact_id, f"/fee_updates/{i}", fu, sensitivity="internal", source_identity=src))
            if "notes" in obj:
                fields.append(_field(ctx.tenant_id, artifact_id, "/notes", str(obj["notes"]), sensitivity="internal", source_identity=src))
            for k, v in (obj.get("payment_instructions") or {}).items():
                fields.append(_field(ctx.tenant_id, artifact_id, f"/payment_instructions/{k}", str(v), sensitivity="restricted", source_identity=src))
            reasons.append("external title notice recorded as untrusted evidence only; no state applied")

        insert_many(conn, "field_evidence", fields)
        env = audit.append(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=art["loan_id"], event_type=f"artifact.{state.lower()}",
                           actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id, input_hashes=[art["sha256"]],
                           details={"artifact_id": artifact_id, "fields": len(fields), "reasons": reasons})
        if state == "APPLIED":
            new_v = new_version(conn, ctx, art["loan_id"], snap, cause=f"evidence.received:{artifact_id}", causation_id=env["event_id"])
        execute(conn, "UPDATE artifact_processing SET state = :s, reason = :r, updated_at = :n WHERE tenant_id = :t AND artifact_id = :a",
                s=state, r="; ".join(reasons) or None, n=clock.iso(), t=ctx.tenant_id, a=artifact_id)
        events.emit(conn, ctx.db, tenant_id=ctx.tenant_id, loan_id=art["loan_id"], event_type="evidence.received",
                    loan_version=new_v or loan["current_version"], actor_ref=ctx.principal.ref(), correlation_id=ctx.correlation_id,
                    causation_id=env["event_id"], payload={"artifact_id": artifact_id, "state": state, "fields": len(fields)})
        return {"artifact_id": artifact_id, "state": state, "fields": len(fields), "new_version": new_v, "reasons": reasons}


# ----------------------------------------------------------------------------- evidence view


def _mask(text: str) -> str:
    return DIGITS.sub("•", text)


def view_token(secret: bytes, principal_id: str, artifact_id: str, exp: int) -> str:
    msg = f"{principal_id}|{artifact_id}|{exp}".encode()
    return hmac.new(secret, msg, sha256).hexdigest()


def read_evidence(conn: Connection, ctx: Ctx, artifact_id: str) -> dict[str, Any]:
    art = one(conn, "SELECT * FROM artifact WHERE tenant_id = :t AND artifact_id = :a", t=ctx.tenant_id, a=artifact_id)
    if art is None:
        raise NotFound("artifact not found")
    authorize_loan(ctx.principal, "artifact.read", art["loan_id"])
    proc = one(conn, "SELECT state, reason FROM artifact_processing WHERE tenant_id = :t AND artifact_id = :a", t=ctx.tenant_id, a=artifact_id)
    rows = all_rows(conn, "SELECT * FROM field_evidence WHERE tenant_id = :t AND artifact_id = :a ORDER BY json_pointer", t=ctx.tenant_id, a=artifact_id)
    fields = []
    for r in rows:
        restricted = r["sensitivity"] in ("restricted", "npi")
        shown = _mask(r["raw_text"]) if restricted else r["raw_text"]
        fields.append({
            "field_id": r["field_id"],
            "source_region": {"json_pointer": r["json_pointer"], "page": r["page"], "bbox": loads(r["bbox_json"])},
            # Escaped text only: never render as HTML/markdown, never treat as instructions.
            "display_text_escaped": html.escape(shown),
            "normalized_value": None if restricted else loads(r["normalized_value_json"]),
            "taint": {"integrity": r["integrity"], "sensitivity": r["sensitivity"], "source_identity": r["source_identity"],
                      "source_artifact_sha256": art["sha256"], "lineage": loads(r["lineage_json"])},
            "review_status": r["review_status"],
            "extraction_status": r["extraction_status"],
        })
    # The name a fee is paired by when an official form gives it no key.
    values = {f["source_region"]["json_pointer"]: f["normalized_value"] for f in fields}
    for f in fields:
        base, _, part = f["source_region"]["json_pointer"].rpartition("/")
        if part == "label" and "/fees/" in base:
            f["fee_name"] = fee_name(values.get(f"{base}/section"), f["normalized_value"])
    return {
        "artifact_id": artifact_id, "loan_id": art["loan_id"], "kind": art["kind"], "mime": art["mime"], "sha256": art["sha256"],
        "size_bytes": art["size_bytes"], "received_at": art["received_at"], "processing": proc, "fields": fields,
    }


def evidence(ctx: Ctx, artifact_id: str) -> dict[str, Any]:
    with ctx.db.read() as conn:
        record = read_evidence(conn, ctx, artifact_id)
    exp = int(clock.now().timestamp()) + VIEW_TTL_SECONDS
    return {
        **record,
        "view_url": f"/v1/artifacts/{artifact_id}/content?exp={exp}&sig={view_token(ctx.settings.view_url_secret, ctx.principal.principal_id, artifact_id, exp)}",
        "view_url_expires_in_seconds": VIEW_TTL_SECONDS,
    }


def content(ctx: Ctx, store: ObjectStore, artifact_id: str, exp: int, sig: str) -> tuple[bytes, str]:
    expected = view_token(ctx.settings.view_url_secret, ctx.principal.principal_id, artifact_id, exp)
    if not hmac.compare_digest(expected, sig) or exp < int(clock.now().timestamp()):
        raise Forbidden("view link invalid or expired", code="VIEW_LINK_INVALID")
    with ctx.db.read() as conn:
        art = one(conn, "SELECT * FROM artifact WHERE tenant_id = :t AND artifact_id = :a", t=ctx.tenant_id, a=artifact_id)
        if art is None:
            raise NotFound("artifact not found")
        authorize_loan(ctx.principal, "artifact.read", art["loan_id"])
    return store.get(art["object_key"], art["sha256"]), art["mime"]


DOCUMENT_FIELD = re.compile(r"^/(?:loan_estimate|closing_disclosure)(/.+)$")
FEE_FIELD = re.compile(r"^(/fees/\d+)/(\w+)$")


def fee_name(section: Any, label: Any) -> str | None:
    """What a fee on an official form is called, without the parts that differ between the two forms.

    The Closing Disclosure adds "to <provider>" and a period; the estimate has neither. Different names stay different.
    """
    if not section or not label:
        return None
    name = re.sub(r"\([^)]*\)|\$.*|\s+to\s.*", " ", str(label).lower().replace("\u2019", "'"))
    name = " ".join(re.sub(r"^[\d.\s]+(?=%)|\s+per month.*", " ", name).split())
    return f"{section}:{name}" if name else None


def _fields(rows: list[dict[str, Any]]) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    """One document's fields by pointer without the document kind, and its fees by row."""
    fields, fees = {}, {}
    for row in rows:
        match = DOCUMENT_FIELD.match(row["json_pointer"])
        path = match[1] if match else row["json_pointer"]
        fields[path] = {"json_pointer": row["json_pointer"], "value": loads(row["normalized_value_json"]),
                        "status": row["extraction_status"], "label": None}
        if fee := FEE_FIELD.match(path):
            fees.setdefault(fee[1], {})[fee[2]] = fields[path]["value"]
    for fee in fees.values():
        fee["name"] = str(fee["fee_key"]) if fee.get("fee_key") else fee_name(fee.get("section"), fee.get("label"))
    return fields, fees


def _comparable(fields: dict, fees: dict, shared: set) -> dict[str, dict[str, Any]]:
    """One document's fields by what they mean, not where they sit.

    Both formats number the fees in document order, so the same fee has a different pointer on each form. A fee is
    known by its fee_key, or by its name on an official form. Fees that share a name are told apart by the full label
    and amount, then by everything else on the row, never by their row number.
    """
    seen, identity, out = Counter(), {}, {}
    for base, fee in sorted(fees.items(), key=lambda item: dumps(item[1])):
        name = fee["name"]
        if name in shared:
            name = dumps([name, fee.get("label"), fee.get("amount_minor")])
            seen[name] += 1
            name = f"{name}#{seen[name]}"
        identity[base] = name
    for path, field in fields.items():
        if match := FEE_FIELD.match(path):
            fee = fees[match[1]]
            name = fee.get("label") or str(fee.get("fee_key") or "Fee").replace("_", " ")
            field["label"] = f"{name} · {match[2].removesuffix('_minor').replace('_', ' ').capitalize()}"
            path = f"/fees/{identity[match[1]]}/{match[2]}"
        out[path] = field
    return out


def compare_fields(rows1: list[dict[str, Any]], rows2: list[dict[str, Any]]) -> tuple[list, list, list]:
    """Fields only in the second document, only in the first, and different between them."""
    documents = [_fields(rows1), _fields(rows2)]
    shared = {name for _, fees in documents for name, count in Counter(fee["name"] for fee in fees.values()).items()
              if count > 1 or name is None}
    first, second = (_comparable(fields, fees, shared) for fields, fees in documents)

    def only(mine: dict, other: dict) -> list[dict[str, Any]]:
        return sorted(({"json_pointer": f["json_pointer"], "label": f["label"], "value": f["value"], "extraction_status": f["status"]}
                       for path, f in mine.items() if path not in other), key=lambda f: f["json_pointer"])

    changed = [{"json_pointer": b["json_pointer"], "label": b["label"], "before": a["value"], "after": b["value"],
                "before_status": a["status"], "after_status": b["status"]}
               for path, b in second.items() if (a := first.get(path)) and (a["value"], a["status"]) != (b["value"], b["status"])]
    return only(second, first), only(first, second), sorted(changed, key=lambda f: f["json_pointer"])
