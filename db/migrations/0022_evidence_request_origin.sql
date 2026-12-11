-- RFC-R2: Structured provenance for an evidence request. The origin names the exact report claim and
-- cited fields a human chose, so Requests can navigate back without parsing free-text instructions.

ALTER TABLE task ADD COLUMN origin_run_id TEXT;
ALTER TABLE task ADD COLUMN origin_report_hash TEXT;
ALTER TABLE task ADD COLUMN origin_claim_group TEXT;
ALTER TABLE task ADD COLUMN origin_claim_type TEXT;
ALTER TABLE task ADD COLUMN origin_claim_index INTEGER;
ALTER TABLE task ADD COLUMN origin_field_ids_json TEXT NOT NULL DEFAULT '[]';
