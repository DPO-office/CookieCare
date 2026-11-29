-- Keep direct ownership and attachments alongside the assembled provision wording.
ALTER TABLE kb_provisions ADD COLUMN source_assembly JSONB
  CONSTRAINT kb_provisions_source_assembly_object CHECK (source_assembly IS NULL OR jsonb_typeof(source_assembly) = 'object');
