import type { Pool } from "pg";
import { withTenantTransaction } from "../../middleware/tenantContext";
import {
  validateActionApproval,
  type ActionApprovalPayload
} from "./contract";

export class ApprovalNotFoundError extends Error {}
export class ApprovalConflictError extends Error {}
export class ApprovalActorMismatchError extends Error {}
export class ApprovalContractError extends Error {
  constructor(public readonly errors: string[]) {
    super(errors.join("; "));
  }
}

export interface ApprovalResult {
  recommendation_id: string;
  decision: "APPROVED" | "EDITED_AND_APPROVED" | "REJECTED";
  status: "APPROVED" | "EDITED_AND_APPROVED" | "REJECTED";
  reviewer_id: string;
  copilot_runs_advanced: number;
}

export async function reviewRecommendation(
  pool: Pool,
  tenantId: string,
  authenticatedActorId: string,
  payload: ActionApprovalPayload
): Promise<ApprovalResult | { expired: true; recommendation_id: string }> {
  const errors = validateActionApproval(payload);
  if (errors.length > 0) throw new ApprovalContractError(errors);
  if (payload.reviewer_id !== authenticatedActorId) {
    throw new ApprovalActorMismatchError("reviewer_id must match the authenticated actor.");
  }

  return withTenantTransaction(pool, tenantId, async (client) => {
    const selected = await client.query<{
      id: string;
      status: string;
      is_holdout: boolean;
      expires_at: Date | null;
    }>(
      "SELECT id, status, is_holdout, expires_at FROM recommendations " +
      "WHERE tenant_id = $1 AND id = $2 FOR UPDATE",
      [tenantId, payload.recommendation_id]
    );
    const recommendation = selected.rows[0];
    if (!recommendation) {
      throw new ApprovalNotFoundError("Recommendation was not found in this tenant.");
    }

    const expiryResult = await client.query<{ expired: boolean }>(
      "SELECT ($1::timestamptz IS NOT NULL AND $1::timestamptz <= NOW()) AS expired",
      [recommendation.expires_at]
    );
    if (recommendation.status === "PENDING_REVIEW" && expiryResult.rows[0]?.expired) {
      await client.query(
        "UPDATE recommendations SET status = 'EXPIRED' WHERE tenant_id = $1 AND id = $2",
        [tenantId, payload.recommendation_id]
      );
      await client.query(
        "INSERT INTO audit_logs (tenant_id, actor_id, action, target_type, target_id, metadata) " +
        "VALUES ($1, $2, 'RECOMMENDATION_EXPIRED', 'recommendation', $3, '{\"reason\":\"review_after_expiry\"}'::jsonb)",
        [tenantId, authenticatedActorId, payload.recommendation_id]
      );
      return { expired: true, recommendation_id: payload.recommendation_id };
    }

    if (
      recommendation.is_holdout ||
      recommendation.status === "HOLDOUT_SUPPRESSED" ||
      recommendation.status !== "PENDING_REVIEW"
    ) {
      throw new ApprovalConflictError(
        "Only unexpired PENDING_REVIEW recommendations may enter the approval state machine."
      );
    }

    const nextStatus = payload.decision;
    await client.query(
      "INSERT INTO action_approvals " +
      "(tenant_id, recommendation_id, reviewer_id, decision, edited_action, rejection_reason) " +
      "VALUES ($1, $2, $3, $4, $5::jsonb, $6)",
      [
        tenantId,
        payload.recommendation_id,
        authenticatedActorId,
        payload.decision,
        payload.edited_action ? JSON.stringify(payload.edited_action) : null,
        payload.rejection_reason ?? null
      ]
    );
    await client.query(
      "UPDATE recommendations SET status = $1 WHERE tenant_id = $2 AND id = $3",
      [nextStatus, tenantId, payload.recommendation_id]
    );

    let copilotRunsAdvanced = 0;
    if (payload.decision === "APPROVED" || payload.decision === "EDITED_AND_APPROVED") {
      const copilot = await client.query(
        "UPDATE copilot_runs SET state = 'APPROVED', updated_at = NOW() " +
        "WHERE tenant_id = $1 AND recommendation_id = $2 AND state = 'ACTION_PREPARED'",
        [tenantId, payload.recommendation_id]
      );
      copilotRunsAdvanced = copilot.rowCount ?? 0;
    }

    await client.query(
      "INSERT INTO audit_logs (tenant_id, actor_id, action, target_type, target_id, metadata) " +
      "VALUES ($1, $2, 'APPROVAL_DECIDED', 'recommendation', $3, $4::jsonb)",
      [
        tenantId,
        authenticatedActorId,
        payload.recommendation_id,
        JSON.stringify({
          decision: payload.decision,
          recommendation_status: nextStatus,
          copilot_runs_advanced: copilotRunsAdvanced,
          rejection_reason: payload.decision === "REJECTED" ? payload.rejection_reason : null
        })
      ]
    );

    return {
      recommendation_id: payload.recommendation_id,
      decision: payload.decision,
      status: nextStatus,
      reviewer_id: authenticatedActorId,
      copilot_runs_advanced: copilotRunsAdvanced
    };
  });
}
