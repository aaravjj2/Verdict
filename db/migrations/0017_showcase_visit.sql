-- Hosted showcase visits. Each row is one visitor's own synthetic organization (tenant_id), seeded
-- by the demonstration seeder and reachable only through that visitor's HttpOnly visit cookie.
-- The row never holds a credential or a passphrase: entry derives the persona passphrase from
-- VIEW_URL_SECRET, so a database copy alone cannot sign anyone in.
CREATE TABLE showcase_visit (
  visit_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  manifest_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX showcase_visit_expiry_idx ON showcase_visit (expires_at);