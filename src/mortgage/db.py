"""Database access: engine, migrations, transactions, clock and id helpers."""

from __future__ import annotations

import json
import os
import re
import secrets
import sqlite3
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Iterator

from sqlalchemy import Connection, Engine, create_engine, event, text

from .errors import Invalid

ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS = ROOT / "db" / "migrations"
_MIGRATE_LOCK = threading.Lock()
PG_MIGRATION_LOCK_KEY = 5580746173680001


@dataclass(frozen=True)
class Settings:
    database_url: str
    artifact_dir: Path
    demo_mode: bool
    view_url_secret: bytes
    max_artifact_bytes: int = 1_000_000
    rate_limit_per_minute: int = 600
    serve_frontend: bool = False
    embed_worker: bool = False
    frontend_home: str = "/dossier/"
    # Fixed `demo:<principal>` bearer identities. Local only; disable for any public demo.
    static_demo_tokens: bool = True
    # Exact origins (scheme://host:port) allowed to call the API cross-origin, besides the two counterparty sites.
    cors_origins: tuple[str, ...] = ()
    session_creation_per_minute: int = 20
    # Deployment (validated by mortgage.config). "local" keeps loopback defaults; "production" requires HTTPS origins.
    app_env: str = "local"
    public_origin: str | None = None
    title_origin: str | None = None
    insurance_origin: str | None = None
    trusted_hosts: tuple[str, ...] = ()
    model_router_origins: tuple[str, ...] = ()
    # Other agentic-web sites whose published networks the workspace may fetch or frame (not granted CORS).
    partner_origins: tuple[str, ...] = ()
    csp_mode: str = "enforce"
    hsts: bool = False
    # Files rendered for a deployment's origins (tools/render_deployment.py), served in front of frontend/.
    frontend_overlay_dir: Path | None = None
    # `tools/serve.py --demo` writes the synthetic personas and cases it seeded here. Local only:
    # GET /v1/demo/workspace publishes them so the sign-in page can offer one-click synthetic roles.
    synthetic_demo_manifest: Path | None = None
    # Hosted synthetic showcase: each visitor gets their own seeded invite-only organization. It is a
    # separate deployment from the public sandbox (DEMO_MODE), and persona entry is server-minted.
    showcase_mode: bool = False
    # Where the API reaches itself for the demonstration seeder, which speaks the ordinary HTTP API.
    showcase_seed_base: str | None = None
    # Public sandbox limits. Session creation is counted in the database, so every API process shares it.
    sessions_per_hour: int = 600
    max_active_sessions: int = 1000
    # Ed25519 public keys trusted to sign ClosingConfirmedExternalEvent: (key_id, issuer, base64 raw public key).
    # Demo mode also trusts a per-process synthetic settlement simulator key.
    settlement_issuer_keys: tuple[tuple[str, str, str], ...] = ()
    # Artifact storage: None → local `artifact_dir`; "s3://bucket/prefix" → S3-compatible object storage; "database" → this database.
    artifact_store: str | None = None
    s3_endpoint_url: str | None = None
    s3_region: str | None = None
    # Bearer token for the Prometheus scrape endpoint (/metrics). Unset → the endpoint returns 404.
    metrics_token: str | None = None
    max_runs_per_tenant: int = 200
    max_artifacts_per_tenant: int = 200
    max_tasks_per_tenant: int = 500
    max_records_per_tenant: int = 500  # of each kind: offers, questions, explanations, listed documents, discrepancies

    def __post_init__(self) -> None:
        from .config import normalize_valid_origin

        for attr in ("public_origin", "title_origin", "insurance_origin"):
            val = getattr(self, attr)
            if val is not None:
                object.__setattr__(self, attr, normalize_valid_origin(val))
        for attr in ("cors_origins", "model_router_origins", "partner_origins"):
            vals = getattr(self, attr)
            if vals:
                object.__setattr__(self, attr, tuple(normalize_valid_origin(v) for v in vals))

    @property
    def peer_origins(self) -> tuple[str, ...]:
        return tuple(o for o in (self.insurance_origin, self.title_origin) if o)

    @property
    def allowed_cors_origins(self) -> tuple[str, ...]:
        return tuple(dict.fromkeys((*self.peer_origins, *self.cors_origins)))

    @property
    def effective_trusted_hosts(self) -> tuple[str, ...]:
        from .config import LOCAL_TRUSTED_HOSTS
        return self.trusted_hosts or LOCAL_TRUSTED_HOSTS

    @staticmethod
    def from_env() -> "Settings":
        from .config import DEFAULT_MODEL_ROUTERS, validate

        var = ROOT / "var"
        env = os.environ.get
        def flag(name: str, default: str) -> bool:
            return env(name, default).strip().lower() == "true"

        def listed(name: str, default: str = "") -> tuple[str, ...]:
            return tuple(x.strip() for x in env(name, default).split(",") if x.strip())

        app_env = env("APP_ENV", "local").strip().lower()
        prod = app_env == "production"
        secret = env("VIEW_URL_SECRET", "")
        overlay = env("FRONTEND_OVERLAY_DIR", "").strip()
        settings = Settings(
            app_env=app_env,
            static_demo_tokens=flag("STATIC_DEMO_TOKENS", "false" if prod else "true"),
            cors_origins=listed("CORS_ORIGINS"),
            # Hosting services hand out postgres:// addresses; name the driver that is installed.
            database_url=re.sub(r"^postgres(ql)?://", "postgresql+psycopg://", env("DATABASE_URL", f"sqlite:///{var / 'mortgage.db'}")),
            artifact_dir=Path(env("ARTIFACT_DIR", str(var / "artifacts"))),
            demo_mode=flag("DEMO_MODE", "true"),
            view_url_secret=(secret or secrets.token_hex(32)).encode(),
            rate_limit_per_minute=int(env("RATE_LIMIT_PER_MINUTE", "600")),
            serve_frontend=flag("SERVE_FRONTEND", "false"),
            embed_worker=flag("EMBED_WORKER", "false"),
            frontend_home=env("FRONTEND_HOME", "/" if flag("SHOWCASE_MODE", "false") else "/dossier/"),
            public_origin=env("PUBLIC_ORIGIN", "").strip() or None,
            title_origin=env("TITLE_ORIGIN", "").strip() or None,
            insurance_origin=env("INSURANCE_ORIGIN", "").strip() or None,
            trusted_hosts=listed("TRUSTED_HOSTS"),
            model_router_origins=listed("MODEL_ROUTER_ORIGINS", ",".join(DEFAULT_MODEL_ROUTERS)),
            partner_origins=listed("PARTNER_ORIGINS"),
            csp_mode=env("CSP_MODE", "enforce").strip().lower(),
            hsts=flag("HSTS", "true" if prod else "false"),
            frontend_overlay_dir=Path(overlay) if overlay else None,
            synthetic_demo_manifest=Path(manifest) if (manifest := env("SYNTHETIC_DEMO_MANIFEST", "").strip()) else None,
            showcase_mode=flag("SHOWCASE_MODE", "false"),
            showcase_seed_base=env("SHOWCASE_SEED_BASE", "").strip() or None,
            session_creation_per_minute=int(env("SESSION_CREATION_PER_MINUTE", "20")),
            sessions_per_hour=int(env("SESSIONS_PER_HOUR", "600")),
            max_active_sessions=int(env("MAX_ACTIVE_SESSIONS", "1000")),
            max_runs_per_tenant=int(env("MAX_RUNS_PER_TENANT", "200")),
            max_artifacts_per_tenant=int(env("MAX_ARTIFACTS_PER_TENANT", "200")),
            max_tasks_per_tenant=int(env("MAX_TASKS_PER_TENANT", "500")),
            max_records_per_tenant=int(env("MAX_RECORDS_PER_TENANT", "500")),
            # key_id:issuer:base64-public-key entries, comma separated.
            settlement_issuer_keys=tuple(tuple(x.split(":", 2)) for x in listed("SETTLEMENT_ISSUER_KEYS")),  # type: ignore[misc]
            artifact_store=env("ARTIFACT_STORE", "").strip() or None,
            s3_endpoint_url=env("S3_ENDPOINT_URL", "").strip() or None,
            s3_region=env("S3_REGION", "").strip() or None,
            metrics_token=env("METRICS_TOKEN", "").strip() or None,
        )
        validate(settings, secret_from_env=bool(secret))
        return settings


