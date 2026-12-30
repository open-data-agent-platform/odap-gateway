-- Additional schema for a NEW, isolated, semantic-only local control ledger.
-- Not a Gateway migration. A new target generation never revives an older approval.
CREATE TABLE pg_semantic_deployments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL, target TEXT NOT NULL, source_id TEXT NOT NULL,
  deployment_ref TEXT CHECK(deployment_ref IS NULL OR (length(deployment_ref)=71 AND deployment_ref LIKE 'sha256:%')),
  retired INTEGER NOT NULL DEFAULT 0 CHECK(retired IN (0,1)),
  observed_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY(tenant_id,target,source_id) REFERENCES postgresql_source_versions(tenant_id,target,id)
);
CREATE INDEX pg_semantic_deployment_head ON pg_semantic_deployments(tenant_id,target,id);
CREATE VIEW pg_semantic_latest AS SELECT d.*,
  (julianday(d.observed_at) BETWEEN julianday('now','-5 minutes') AND julianday('now')) AS fresh
FROM pg_semantic_deployments d
WHERE NOT EXISTS(SELECT 1 FROM pg_semantic_deployments n
  WHERE n.tenant_id=d.tenant_id AND n.target=d.target AND n.id>d.id);
CREATE TRIGGER pg_semantic_observation_update BEFORE UPDATE ON pg_semantic_deployments BEGIN SELECT RAISE(ABORT,'immutable observation'); END;
CREATE TRIGGER pg_semantic_observation_delete BEFORE DELETE ON pg_semantic_deployments BEGIN SELECT RAISE(ABORT,'immutable observation'); END;
CREATE TRIGGER pg_semantic_observation_replace BEFORE INSERT ON pg_semantic_deployments
WHEN EXISTS(SELECT 1 FROM pg_semantic_deployments WHERE id=NEW.id)
BEGIN SELECT RAISE(ABORT,'immutable observation'); END;

-- Retain a head change even if the operator later restores the old pointer.
CREATE TRIGGER pg_semantic_head_change AFTER UPDATE ON postgresql_source_heads
WHEN OLD.source_id<>NEW.source_id OR OLD.active<>NEW.active BEGIN
  INSERT INTO pg_semantic_deployments(tenant_id,target,source_id,retired)
  VALUES(OLD.tenant_id,OLD.target,OLD.source_id,1);
END;
CREATE TRIGGER pg_semantic_head_remove AFTER DELETE ON postgresql_source_heads BEGIN
  INSERT INTO pg_semantic_deployments(tenant_id,target,source_id,retired)
  VALUES(OLD.tenant_id,OLD.target,OLD.source_id,1);
END;
CREATE TRIGGER pg_semantic_head_replace BEFORE INSERT ON postgresql_source_heads
WHEN EXISTS(SELECT 1 FROM postgresql_source_heads WHERE tenant_id=NEW.tenant_id AND target=NEW.target)
BEGIN SELECT RAISE(ABORT,'use explicit head update'); END;

CREATE TABLE pg_semantic_bindings (
  generation INTEGER PRIMARY KEY AUTOINCREMENT,
  observation_id INTEGER NOT NULL REFERENCES pg_semantic_deployments(id),
  tenant_id TEXT NOT NULL, target TEXT NOT NULL, release_id TEXT NOT NULL,
  definition_digest TEXT NOT NULL, owner_id TEXT NOT NULL,
  binding_digest TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)),
  UNIQUE(tenant_id,release_id), UNIQUE(tenant_id,binding_digest),
  FOREIGN KEY(tenant_id,release_id) REFERENCES semantic_releases(tenant_id,id)
);
CREATE INDEX pg_semantic_head ON pg_semantic_bindings(tenant_id,target,generation);
-- Unknown pauses until fresh evidence arrives. A confirmed change is sticky
-- for this binding, including when the physical schema later matches again.
CREATE VIEW pg_semantic_deployment_status AS
SELECT b.generation, CASE
  WHEN EXISTS(SELECT 1 FROM pg_semantic_deployments d
    WHERE d.tenant_id=b.tenant_id AND d.target=b.target AND d.id>b.observation_id
    AND (d.retired=1 OR d.source_id<>o.source_id OR
      (d.deployment_ref IS NOT NULL AND d.deployment_ref<>o.deployment_ref))) THEN 'REAPPROVAL_REQUIRED'
  WHEN h.deployment_ref IS NULL OR h.fresh IS NOT 1
    THEN 'DEPLOYMENT_UNVERIFIED'
  ELSE 'CURRENT' END AS status
