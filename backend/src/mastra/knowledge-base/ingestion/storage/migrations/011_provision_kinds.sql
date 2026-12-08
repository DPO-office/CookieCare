-- Provision kinds: accept the structure vocabulary the outline extraction emits.
ALTER TABLE kb_provisions DROP CONSTRAINT kb_provisions_kind_check;
ALTER TABLE kb_provisions ADD CONSTRAINT kb_provisions_kind_check CHECK (
  kind IN ('article', 'paragraph', 'point', 'table', 'footnote', 'annex', 'definition',
    'rule', 'schedule', 'recital', 'chapter', 'section', 'illustration', 'unknown',
    'subsection', 'subparagraph', 'list_item', 'table_row', 'part', 'title',
    'preamble', 'division', 'proviso', 'explanation')
);
