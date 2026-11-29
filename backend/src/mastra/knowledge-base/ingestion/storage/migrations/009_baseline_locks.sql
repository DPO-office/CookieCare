-- Baseline locks: the human-approved provision revisions frozen as one source version's baseline.
-- One lock per source version. Publication (search index, embeddings) consumes the manifest later.
CREATE TABLE kb_baseline_locks (
  id TEXT PRIMARY KEY,
  source_version_id TEXT NOT NULL UNIQUE REFERENCES kb_source_versions(id),
  review_set_id TEXT NOT NULL REFERENCES kb_review_sets(id),
  manifest JSONB NOT NULL,
  manifest_hash TEXT NOT NULL CHECK (manifest_hash ~ '^[a-f0-9]{64}$'),
  provision_count INTEGER NOT NULL CHECK (provision_count > 0),
  note TEXT,
  locked_by TEXT NOT NULL REFERENCES users(id),
  locked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TRIGGER kb_baseline_locks_immutable BEFORE UPDATE OR DELETE ON kb_baseline_locks
  FOR EACH ROW EXECUTE FUNCTION kb_reject_mutation();