FROM pg_semantic_bindings b JOIN pg_semantic_deployments o ON o.id=b.observation_id
  AND o.tenant_id=b.tenant_id AND o.target=b.target AND o.deployment_ref=json_extract(b.payload,'$.deploymentRef')
  AND o.source_id=json_extract(b.payload,'$.sourceRevision')
JOIN pg_semantic_latest h ON h.tenant_id=b.tenant_id AND h.target=b.target;

CREATE TABLE pg_semantic_pins (
  tenant_id TEXT NOT NULL, request_id TEXT NOT NULL, generation INTEGER NOT NULL,
  PRIMARY KEY(tenant_id,request_id),
  FOREIGN KEY(tenant_id,request_id) REFERENCES postgresql_read_approvals(tenant_id,request_id),
  FOREIGN KEY(generation) REFERENCES pg_semantic_bindings(generation)
) WITHOUT ROWID;

-- No backfill. An approval issued without a binding is never upgraded by a later review.
CREATE TRIGGER pg_semantic_pin AFTER INSERT ON postgresql_read_approvals BEGIN
  INSERT INTO pg_semantic_pins
  SELECT q.tenant_id,q.id,b.generation FROM postgresql_current_requests q
    JOIN pg_semantic_bindings b ON b.tenant_id=q.tenant_id AND b.release_id=q.release_id
      AND b.owner_id=NEW.approved_by AND b.target=q.target AND b.definition_digest=q.definition_digest
      AND json_extract(b.payload,'$.actionDigest')=q.action_digest
    JOIN pg_semantic_deployment_status s ON s.generation=b.generation AND s.status='CURRENT'
    WHERE q.tenant_id=NEW.tenant_id AND q.id=NEW.request_id AND NEW.delegation_id IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM pg_semantic_bindings n
        WHERE n.tenant_id=b.tenant_id AND n.target=b.target AND n.generation>b.generation);
END;

CREATE VIEW pg_semantic_current AS
SELECT q.*,b.binding_digest,b.payload AS binding_json
FROM postgresql_claimable_reads q
JOIN pg_semantic_pins p ON p.tenant_id=q.tenant_id AND p.request_id=q.id
JOIN pg_semantic_bindings b ON b.generation=p.generation AND b.tenant_id=q.tenant_id
  AND b.release_id=q.release_id AND b.owner_id=q.owner_id AND b.target=q.target
  AND b.definition_digest=q.definition_digest AND json_extract(b.payload,'$.actionDigest')=q.action_digest
JOIN pg_semantic_deployment_status s ON s.generation=b.generation AND s.status='CURRENT'
JOIN postgresql_resource_usage u ON u.tenant_id=q.tenant_id AND u.budget_id=q.budget_id
WHERE u.unresolved_claims<u.limit_in_flight
  AND NOT EXISTS(SELECT 1 FROM pg_semantic_bindings n
    WHERE n.tenant_id=b.tenant_id AND n.target=b.target AND n.generation>b.generation);

CREATE TABLE pg_semantic_decisions (
  id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, request_id TEXT NOT NULL,
  stage TEXT NOT NULL CHECK(stage IN ('preflight','claim')),
  reason TEXT NOT NULL, intent_id TEXT UNIQUE,
  at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK((reason='CLAIMED')=(intent_id IS NOT NULL) AND (intent_id IS NULL OR stage='claim')),
  FOREIGN KEY(tenant_id,request_id) REFERENCES postgresql_read_requests(tenant_id,id)
);

-- The decision and native claim (including the existing receipt triggers) commit together.
CREATE TRIGGER pg_semantic_claim AFTER INSERT ON pg_semantic_decisions WHEN NEW.reason='CLAIMED' BEGIN
  INSERT INTO postgresql_read_claims(tenant_id,request_id,intent_id,claimed_by,budget_id,statement_digest)
  SELECT tenant_id,id,NEW.intent_id,requester_id,budget_id,statement_digest FROM pg_semantic_current
    WHERE tenant_id=NEW.tenant_id AND id=NEW.request_id;
  SELECT RAISE(ABORT,'missing semantic claim') WHERE changes()<>1;
