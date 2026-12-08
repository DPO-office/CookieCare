-- Review flags: why extraction asks a reviewer to look at a provision (and at edges whose mention it holds).
-- Each flag is {code, severity: blocking|advisory, message, evidence?, relationshipId?}. A human correction
-- creates a new revision with no flags.
ALTER TABLE kb_provisions ADD COLUMN IF NOT EXISTS review_flags jsonb NOT NULL DEFAULT '[]'::jsonb;
