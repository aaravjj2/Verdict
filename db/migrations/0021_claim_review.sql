-- RFC-R2: Advisory claim-level support review. Annotations live beside the immutable report and
-- never modify report_json; the latest annotation per claim is advisory, not an approval.

CREATE TABLE claim_review (
  tenant_id TEXT NOT NULL,
  claim_review_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  report_hash TEXT NOT NULL,
  loan_id TEXT NOT NULL,
  claim_group TEXT NOT NULL CHECK (claim_group IN ('observations', 'conflicts')),
  claim_index INTEGER NOT NULL CHECK (claim_index >= 0),
  claim_type TEXT NOT NULL CHECK (claim_type IN ('SOURCE', 'FINANCIAL', 'EXECUTION', 'AUDIT', 'TASK', 'HYPOTHESIS')),
  classification TEXT NOT NULL CHECK (classification IN
    ('DIRECTLY_SUPPORTED', 'PARTIALLY_SUPPORTED', 'UNSUPPORTED', 'CONTRADICTED', 'UNABLE_TO_VERIFY')),
  note TEXT NOT NULL DEFAULT '',
  reviewer_principal_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, claim_review_id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES agent_run (tenant_id, run_id) ON DELETE CASCADE
);

CREATE INDEX claim_review_lookup ON claim_review (tenant_id, run_id, report_hash);