# ----------------------------------------------------------------------------- clock / ids


class Clock:
    """Injectable clock. Tests replace `clock.offset` to move time forward."""

    def __init__(self) -> None:
        self.offset = timedelta(0)

    def now(self) -> datetime:
        return datetime.now(UTC) + self.offset

    def iso(self, dt: datetime | None = None) -> str:
        return (dt or self.now()).strftime("%Y-%m-%dT%H:%M:%S.%fZ")

    @staticmethod
    def parse(value: str) -> datetime:
        """Parse an ISO-8601 timestamp that carries an explicit UTC offset ('Z' or ±hh:mm). Naive values are refused."""
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            raise ValueError("timestamp must include a UTC offset")
        return dt.astimezone(UTC)


clock = Clock()


def new_id(prefix: str) -> str:
    return f"{prefix}-{secrets.token_hex(8)}"


def dumps(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def loads(value: str | None) -> Any:
    return None if value is None else json.loads(value)


# ----------------------------------------------------------------------------- engine


def _sqlite_statements(sql: str) -> list[str]:
    stmts: list[str] = []
    buf = ""
    for line in sql.splitlines(keepends=True):
        stripped = line.strip()
        if not buf and (not stripped or stripped.startswith("--")):
            continue
        buf += line
        if sqlite3.complete_statement(buf):
            stmts.append(buf)
            buf = ""
    if buf.strip():
        stmts.append(buf)
    return stmts


def _use_wal(cur: sqlite3.Cursor) -> None:
    """Only the first process to open a new file switches it. SQLite's own waiting does not cover that moment."""
    give_up = time.monotonic() + 30
    while True:
        try:
            cur.execute("PRAGMA journal_mode=WAL")
            return
        except sqlite3.OperationalError as exc:
            if "locked" not in str(exc) or time.monotonic() > give_up:
                raise
            time.sleep(0.05)


class Database:
    def __init__(self, url: str) -> None:
        self.url = url
        self.is_sqlite = url.startswith("sqlite")
        if self.is_sqlite:
            path = url.removeprefix("sqlite:///")
            if path and path != ":memory:":
                Path(path).parent.mkdir(parents=True, exist_ok=True)
            self.engine: Engine = create_engine(url, connect_args={"timeout": 30, "check_same_thread": False})

            @event.listens_for(self.engine, "connect")
            def _on_connect(dbapi_conn, _rec):  # pragma: no cover - driver plumbing
                dbapi_conn.isolation_level = None  # we issue BEGIN ourselves
                cur = dbapi_conn.cursor()
                cur.execute("PRAGMA foreign_keys=ON")
                cur.execute("PRAGMA busy_timeout=30000")
                _use_wal(cur)
                cur.close()

            @event.listens_for(self.engine, "begin")
            def _on_begin(conn):  # pragma: no cover - driver plumbing
                # Writers serialize up front (SQLite equivalent of taking row locks); readers open a
                # deferred snapshot instead, so a read never queues behind the worker's write lock.
                conn.exec_driver_sql(conn.get_execution_options().get("sqlite_begin", "BEGIN IMMEDIATE"))
        else:
            # A pooler such as PgBouncer hands each transaction any connection, so nothing is prepared on one.
            self.engine = create_engine(url, pool_pre_ping=True, connect_args={"prepare_threshold": None})

    @property
    def dialect(self) -> str:
        return "sqlite" if self.is_sqlite else "postgres"

    def for_update(self) -> str:
        """Row-lock suffix. SQLite already holds the write lock (BEGIN IMMEDIATE)."""
        return "" if self.is_sqlite else " FOR UPDATE"

    @contextmanager
    def tx(self) -> Iterator[Connection]:
        with self.engine.begin() as conn:
            yield conn

    @contextmanager
    def read(self) -> Iterator[Connection]:
        """Read-only transaction. On SQLite it opens a deferred (snapshot) transaction: the write lock is
        never taken, so concurrent reads do not obstruct each other or the worker. Read paths must not write."""
        with self.engine.connect().execution_options(sqlite_begin="BEGIN") as conn:
            yield conn

    def migrate(self) -> list[str]:
        applied: list[str] = []
        with _MIGRATE_LOCK:
            raw = self.engine.raw_connection()
            try:
                cur = raw.cursor()
                if self.is_sqlite:
                    cur.execute("BEGIN IMMEDIATE")
                    try:
                        cur.execute("CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)")
                        cur.execute("SELECT version FROM schema_migrations")
                        done = {r[0] for r in cur.fetchall()}
                        for path in sorted(MIGRATIONS.glob("*.sql")):
                            parts = path.name.split(".")
                            if len(parts) == 3 and parts[1] != self.dialect:
                                continue  # dialect-specific file for the other engine
                            version = parts[0]
                            if version in done:
                                continue
                            for stmt in _sqlite_statements(path.read_text(encoding="utf-8")):
                                cur.execute(stmt)
                            cur.execute("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", (version, clock.iso()))
                            done.add(version)
                            applied.append(path.name)
                        cur.execute("COMMIT")
                    except BaseException:
                        cur.execute("ROLLBACK")
                        raise
                else:
                    # The lock belongs to the transaction, not the connection: behind a pooler such as PgBouncer the
                    # next transaction may run on another connection.
                    def lock() -> set[str]:
                        cur.execute("SELECT pg_advisory_xact_lock(%s)", (PG_MIGRATION_LOCK_KEY,))
                        cur.execute("CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)")
                        cur.execute("SELECT version FROM schema_migrations")
                        return {r[0] for r in cur.fetchall()}

                    try:
                        done = lock()
                        raw.commit()
                        for path in sorted(MIGRATIONS.glob("*.sql")):
                            parts = path.name.split(".")
                            if len(parts) == 3 and parts[1] != self.dialect:
                                continue  # dialect-specific file for the other engine
                            version = parts[0]
                            if version in done:
                                continue
                            done = lock()  # another process may have applied it since
                            if version not in done:
                                cur.execute(path.read_text(encoding="utf-8"))
                                cur.execute("INSERT INTO schema_migrations (version, applied_at) VALUES (%s, %s)", (version, clock.iso()))
                                done.add(version)
                                applied.append(path.name)
                            raw.commit()
                    except BaseException:
                        raw.rollback()
                        raise
            finally:
                raw.close()
        return applied


def _storable(params: dict[str, Any]) -> dict[str, Any]:
    """Refuse text the database cannot hold. PostgreSQL has no null character, and neither database takes half of a
    character pair; both are legal inside JSON, so a request can carry them."""
    for value in params.values():
        if isinstance(value, str):
            try:
                if "\0" not in value and (value.isascii() or value.encode("utf-8")):
                    continue
            except UnicodeEncodeError:
                pass
            if value:
                raise Invalid("text contains a character that cannot be stored")
    return params


def one(conn: Connection, sql: str, **params: Any) -> dict[str, Any] | None:
    row = conn.execute(text(sql), _storable(params)).mappings().first()
    return dict(row) if row else None


def all_rows(conn: Connection, sql: str, **params: Any) -> list[dict[str, Any]]:
    return [dict(r) for r in conn.execute(text(sql), _storable(params)).mappings().all()]


def execute(conn: Connection, sql: str, **params: Any) -> int:
    return conn.execute(text(sql), _storable(params)).rowcount


def insert(conn: Connection, table: str, row: dict[str, Any]) -> None:
    insert_many(conn, table, [row])


def insert_many(conn: Connection, table: str, rows: list[dict[str, Any]]) -> None:
    if not rows:
        return
    keys = rows[0].keys()
    if any(row.keys() != keys for row in rows[1:]):
        raise ValueError("insert rows must have the same columns")
    cols = ", ".join(keys)
    vals = ", ".join(f":{k}" for k in keys)
    conn.execute(text(f"INSERT INTO {table} ({cols}) VALUES ({vals})"), [_storable(row) for row in rows])
