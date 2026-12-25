-- A case made only to compare documents is never checked against its placeholder terms.
ALTER TABLE loan ADD COLUMN purpose TEXT NOT NULL DEFAULT 'CLOSING' CHECK (purpose IN ('CLOSING', 'COMPARISON'));
