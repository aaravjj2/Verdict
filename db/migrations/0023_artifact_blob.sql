-- Uploaded files for hosts without a shared disk (ARTIFACT_STORE=database). Keys are content hashes and every read is
-- checked against the hash, so a row is written once and never updated. SQLite accepts the BYTEA type name as it is.
CREATE TABLE artifact_blob (
  object_key TEXT PRIMARY KEY,
  data BYTEA NOT NULL
);
