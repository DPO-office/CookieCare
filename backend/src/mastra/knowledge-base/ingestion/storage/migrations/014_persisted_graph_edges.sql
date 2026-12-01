-- Persisted graph edges: every link one preparation run extracted, as immutable revisions a reviewer can approve,
-- correct (a new revision) or reject. A review set records which edge revisions its run proposed and why it
-- flagged them. A baseline lock freezes the approved edges next to the approved provisions.
ALTER TABLE kb_legal_relation_revisions DROP CONSTRAINT kb_legal_relation_revisions_kind_check;
ALTER TABLE kb_legal_relation_revisions ADD CONSTRAINT kb_legal_relation_revisions_kind_check CHECK (
  kind IN ('refers_to', 'defines', 'defined_term', 'exempts_from', 'exception_to', 'exception_to_exemption',
    'conditional_exemption', 'notification_dependent_exemption', 'depends_on', 'alternative_to', 'interprets',
    'penalty_for', 'external_reference')
);

ALTER TABLE kb_legal_relation_revisions
  ADD COLUMN source_version_id TEXT REFERENCES kb_source_versions(id),
  ADD COLUMN status TEXT NOT NULL DEFAULT 'proposed'
    CHECK (status IN ('proposed', 'unresolved', 'ambiguous', 'external_unavailable')),
  -- The syntactic reading behind a generic refers_to, e.g. range_reference or explicit_relative_reference.
  ADD COLUMN reference_type TEXT,
  ADD COLUMN exact_mention TEXT NOT NULL DEFAULT '',
  ADD COLUMN detected_by TEXT[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN target_hint TEXT,
  ADD COLUMN external_target JSONB CHECK (external_target IS NULL OR jsonb_typeof(external_target) = 'object'),
  ADD COLUMN semantic_effect JSONB CHECK (semantic_effect IS NULL OR jsonb_typeof(semantic_effect) = 'object');

CREATE INDEX kb_legal_rel_source_kind_idx
  ON kb_legal_relation_revisions (source_provision_id, source_provision_revision, kind);
CREATE INDEX kb_legal_rel_target_kind_idx
  ON kb_legal_relation_revisions (target_provision_id, target_provision_revision, kind)
  WHERE target_provision_id IS NOT NULL;
CREATE INDEX kb_legal_rel_version_idx ON kb_legal_relation_revisions (source_version_id, status);
CREATE INDEX kb_relation_reviews_target_idx ON kb_relation_reviews (relation_id, relation_revision, reviewed_at DESC);

-- What one run proposed. Edge rows are content-addressed and shared by identical replays; flags stay per run.
CREATE TABLE kb_review_set_relations (
  review_set_id TEXT NOT NULL REFERENCES kb_review_sets(id),
  source_version_id TEXT NOT NULL REFERENCES kb_source_versions(id),
  relation_id TEXT NOT NULL,
  relation_revision INTEGER NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  draft_relationship_id TEXT NOT NULL,
  review_flags JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(review_flags) = 'array'),
  has_blocking_flag BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (review_set_id, relation_id),
  UNIQUE (review_set_id, ordinal),
  FOREIGN KEY (relation_id, relation_revision) REFERENCES kb_legal_relation_revisions(id, revision)
);
CREATE INDEX kb_review_set_relations_version_idx ON kb_review_set_relations (source_version_id, relation_id);

CREATE TRIGGER kb_review_set_relations_immutable BEFORE UPDATE OR DELETE ON kb_review_set_relations
  FOR EACH ROW EXECUTE FUNCTION kb_reject_mutation();

-- Locks written before this migration froze provisions only; they keep an empty edge manifest.
ALTER TABLE kb_baseline_locks
  ADD COLUMN relation_manifest JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(relation_manifest) = 'array'),
  ADD COLUMN relation_count INTEGER NOT NULL DEFAULT 0 CHECK (relation_count >= 0);
