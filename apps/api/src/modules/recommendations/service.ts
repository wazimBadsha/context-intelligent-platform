import type { Pool } from "pg";
import { withTenantTransaction } from "../../middleware/tenantContext";

export class RecommendationNotFoundError extends Error {}

export interface RecommendationRecord {
  id: string;
  tenant_id: string;
  customer_id: string | null;
  action_type: string;
  strategy_used: string;
  priority_score: string | number;
  confidence: string | number;
  title: string;
  explanation: string;
  observed_facts: unknown[];
  inferred_signals: unknown[];
  unknown_gaps: string[];
  uncertainty_notes: string | null;
  evidence_refs: unknown[];
  suggested_action: Record<string, unknown>;
  is_holdout: boolean;
  status: string;
  expires_at: Date | null;
  created_at: Date;
}

const RECOMMENDATION_COLUMNS =
  "id, tenant_id, customer_id, action_type, strategy_used, priority_score, confidence, " +
  "title, explanation, observed_facts, inferred_signals, unknown_gaps, uncertainty_notes, " +
  "evidence_refs, suggested_action, is_holdout, status, expires_at, created_at";

export async function listActionableRecommendations(
  pool: Pool,
  tenantId: string,
  actorId: string,
  limit = 100
): Promise<{ items: RecommendationRecord[]; count: number }> {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const expired = await client.query<{ id: string }>(
      "UPDATE recommendations SET status = 'EXPIRED' " +
      "WHERE tenant_id = $1 AND status = 'PENDING_REVIEW' AND is_holdout = FALSE " +
      "AND expires_at IS NOT NULL AND expires_at <= NOW() RETURNING id",
      [tenantId]
    );
    for (const row of expired.rows) {
      await client.query(
        "INSERT INTO audit_logs (tenant_id, actor_id, action, target_type, target_id, metadata) " +
        "VALUES ($1, $2, 'RECOMMENDATION_EXPIRED', 'recommendation', $3, '{\"reason\":\"expired_before_review_queue\"}'::jsonb)",
        [tenantId, actorId, row.id]
      );
    }

    const result = await client.query<RecommendationRecord>(
      "SELECT " + RECOMMENDATION_COLUMNS + " FROM recommendations " +
      "WHERE tenant_id = $1 AND status = 'PENDING_REVIEW' AND is_holdout = FALSE " +
      "AND (expires_at IS NULL OR expires_at > NOW()) " +
      "ORDER BY priority_score DESC, created_at ASC LIMIT $2",
      [tenantId, Math.max(1, Math.min(limit, 200))]
    );
    return { items: result.rows, count: result.rowCount ?? result.rows.length };
  });
}

export async function inspectRecommendation(
  pool: Pool,
  tenantId: string,
  recommendationId: string
): Promise<RecommendationRecord> {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const result = await client.query<RecommendationRecord>(
      "SELECT " + RECOMMENDATION_COLUMNS +
      " FROM recommendations WHERE tenant_id = $1 AND id = $2",
      [tenantId, recommendationId]
    );
    if (!result.rows[0]) {
      throw new RecommendationNotFoundError("Recommendation was not found in this tenant.");
    }
    return result.rows[0];
  });
}
