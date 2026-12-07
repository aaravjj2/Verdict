-- RFC-R2: Persistent mortgage transaction workspace for Verdict Verify (PostgreSQL).

CREATE TABLE mortgage_offer (
  offer_id          TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL,
  loan_id           TEXT NOT NULL,
  lender_name       TEXT NOT NULL,
  external_ref      TEXT NOT NULL,
  note_rate_pct     TEXT NOT NULL,
  principal_minor   BIGINT NOT NULL,
  term_months       INTEGER NOT NULL,
  monthly_payment_minor BIGINT NOT NULL,
  upfront_costs_minor BIGINT NOT NULL DEFAULT 0,
  discount_points_pct TEXT,
  lender_credits_minor BIGINT NOT NULL DEFAULT 0,
  down_payment_minor BIGINT NOT NULL DEFAULT 0,
  cash_required_at_closing_minor BIGINT NOT NULL DEFAULT 0,
  total_interest_minor BIGINT NOT NULL DEFAULT 0,
  total_of_payments_minor BIGINT NOT NULL DEFAULT 0,
  apr_pct             TEXT,
  status              TEXT NOT NULL CHECK (status IN ('received', 'selected', 'rejected', 'superseded')),
  source_artifact_id  TEXT,
  received_at         TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  FOREIGN KEY (tenant_id, loan_id) REFERENCES loan (tenant_id, loan_id),
  FOREIGN KEY (tenant_id, source_artifact_id) REFERENCES artifact (tenant_id, artifact_id)
);

CREATE TABLE selected_offer (
  tenant_id   TEXT NOT NULL,
  loan_id     TEXT NOT NULL,
  offer_id    TEXT NOT NULL,
  selected_at TEXT NOT NULL,
  reason      TEXT,
  PRIMARY KEY (tenant_id, loan_id),
  FOREIGN KEY (tenant_id, loan_id) REFERENCES loan (tenant_id, loan_id),
  FOREIGN KEY (offer_id) REFERENCES mortgage_offer (offer_id)
);

CREATE TABLE document_history (
  document_id     TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  loan_id         TEXT NOT NULL,
  artifact_id     TEXT NOT NULL,
  document_kind   TEXT NOT NULL CHECK (document_kind IN ('loan_estimate', 'revised_loan_estimate', 'closing_disclosure', 'corrected_closing_disclosure')),
  revision        INTEGER,
  issued_on       TEXT,
  received_at     TEXT NOT NULL,
  superseded_at   TEXT,
  FOREIGN KEY (tenant_id, loan_id) REFERENCES loan (tenant_id, loan_id),
  FOREIGN KEY (tenant_id, artifact_id) REFERENCES artifact (tenant_id, artifact_id)
);

CREATE TABLE financial_question (
  question_id     TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  loan_id         TEXT NOT NULL,
  disputed_amount_minor BIGINT,
  original_document_id TEXT,
  original_page   INTEGER,
  revised_document_id TEXT,
  revised_page    INTEGER,
  explanation     TEXT NOT NULL,
  missing_information TEXT,
  question_text   TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('detected', 'requires_review', 'confirmed', 'question_prepared', 'response_received', 'correction_expected', 'revised_received', 'resolved', 'partially_resolved', 'unresolved')),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (question_id),
  FOREIGN KEY (tenant_id, loan_id) REFERENCES loan (tenant_id, loan_id),
  FOREIGN KEY (original_document_id) REFERENCES document_history (document_id),
  FOREIGN KEY (revised_document_id) REFERENCES document_history (document_id)
);

CREATE TABLE lender_explanation (
  explanation_id   TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL,
  loan_id          TEXT NOT NULL,
  question_id      TEXT NOT NULL,
  explanation_text TEXT NOT NULL,
  supporting_evidence_ids TEXT,
  received_at      TEXT NOT NULL,
  user_assessment  TEXT CHECK (user_assessment IN ('accepted', 'rejected', 'partial', 'pending')),
  assessed_at      TEXT,
  FOREIGN KEY (tenant_id, loan_id) REFERENCES loan (tenant_id, loan_id),
  FOREIGN KEY (question_id) REFERENCES financial_question (question_id)
);

CREATE TABLE discrepancy_link (
  discrepancy_id   TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL,
  loan_id          TEXT NOT NULL,
  question_id      TEXT NOT NULL,
  field_id         TEXT NOT NULL,
  artifact_id      TEXT NOT NULL,
  original_value   TEXT,
  revised_value    TEXT,
  difference_minor BIGINT,
  discrepancy_type TEXT NOT NULL CHECK (discrepancy_type IN ('arithmetic', 'regulatory', 'fee', 'rate', 'amount', 'other')),
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  FOREIGN KEY (tenant_id, loan_id) REFERENCES loan (tenant_id, loan_id),
  FOREIGN KEY (question_id) REFERENCES financial_question (question_id),
  FOREIGN KEY (tenant_id, field_id) REFERENCES field_evidence (tenant_id, field_id),
  FOREIGN KEY (tenant_id, artifact_id) REFERENCES artifact (tenant_id, artifact_id)
);

CREATE INDEX mortgage_offer_loan_idx ON mortgage_offer (tenant_id, loan_id);
CREATE INDEX document_history_loan_idx ON document_history (tenant_id, loan_id);
CREATE INDEX financial_question_loan_idx ON financial_question (tenant_id, loan_id);
CREATE INDEX lender_explanation_question_idx ON lender_explanation (tenant_id, question_id);
CREATE INDEX discrepancy_link_question_idx ON discrepancy_link (tenant_id, question_id);
