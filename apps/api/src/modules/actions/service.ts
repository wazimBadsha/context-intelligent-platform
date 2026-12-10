import type { Pool, PoolClient } from "pg";
import { withTenantTransaction } from "../../middleware/tenantContext";

export class ActionRecommendationNotFoundError extends Error {}
export class ActionConflictError extends Error {}
export class ActionIdempotencyConflictError extends Error {}

type ExecutionResult =
  | { kind: "dispatched" | "replayed"; outcome: Record<string, unknown> }
  | { kind: "blocked"; statusCode: 403 | 409; error: string; message: string };

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

async function appendBlockedAudit(
  client: PoolClient,
  tenantId: string,
  actorId: string,
  recommendationId: string,
  reason: string
): Promise<void> {
  await client.query(
    "INSERT INTO audit_logs (tenant_id, actor_id, action, target_type, target_id, metadata) " +
    "VALUES ($1, $2, 'ACTION_DISPATCH_BLOCKED', 'recommendation', $3, $4::jsonb)",
    [tenantId, actorId, recommendationId, JSON.stringify({ reason })]
  );
}

export async function executeApprovedRecommendation(
  pool: Pool,
  tenantId: string,
  actorId: string,
  recommendationId: string,
  idempotencyKey: string
): Promise<ExecutionResult> {
  const normalizedKey = idempotencyKey.trim();
  if (!normalizedKey || normalizedKey.length > 200) {
    throw new ActionConflictError("idempotency_key must contain 1-200 characters.");
  }

  return withTenantTransaction(pool, tenantId, async (client) => {
    // Lock order mirrors DPDP erasure: customer first, then recommendation.
    const initial = await client.query<{ customer_id: string | null }>(
      "SELECT customer_id FROM recommendations WHERE tenant_id = $1 AND id = $2",
      [tenantId, recommendationId]
    );
    if (!initial.rows[0]) {
      throw new ActionRecommendationNotFoundError("Recommendation was not found in this tenant.");
    }

    let customer: {
      id: string;
      tenant_id: string;
      consent_status: string;
      display_name: string | null;
      primary_email: string | null;
      primary_phone_e164: string | null;
    } | null = null;

    if (initial.rows[0].customer_id) {
      const customerResult = await client.query<{
        id: string;
        tenant_id: string;
        consent_status: string;
        display_name: string | null;
        primary_email: string | null;
        primary_phone_e164: string | null;
      }>(
        "SELECT id, tenant_id, consent_status, display_name, primary_email, primary_phone_e164 " +
        "FROM customers WHERE tenant_id = $1 AND id = $2 FOR UPDATE",
        [tenantId, initial.rows[0].customer_id]
      );
      customer = customerResult.rows[0] ?? null;
    }

    const selected = await client.query<{
      id: string;
      tenant_id: string;
      customer_id: string | null;
      action_type: string;
      suggested_action: unknown;
      status: string;
      is_holdout: boolean;
      expires_at: Date | null;
    }>(
      "SELECT id, tenant_id, customer_id, action_type, suggested_action, status, is_holdout, expires_at " +
      "FROM recommendations WHERE tenant_id = $1 AND id = $2 FOR UPDATE",
      [tenantId, recommendationId]
    );
    const recommendation = selected.rows[0];
    if (!recommendation) {
      throw new ActionRecommendationNotFoundError("Recommendation was not found in this tenant.");
    }
    if (recommendation.customer_id !== initial.rows[0].customer_id) {
      throw new ActionConflictError("Recommendation customer ownership changed during dispatch.");
    }

    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [tenantId + "|action-idempotency|" + normalizedKey]
    );
    const keyOwner = await client.query<{ recommendation_id: string }>(
      "SELECT recommendation_id FROM action_outcomes WHERE tenant_id = $1 AND idempotency_key = $2",
      [tenantId, normalizedKey]
    );
    if (keyOwner.rows[0] && keyOwner.rows[0].recommendation_id !== recommendationId) {
      return {
        kind: "blocked",
        statusCode: 409,
        error: "IDEMPOTENCY_KEY_ALREADY_USED",
        message: "This idempotency key is already associated with another recommendation."
      };
    }

    const existing = await client.query<Record<string, unknown>>(
      "SELECT id, tenant_id, recommendation_id, idempotency_key, attribution_type, executed_at, channel, " +
      "dispatched_payload, delivery_status, outcome_status, attributed_revenue, measured_at " +
      "FROM action_outcomes WHERE tenant_id = $1 AND recommendation_id = $2",
      [tenantId, recommendationId]
    );
    if (existing.rows[0]) {
      if (recommendation.status === "HOLDOUT_SUPPRESSED" || recommendation.is_holdout) {
        return {
          kind: "blocked",
          statusCode: 409,
          error: "HOLDOUT_NOT_DISPATCHABLE",
          message: "Holdout control recommendations are never dispatched."
        };
      }
      if (recommendation.status === "EXECUTED" || existing.rows[0].attribution_type === "INTERVENTION") {
        return { kind: "replayed", outcome: existing.rows[0] };
      }
    }

    if (recommendation.is_holdout || recommendation.status === "HOLDOUT_SUPPRESSED") {
      await appendBlockedAudit(client, tenantId, actorId, recommendationId, "holdout_suppressed");
      return {
        kind: "blocked",
        statusCode: 409,
        error: "HOLDOUT_NOT_DISPATCHABLE",
        message: "Holdout control recommendations are never dispatched."
      };
    }

    if (
      ["PENDING_REVIEW", "APPROVED", "EDITED_AND_APPROVED"].includes(recommendation.status) &&
      recommendation.expires_at &&
      recommendation.expires_at.getTime() <= Date.now()
    ) {
      await client.query(
        "UPDATE recommendations SET status = 'EXPIRED' WHERE tenant_id = $1 AND id = $2",
        [tenantId, recommendationId]
      );
      await appendBlockedAudit(client, tenantId, actorId, recommendationId, "recommendation_expired_before_dispatch");
      return {
        kind: "blocked",
        statusCode: 409,
        error: "RECOMMENDATION_EXPIRED",
        message: "Expired recommendations cannot be dispatched."
      };
    }

    if (recommendation.status !== "APPROVED" && recommendation.status !== "EDITED_AND_APPROVED") {
      await appendBlockedAudit(client, tenantId, actorId, recommendationId, "recommendation_not_approved:" + recommendation.status);
      return {
        kind: "blocked",
        statusCode: 409,
        error: "EXPLICIT_APPROVAL_REQUIRED",
        message: "Only APPROVED or EDITED_AND_APPROVED recommendations may be dispatched."
      };
    }

    if (recommendation.customer_id !== null && !customer) {
      await appendBlockedAudit(client, tenantId, actorId, recommendationId, "customer_not_found_in_tenant");
      return {
        kind: "blocked",
        statusCode: 403,
        error: "CUSTOMER_NOT_AVAILABLE",
        message: "The customer is not available inside this tenant."
      };
    }
    if (customer && customer.tenant_id !== tenantId) {
      await appendBlockedAudit(client, tenantId, actorId, recommendationId, "customer_tenant_mismatch");
      return {
        kind: "blocked",
        statusCode: 403,
        error: "CUSTOMER_TENANT_MISMATCH",
        message: "Customer ownership could not be verified."
      };
    }
    // The customer row is locked and consent is checked immediately before dispatch payload hydration.
    if (customer && customer.consent_status !== "GRANTED") {
      await appendBlockedAudit(client, tenantId, actorId, recommendationId, "consent_not_granted:" + customer.consent_status);
      return {
        kind: "blocked",
        statusCode: 403,
        error: "CUSTOMER_CONSENT_NOT_GRANTED",
        message: "Dispatch is blocked because customer consent is not GRANTED."
      };
    }

    let action = asObject(recommendation.suggested_action);
    if (recommendation.status === "EDITED_AND_APPROVED") {
      const approval = await client.query<{ edited_action: unknown }>(
        "SELECT edited_action FROM action_approvals " +
        "WHERE tenant_id = $1 AND recommendation_id = $2 AND decision = 'EDITED_AND_APPROVED'",
        [tenantId, recommendationId]
      );
      if (!approval.rows[0] || !approval.rows[0].edited_action) {
        throw new ActionConflictError("EDITED_AND_APPROVED recommendation has no persisted edited_action.");
      }
      action = { ...action, ...asObject(approval.rows[0].edited_action) };
    }

    const channel = action.channel;
    if (channel !== "whatsapp" && channel !== "email" && channel !== "internal_task") {
      throw new ActionConflictError("Approved action has an unsupported dispatch channel.");
    }
    if (recommendation.customer_id === null) {
      if (recommendation.action_type !== "stock_check" || channel !== "internal_task") {
        throw new ActionConflictError("Customer-less operational actions must be stock_check/internal_task.");
      }
    }

    let recipient = typeof action.recipient === "string" ? action.recipient : "";
    if (channel === "whatsapp") {
      if (!customer?.primary_phone_e164) {
        return {
          kind: "blocked",
          statusCode: 409,
          error: "RECIPIENT_PHONE_UNAVAILABLE",
          message: "No phone number is available for the approved WhatsApp action."
        };
      }
      recipient = customer.primary_phone_e164;
    } else if (channel === "email") {
      if (!customer?.primary_email) {
        return {
          kind: "blocked",
          statusCode: 409,
          error: "RECIPIENT_EMAIL_UNAVAILABLE",
          message: "No email address is available for the approved email action."
        };
      }
      recipient = customer.primary_email;
    }

    const customerName = customer?.display_name?.trim() || "there";
    const hydrate = (value: unknown): string =>
      typeof value === "string" ? value.replace(/\[CUSTOMER_1\]/g, customerName) : "";
    const dispatchedPayload: Record<string, unknown> = {
      channel,
      recipient,
      subject: action.subject === null ? null : hydrate(action.subject),
      draft_message: hydrate(action.draft_message),
      recommendation_id: recommendationId,
      dispatch_mode: "mock"
    };

    const outcome = await client.query<Record<string, unknown>>(
      "INSERT INTO action_outcomes " +
      "(tenant_id, recommendation_id, idempotency_key, attribution_type, channel, dispatched_payload, " +
      "delivery_status, outcome_status, executed_at) " +
      "VALUES ($1, $2, $3, 'INTERVENTION', $4, $5::jsonb, 'MOCK_SENT', 'PENDING', NOW()) " +
      "RETURNING id, tenant_id, recommendation_id, idempotency_key, attribution_type, executed_at, channel, " +
      "dispatched_payload, delivery_status, outcome_status, attributed_revenue, measured_at",
      [tenantId, recommendationId, normalizedKey, channel, JSON.stringify(dispatchedPayload)]
    );
    await client.query(
      "UPDATE recommendations SET status = 'EXECUTED' WHERE tenant_id = $1 AND id = $2",
      [tenantId, recommendationId]
    );
    await client.query(
      "INSERT INTO audit_logs (tenant_id, actor_id, action, target_type, target_id, metadata) " +
      "VALUES ($1, $2, 'ACTION_DISPATCHED', 'recommendation', $3, $4::jsonb)",
      [tenantId, actorId, recommendationId, JSON.stringify({
        action_outcome_id: outcome.rows[0].id,
        delivery_status: "MOCK_SENT",
        attribution_type: "INTERVENTION",
        channel
      })]
    );
    return { kind: "dispatched", outcome: outcome.rows[0] };
  });
}

