-- Keep the live eligibility check correlated to one grant instead of
-- flattening its joins into every preparation, handoff and trigger plan.
-- Apply both statements in one migration transaction.
DROP VIEW current_delegable_grants;
CREATE VIEW current_delegable_grants AS
SELECT q.tenant_id,q.principal_id AS requester_id,q.id AS request_id,q.release_id,q.requested_agent_id,
  q.action_digest,g.granted_by AS owner_id,g.policy_revision,g.project_id,g.location,g.id AS grant_id,g.expires_at
FROM contract_human_grants g JOIN contract_requests q
  ON q.tenant_id=g.tenant_id AND q.principal_id=g.requester_id AND q.id=g.request_id
WHERE julianday(g.expires_at)>julianday('now')
  AND EXISTS(SELECT 1 FROM grantable_contract_requests e
    WHERE e.tenant_id=g.tenant_id AND e.requester_id=g.requester_id AND e.request_id=g.request_id AND e.owner_id=g.granted_by
      AND e.policy_revision=g.policy_revision AND e.project_id=g.project_id AND e.location=g.location);