END;
CREATE TRIGGER pg_semantic_require_decision BEFORE INSERT ON postgresql_read_claims BEGIN
  SELECT RAISE(ABORT,'semantic decision required') WHERE NOT EXISTS(
    SELECT 1 FROM pg_semantic_decisions WHERE tenant_id=NEW.tenant_id AND request_id=NEW.request_id
      AND intent_id=NEW.intent_id AND reason='CLAIMED');
END;

CREATE TRIGGER pg_semantic_binding_update BEFORE UPDATE ON pg_semantic_bindings BEGIN SELECT RAISE(ABORT,'immutable binding'); END;
CREATE TRIGGER pg_semantic_binding_delete BEFORE DELETE ON pg_semantic_bindings BEGIN SELECT RAISE(ABORT,'immutable binding'); END;
CREATE TRIGGER pg_semantic_binding_replace BEFORE INSERT ON pg_semantic_bindings
WHEN EXISTS(SELECT 1 FROM pg_semantic_bindings WHERE generation=NEW.generation OR
  (tenant_id=NEW.tenant_id AND (release_id=NEW.release_id OR binding_digest=NEW.binding_digest)))
BEGIN SELECT RAISE(ABORT,'immutable binding'); END;
CREATE TRIGGER pg_semantic_pin_update BEFORE UPDATE ON pg_semantic_pins BEGIN SELECT RAISE(ABORT,'immutable pin'); END;
CREATE TRIGGER pg_semantic_pin_delete BEFORE DELETE ON pg_semantic_pins BEGIN SELECT RAISE(ABORT,'immutable pin'); END;
CREATE TRIGGER pg_semantic_pin_replace BEFORE INSERT ON pg_semantic_pins
WHEN EXISTS(SELECT 1 FROM pg_semantic_pins WHERE tenant_id=NEW.tenant_id AND request_id=NEW.request_id)
BEGIN SELECT RAISE(ABORT,'immutable pin'); END;
CREATE TRIGGER pg_semantic_decision_update BEFORE UPDATE ON pg_semantic_decisions BEGIN SELECT RAISE(ABORT,'immutable decision'); END;
CREATE TRIGGER pg_semantic_decision_delete BEFORE DELETE ON pg_semantic_decisions BEGIN SELECT RAISE(ABORT,'immutable decision'); END;
CREATE TRIGGER pg_semantic_decision_replace BEFORE INSERT ON pg_semantic_decisions
WHEN EXISTS(SELECT 1 FROM pg_semantic_decisions WHERE id=NEW.id OR intent_id=NEW.intent_id)
BEGIN SELECT RAISE(ABORT,'immutable decision'); END;

-- Owner consent to disclose to the authenticated requester is separate from
-- approval to execute. Pinning a request also fixes its purpose and scope.
CREATE TABLE pg_semantic_recipients (
  tenant_id TEXT NOT NULL, request_id TEXT NOT NULL, principal_id TEXT NOT NULL,
  approved_by TEXT NOT NULL, approved_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  revoked_at TEXT,
  PRIMARY KEY(tenant_id,request_id),
  FOREIGN KEY(tenant_id,request_id) REFERENCES pg_semantic_pins(tenant_id,request_id)
) WITHOUT ROWID;
CREATE TRIGGER pg_recipient_guard BEFORE INSERT ON pg_semantic_recipients BEGIN
  SELECT RAISE(ABORT,'recipient unavailable') WHERE NEW.revoked_at IS NOT NULL OR
    EXISTS(SELECT 1 FROM pg_semantic_recipients WHERE tenant_id=NEW.tenant_id AND request_id=NEW.request_id) OR
    NOT EXISTS(SELECT 1 FROM pg_semantic_current WHERE tenant_id=NEW.tenant_id AND id=NEW.request_id
      AND requester_id=NEW.principal_id AND owner_id=NEW.approved_by);