function isOptOutEvent(event: { event_type: string; payload: unknown }): boolean {
  if (event.event_type !== "message_received") return false;
  const payload = asObject(event.payload);
  if (payload.opt_out === true || payload.unsubscribe === true || payload.is_opt_out === true) return true;
  const content = [payload.message, payload.text, payload.body]
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .trim()
    .toLowerCase();
  return /(?:^|\b)(?:stop|unsubscribe|opt\s*out|remove me)(?:\b|$)/i.test(content);
}

function revenueFromEvent(payloadValue: unknown): number {
  const payload = asObject(payloadValue);
  for (const key of ["attributed_revenue", "amount", "total", "synthetic_value_inr", "order_total"]) {
    const value = Number(payload[key]);
    if (payload[key] !== undefined && payload[key] !== null && Number.isFinite(value) && value >= 0) {
      return value;
    }
  }
  return 0;
}

export async function measureTenantOutcomes(
  pool: Pool,
  tenantId: string
): Promise<{ controls_created: number; outcomes_measured: number }> {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const controls = await client.query(
      "INSERT INTO action_outcomes " +
      "(tenant_id, recommendation_id, idempotency_key, attribution_type, executed_at, channel, " +
      "dispatched_payload, delivery_status, outcome_status) " +
      "SELECT r.tenant_id, r.id, 'holdout:' || r.id::text, 'HOLDOUT_CONTROL', r.created_at, " +
      "COALESCE(r.suggested_action->>'channel', 'internal_task'), '{}'::jsonb, 'HOLDOUT_SKIPPED', 'PENDING' " +
      "FROM recommendations r WHERE r.tenant_id = $1 AND r.is_holdout = TRUE " +
      "AND r.status = 'HOLDOUT_SUPPRESSED' " +
      "ON CONFLICT (tenant_id, recommendation_id) DO NOTHING RETURNING id",
      [tenantId]
    );

    const pending = await client.query<{
      id: string;
      recommendation_id: string;
      attribution_type: "INTERVENTION" | "HOLDOUT_CONTROL";
      executed_at: Date;
      customer_id: string | null;
    }>(
      "SELECT ao.id, ao.recommendation_id, ao.attribution_type, ao.executed_at, r.customer_id " +
      "FROM action_outcomes ao JOIN recommendations r " +
      "ON r.tenant_id = ao.tenant_id AND r.id = ao.recommendation_id " +
      "WHERE ao.tenant_id = $1 AND ao.outcome_status = 'PENDING'",
      [tenantId]
    );

    let measured = 0;
    const now = Date.now();
    for (const outcome of pending.rows) {
      const start = new Date(outcome.executed_at);
      const windowEnd = new Date(start.getTime() + 14 * 24 * 60 * 60 * 1000);
      if (now < windowEnd.getTime()) continue;

      const events = outcome.customer_id
        ? await client.query<{
            id: string;
            event_type: string;
            occurred_at: Date;
            payload: unknown;
          }>(
            "SELECT id, event_type, occurred_at, payload FROM events " +
            "WHERE tenant_id = $1 AND customer_id = $2 AND occurred_at >= $3 AND occurred_at < $4 " +
            "AND event_type IN ('order_placed', 'message_received', 'complaint_opened') " +
            "ORDER BY occurred_at ASC, id ASC",
            [tenantId, outcome.customer_id, start, windowEnd]
          )
        : { rows: [] as Array<{ id: string; event_type: string; occurred_at: Date; payload: unknown }> };

      const negativeEvents = events.rows.filter((event) =>
        event.event_type === "complaint_opened" || isOptOutEvent(event)
      );
      const replyEvents = events.rows.filter((event) =>
        event.event_type === "message_received" && !isOptOutEvent(event)
      );
      const orderEvents = events.rows.filter((event) => event.event_type === "order_placed");

      const firstNegative = negativeEvents[0];
      const firstOrder = orderEvents[0];
      let outcomeStatus: "CONVERTED" | "REPLIED" | "NEGATIVE" | "NO_RESPONSE";
      let measuredEventId: string | null = null;
      let attributedRevenue = 0;

      if (firstNegative && (!firstOrder || firstNegative.occurred_at.getTime() <= firstOrder.occurred_at.getTime())) {
        outcomeStatus = "NEGATIVE";
        measuredEventId = String(firstNegative.id);
      } else if (firstOrder) {
        outcomeStatus = "CONVERTED";
        measuredEventId = String(firstOrder.id);
        for (const orderEvent of orderEvents) {
          if (!firstNegative || orderEvent.occurred_at.getTime() < firstNegative.occurred_at.getTime()) {
            attributedRevenue += revenueFromEvent(orderEvent.payload);
          }
        }
      } else if (replyEvents[0]) {
        outcomeStatus = "REPLIED";
        measuredEventId = String(replyEvents[0].id);
      } else {
        outcomeStatus = "NO_RESPONSE";
      }

      const measurementDetails = {
        window_start: start.toISOString(),
        window_end: windowEnd.toISOString(),
        conversion_event_ids: orderEvents.map((event) => String(event.id)),
        reply_event_ids: replyEvents.map((event) => String(event.id)),
        negative_event_ids: negativeEvents.map((event) => String(event.id))
      };
      await client.query(
        "UPDATE action_outcomes SET outcome_status = $1, attributed_revenue = $2, measured_at = NOW(), " +
        "measured_event_id = $3, reply_observed = $4, negative_observed = $5, measurement_details = $6::jsonb " +
        "WHERE tenant_id = $7 AND id = $8 AND outcome_status = 'PENDING'",
        [
          outcomeStatus,
          attributedRevenue,
          measuredEventId,
          replyEvents.length > 0,
          negativeEvents.length > 0,
          JSON.stringify(measurementDetails),
          tenantId,
          outcome.id
        ]
      );
      measured += 1;
    }

    return { controls_created: controls.rowCount ?? 0, outcomes_measured: measured };
  });
}

