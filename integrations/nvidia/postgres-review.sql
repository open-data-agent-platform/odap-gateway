-- Optional extension for NEW isolated semantic control stores only.
-- The first owner decision is final for a revision, including on retries.
CREATE TABLE pg_nvidia_reviews (
  tenant_id TEXT NOT NULL, revision_id TEXT NOT NULL,
  candidate_digest TEXT NOT NULL, definition_digest TEXT NOT NULL,
  owner_id TEXT NOT NULL, evidence_ref TEXT NOT NULL CHECK(length(trim(evidence_ref))>0),
  decision TEXT NOT NULL CHECK(decision IN ('rejected','approved')),
  reason TEXT, approval_id TEXT,
  decided_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(tenant_id,revision_id),
  FOREIGN KEY(tenant_id,revision_id,definition_digest,owner_id)
    REFERENCES semantic_candidate_revisions(tenant_id,id,definition_digest,owner_id),
  CHECK((decision='rejected' AND reason IS NOT NULL AND reason IN ('mapping-mismatch','missing-evidence') AND approval_id IS NULL)
     OR (decision='approved' AND reason IS NULL AND approval_id IS NOT NULL))
);

CREATE TRIGGER nvidia_review_guard BEFORE INSERT ON pg_nvidia_reviews
WHEN EXISTS (SELECT 1 FROM pg_nvidia_reviews WHERE tenant_id=NEW.tenant_id AND revision_id=NEW.revision_id)
  OR NOT EXISTS (
    SELECT 1 FROM semantic_candidate_revisions r
    JOIN postgresql_current_sources s ON s.tenant_id=r.tenant_id AND s.owner_id=r.owner_id
      AND s.id=json_extract(r.definition_json,'$.sourceRevision') AND s.target=json_extract(r.definition_json,'$.target')
    JOIN control_memberships m ON m.tenant_id=s.tenant_id AND m.principal_id=s.owner_id AND m.active=1 AND m.role='owner'
    LEFT JOIN semantic_candidate_validations v ON v.tenant_id=r.tenant_id AND v.revision_id=r.id
    WHERE r.tenant_id=NEW.tenant_id AND r.id=NEW.revision_id AND r.owner_id=NEW.owner_id
      AND r.proposed_by<>r.owner_id AND r.definition_digest=NEW.definition_digest
      AND json_extract(r.definition_json,'$.profile')='odap.postgresql-metric.v1'
      AND r.provenance_ref='nvidia-postgres-v1/'||NEW.candidate_digest
      AND (NEW.decision='rejected' OR (v.definition_digest=r.definition_digest
        AND v.validated_by=r.owner_id AND v.evidence_ref=NEW.evidence_ref)))
BEGIN SELECT RAISE(ABORT,'unavailable review'); END;

CREATE TRIGGER nvidia_review_no_update BEFORE UPDATE ON pg_nvidia_reviews
BEGIN SELECT RAISE(ABORT,'immutable review'); END;
CREATE TRIGGER nvidia_review_no_delete BEFORE DELETE ON pg_nvidia_reviews
BEGIN SELECT RAISE(ABORT,'immutable review'); END;
CREATE TRIGGER nvidia_validation_guard BEFORE INSERT ON semantic_candidate_validations
WHEN EXISTS (SELECT 1 FROM pg_nvidia_reviews WHERE tenant_id=NEW.tenant_id AND revision_id=NEW.revision_id)
BEGIN SELECT RAISE(ABORT,'closed review'); END;

-- Generic approval commands must not bypass the upstream snapshot pin.
CREATE TRIGGER nvidia_approval_guard BEFORE INSERT ON semantic_candidate_approvals
WHEN EXISTS (SELECT 1 FROM semantic_candidate_revisions r WHERE r.tenant_id=NEW.tenant_id
  AND r.id=NEW.revision_id AND r.provenance_ref GLOB 'nvidia-postgres-v1/*')
AND NOT EXISTS (SELECT 1 FROM pg_nvidia_reviews WHERE tenant_id=NEW.tenant_id AND revision_id=NEW.revision_id
  AND owner_id=NEW.approved_by AND decision='approved' AND approval_id=NEW.id)
BEGIN SELECT RAISE(ABORT,'missing owner decision'); END;

-- The existing approval guard may ignore an occupied ID. Check the resulting
-- link inside the same statement so a failed approval cannot leave a decision.
CREATE TRIGGER nvidia_approval_link AFTER INSERT ON pg_nvidia_reviews WHEN NEW.decision='approved'
BEGIN
  INSERT INTO semantic_candidate_approvals(tenant_id,id,revision_id,approved_by)
  VALUES(NEW.tenant_id,NEW.approval_id,NEW.revision_id,NEW.owner_id);
  SELECT RAISE(ABORT,'approval not recorded') WHERE NOT EXISTS (
    SELECT 1 FROM semantic_candidate_approvals WHERE tenant_id=NEW.tenant_id AND id=NEW.approval_id
      AND revision_id=NEW.revision_id AND approved_by=NEW.owner_id);
END;
