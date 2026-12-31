-- One record per file and declared type. A file refused under the wrong type can be sent again under the right one.
-- SQLite cannot alter a UNIQUE constraint, so the table is rebuilt with its rows. Other tables point at it: their
-- checks wait for the commit, and refilling a table of the same name settles them.
PRAGMA defer_foreign_keys = ON;
CREATE TABLE artifact_v25 AS SELECT * FROM artifact;
DROP TABLE artifact;
CREATE TABLE artifact (
  tenant_id         TEXT NOT NULL,
  artifact_id       TEXT NOT NULL,
  loan_id           TEXT NOT NULL,
  sha256            TEXT NOT NULL,
  object_key        TEXT NOT NULL,
  mime              TEXT NOT NULL,
  size_bytes        INTEGER NOT NULL,
  kind              TEXT NOT NULL,
  source            TEXT NOT NULL,
  received_by       TEXT NOT NULL,
  received_at       TEXT NOT NULL,
  classification    TEXT NOT NULL,
  PRIMARY KEY (tenant_id, artifact_id),
  UNIQUE (tenant_id, loan_id, sha256, kind),
  FOREIGN KEY (tenant_id, loan_id) REFERENCES loan (tenant_id, loan_id)
);
INSERT INTO artifact (tenant_id, artifact_id, loan_id, sha256, object_key, mime, size_bytes, kind, source, received_by, received_at, classification)
  SELECT tenant_id, artifact_id, loan_id, sha256, object_key, mime, size_bytes, kind, source, received_by, received_at, classification FROM artifact_v25;
DROP TABLE artifact_v25;
CREATE INDEX artifact_latest_kind ON artifact (tenant_id, loan_id, kind, received_at, artifact_id);
CREATE TRIGGER artifact_no_update BEFORE UPDATE ON artifact BEGIN SELECT RAISE(ABORT, 'artifact is immutable'); END;
CREATE TRIGGER artifact_no_delete BEFORE DELETE ON artifact BEGIN SELECT RAISE(ABORT, 'artifact is immutable'); END;
