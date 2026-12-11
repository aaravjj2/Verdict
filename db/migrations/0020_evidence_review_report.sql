CREATE TABLE evidence_review_report (
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  report_json TEXT NOT NULL,
  report_hash TEXT NOT NULL,
  PRIMARY KEY (tenant_id, run_id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES agent_run (tenant_id, run_id) ON DELETE CASCADE
);
