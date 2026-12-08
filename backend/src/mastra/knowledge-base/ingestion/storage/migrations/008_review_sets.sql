-- Review candidate sets: the exact provision revisions one preparation job put up for human review.
-- A replay of the same source version creates a new set; earlier sets, provisions and reviews stay intact.
CREATE TABLE kb_review_sets (
  id TEXT PRIMARY KEY,
  source_version_id TEXT NOT NULL REFERENCES kb_source_versions(id),
  job_id TEXT NOT NULL UNIQUE REFERENCES kb_ingestion_jobs(id),
  reconstruction_artifact_id TEXT NOT NULL,
  validation_artifact_id TEXT NOT NULL,
  provision_count INTEGER NOT NULL CHECK (provision_count >= 0),
  skipped_count INTEGER NOT NULL DEFAULT 0 CHECK (skipped_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE kb_review_set_members (
  review_set_id TEXT NOT NULL REFERENCES kb_review_sets(id),
  source_version_id TEXT NOT NULL,
  provision_id TEXT NOT NULL,
  provision_revision INTEGER NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  draft_provision_id TEXT NOT NULL,
  PRIMARY KEY (review_set_id, provision_id),
  UNIQUE (review_set_id, ordinal),
  FOREIGN KEY (source_version_id, provision_id, provision_revision)
    REFERENCES kb_provisions(source_version_id, id, revision)
);

CREATE INDEX kb_review_sets_version_idx ON kb_review_sets (source_version_id, created_at DESC);

CREATE TRIGGER kb_review_sets_immutable BEFORE UPDATE OR DELETE ON kb_review_sets
  FOR EACH ROW EXECUTE FUNCTION kb_reject_mutation();
CREATE TRIGGER kb_review_set_members_immutable BEFORE UPDATE OR DELETE ON kb_review_set_members
  FOR EACH ROW EXECUTE FUNCTION kb_reject_mutation();