END;
CREATE TRIGGER pg_recipient_revoke BEFORE UPDATE ON pg_semantic_recipients
WHEN OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL OR OLD.tenant_id<>NEW.tenant_id
  OR OLD.request_id<>NEW.request_id OR OLD.principal_id<>NEW.principal_id OR OLD.approved_by<>NEW.approved_by
  OR OLD.approved_at<>NEW.approved_at
BEGIN SELECT RAISE(ABORT,'revocation only'); END;
CREATE TRIGGER pg_recipient_delete BEFORE DELETE ON pg_semantic_recipients
BEGIN SELECT RAISE(ABORT,'immutable recipient'); END;

-- An outbound reservation is not a delivery acknowledgement. Never store a result here.
CREATE TABLE pg_semantic_disclosures (
  id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, intent_id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK(channel IN ('direct','cache','retry')),
  decision TEXT NOT NULL CHECK(decision IN ('authorized','denied','unconfirmed')),
  at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY(tenant_id,intent_id) REFERENCES postgresql_read_claims(tenant_id,intent_id)
);
CREATE UNIQUE INDEX pg_disclose_once ON pg_semantic_disclosures(tenant_id,intent_id) WHERE decision='authorized';
CREATE TRIGGER pg_disclosure_update BEFORE UPDATE ON pg_semantic_disclosures BEGIN SELECT RAISE(ABORT,'immutable disclosure'); END;
CREATE TRIGGER pg_disclosure_delete BEFORE DELETE ON pg_semantic_disclosures BEGIN SELECT RAISE(ABORT,'immutable disclosure'); END;
CREATE TRIGGER pg_disclosure_replace BEFORE INSERT ON pg_semantic_disclosures
WHEN EXISTS(SELECT 1 FROM pg_semantic_disclosures WHERE id=NEW.id OR
  (tenant_id=NEW.tenant_id AND intent_id=NEW.intent_id AND NEW.decision='authorized' AND decision='authorized'))
BEGIN SELECT RAISE(ABORT,'immutable disclosure'); END;

-- Claims consume contracts, so the execution-only claimable view is not a delivery grant.
CREATE VIEW pg_semantic_disclosable AS
SELECT q.*, c.intent_id,b.binding_digest,b.payload AS binding_json
FROM postgresql_agent_scopes q
JOIN postgresql_current_requests r ON r.tenant_id=q.tenant_id AND r.id=q.id
JOIN pg_semantic_pins p ON p.tenant_id=q.tenant_id AND p.request_id=q.id
JOIN pg_semantic_bindings b ON b.generation=p.generation AND b.tenant_id=q.tenant_id
  AND b.release_id=q.release_id AND b.target=q.target AND b.owner_id=r.owner_id
  AND b.definition_digest=q.definition_digest AND json_extract(b.payload,'$.actionDigest')=q.action_digest
JOIN pg_semantic_deployment_status s ON s.generation=b.generation AND s.status='CURRENT'
JOIN pg_semantic_recipients a ON a.tenant_id=q.tenant_id AND a.request_id=q.id
  AND a.principal_id=q.requester_id AND a.approved_by=r.owner_id AND a.revoked_at IS NULL
JOIN postgresql_read_claims c ON c.tenant_id=q.tenant_id AND c.request_id=q.id
  AND c.claimed_by=q.requester_id AND c.statement_digest=q.statement_digest
JOIN postgresql_read_observations o ON o.tenant_id=q.tenant_id AND o.request_id=q.id
  AND o.intent_id=c.intent_id AND o.outcome='succeeded'
JOIN contract_lifecycle l ON l.tenant_id=q.tenant_id AND l.contract_id=q.contract_id AND l.state='consumed'
WHERE NOT EXISTS(SELECT 1 FROM pg_semantic_bindings n
    WHERE n.tenant_id=b.tenant_id AND n.target=b.target AND n.generation>b.generation)
  AND NOT EXISTS(SELECT 1 FROM postgresql_read_stops x WHERE x.tenant_id=q.tenant_id AND x.request_id=q.id)
  AND NOT EXISTS(SELECT 1 FROM postgresql_cancellation_requests x WHERE x.tenant_id=q.tenant_id AND x.request_id=q.id);
