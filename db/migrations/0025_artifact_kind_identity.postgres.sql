-- One record per file and declared type. A file refused under the wrong type can be sent again under the right one.
ALTER TABLE artifact DROP CONSTRAINT artifact_tenant_id_loan_id_sha256_key;
ALTER TABLE artifact ADD CONSTRAINT artifact_tenant_id_loan_id_sha256_kind_key UNIQUE (tenant_id, loan_id, sha256, kind);
