-- RFC-R1: field-level extraction status for standard LE/CD PDF intake.
ALTER TABLE field_evidence ADD COLUMN extraction_status TEXT NOT NULL DEFAULT 'extracted'
  CHECK (extraction_status IN ('extracted', 'confirmed', 'ambiguous', 'conflicting', 'missing', 'unsupported'));

CREATE INDEX field_evidence_extraction_status_idx ON field_evidence (extraction_status);
