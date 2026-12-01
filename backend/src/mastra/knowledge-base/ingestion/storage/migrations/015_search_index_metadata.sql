-- Search index metadata: every indexed passage carries the filters a query narrows on before it searches, a
-- weighted keyword vector, and the stored context pack (which other provisions to read with it, and why).
-- Entries stay immutable: each belongs to one publication, and "live" means that publication is active, so
-- re-indexing or a new version writes new rows and supersedes the old publication instead of editing rows.
ALTER TABLE kb_sources ADD COLUMN tags TEXT[] NOT NULL DEFAULT '{}'::text[];
CREATE INDEX kb_sources_tags_gin_idx ON kb_sources USING GIN (tags);

ALTER TABLE kb_publications
  ADD COLUMN source_id TEXT REFERENCES kb_sources(id),
  ADD COLUMN lock_id TEXT REFERENCES kb_baseline_locks(id),
  ADD COLUMN activated_at TIMESTAMPTZ,
  ADD COLUMN error_message TEXT;
CREATE INDEX kb_publications_source_state_idx ON kb_publications (source_id, state);

ALTER TABLE kb_search_entries
  ADD COLUMN publication_id TEXT REFERENCES kb_publications(id),
  ADD COLUMN source_id TEXT REFERENCES kb_sources(id),
  ADD COLUMN instrument_id TEXT,
  ADD COLUMN jurisdiction TEXT,
  ADD COLUMN language TEXT,
  ADD COLUMN visibility TEXT,
  ADD COLUMN workspace_id TEXT,
  ADD COLUMN owner_user_id TEXT,
  ADD COLUMN provision_kind TEXT,
  ADD COLUMN is_operative BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN citation_label TEXT NOT NULL DEFAULT '',
  ADD COLUMN citation_path TEXT[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN citation_aliases TEXT[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN tags TEXT[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN effective_from DATE,
  ADD COLUMN effective_until DATE,
  ADD COLUMN chunk_index INTEGER NOT NULL DEFAULT 0 CHECK (chunk_index >= 0),
  ADD COLUMN chunk_count INTEGER NOT NULL DEFAULT 1 CHECK (chunk_count > 0),
  ADD COLUMN search_tsv TSVECTOR,
  ADD COLUMN dependency_provision_ids TEXT[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN dependency_reasons JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(dependency_reasons) = 'array'),
  ADD COLUMN external_dependencies JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(external_dependencies) = 'array');

-- The same passage may be indexed again by a later publication of the same version.
DROP INDEX kb_search_entry_identity;
CREATE UNIQUE INDEX kb_search_entry_identity ON kb_search_entries (
  coalesce(publication_id, ''), index_version, purpose,
  (CASE WHEN provision_id IS NOT NULL THEN 'provision'
        WHEN rule_id IS NOT NULL THEN 'requirement' ELSE 'profile' END),
  (coalesce(provision_id, rule_id, profile_id)),
  (coalesce(provision_revision, rule_revision, profile_revision)),
  text_hash
);

CREATE INDEX kb_search_publication_idx ON kb_search_entries (publication_id);
CREATE INDEX kb_search_scope_idx
  ON kb_search_entries (instrument_id, jurisdiction, provision_kind, is_operative);
CREATE INDEX kb_search_visibility_idx ON kb_search_entries (visibility, workspace_id, owner_user_id);
CREATE INDEX kb_search_version_idx ON kb_search_entries (source_version_id, index_version);
CREATE INDEX kb_search_aliases_gin_idx ON kb_search_entries USING GIN (citation_aliases);
CREATE INDEX kb_search_tags_gin_idx ON kb_search_entries USING GIN (tags);
CREATE INDEX kb_search_tsv_gin_idx ON kb_search_entries USING GIN (search_tsv);

-- Approximate nearest-neighbour index for the 1024-dimension embedding contract (DigitalOcean qwen3-embedding-0.6b,
-- vectors stored L2-normalised). The column is untyped VECTOR so a later model with other dimensions can sit beside
-- it under its own partial index.
DO $$
BEGIN
  EXECUTE 'CREATE INDEX kb_search_embedding_1024_hnsw_idx ON kb_search_entries
    USING hnsw ((embedding::vector(1024)) vector_cosine_ops) WHERE embedding_dimensions = 1024';
EXCEPTION WHEN others THEN
  RAISE NOTICE 'HNSW index not created: %', SQLERRM;
END;
$$;