export interface AttributionMetric {
  total_records: number;
  conversion_count: number;
  conversion_rate: number;
  reply_count: number;
  reply_rate: number;
  attributed_revenue: number;
}

export async function getAttributionSummary(
  pool: Pool,
  tenantId: string
): Promise<{
  intervention: AttributionMetric;
  holdout_control: AttributionMetric;
  incremental_conversion_lift: number;
  attribution_window_days: 14;
}> {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const result = await client.query<{
      attribution_type: "INTERVENTION" | "HOLDOUT_CONTROL";
      total_records: string;
      conversion_count: string;
      reply_count: string;
      attributed_revenue: string;
    }>(
      "SELECT attribution_type, COUNT(*)::text AS total_records, " +
      "COUNT(*) FILTER (WHERE outcome_status = 'CONVERTED')::text AS conversion_count, " +
      "COUNT(*) FILTER (WHERE reply_observed = TRUE OR outcome_status = 'REPLIED')::text AS reply_count, " +
      "COALESCE(SUM(attributed_revenue), 0)::text AS attributed_revenue " +
      "FROM action_outcomes WHERE tenant_id = $1 " +
      "GROUP BY attribution_type",
      [tenantId]
    );

    const empty: AttributionMetric = {
      total_records: 0,
      conversion_count: 0,
      conversion_rate: 0,
      reply_count: 0,
      reply_rate: 0,
      attributed_revenue: 0
    };
    const summary = {
      INTERVENTION: { ...empty },
      HOLDOUT_CONTROL: { ...empty }
    };
    for (const row of result.rows) {
      const metric = summary[row.attribution_type];
      metric.total_records = Number(row.total_records);
      metric.conversion_count = Number(row.conversion_count);
      metric.reply_count = Number(row.reply_count);
      metric.attributed_revenue = Number(row.attributed_revenue);
      metric.conversion_rate = metric.total_records === 0 ? 0 : metric.conversion_count / metric.total_records;
      metric.reply_rate = metric.total_records === 0 ? 0 : metric.reply_count / metric.total_records;
    }

    return {
      intervention: summary.INTERVENTION,
      holdout_control: summary.HOLDOUT_CONTROL,
      incremental_conversion_lift:
        summary.INTERVENTION.conversion_rate - summary.HOLDOUT_CONTROL.conversion_rate,
      attribution_window_days: 14
    };
  });
}
