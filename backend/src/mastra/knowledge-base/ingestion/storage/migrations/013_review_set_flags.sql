-- Review flags per review set. A provision row is content-addressed, so every run that extracts the same text
-- shares it, while flags and the status derived from them are what one run found. Kept on the shared row, a
-- later run's flags were dropped by its ON CONFLICT DO NOTHING insert; each review set now keeps its own.
ALTER TABLE kb_review_set_members
  ADD COLUMN review_flags jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN reconstruction_status TEXT CHECK (reconstruction_status IN ('complete', 'needs_review', 'incomplete'));

-- Members are immutable; copying the values sets already hold is the one sanctioned change.
ALTER TABLE kb_review_set_members DISABLE TRIGGER kb_review_set_members_immutable;
UPDATE kb_review_set_members m SET review_flags = p.review_flags, reconstruction_status = p.reconstruction_status
  FROM kb_provisions p WHERE p.id = m.provision_id AND p.revision = m.provision_revision;
ALTER TABLE kb_review_set_members ENABLE TRIGGER kb_review_set_members_immutable;
ALTER TABLE kb_review_set_members ALTER COLUMN reconstruction_status SET NOT NULL;

ALTER TABLE kb_provisions DROP COLUMN review_flags;
