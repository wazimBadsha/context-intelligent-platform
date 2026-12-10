import type { Pool } from "pg";
import { withTenantTransaction } from "../../middleware/tenantContext";

export type IdentityDecision = "CONFIRMED" | "REJECTED";

export async function getWorkspaceOverview(pool: Pool, tenantId: string) {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const counts = await client.query<{
      customers: string; events: string; pending_approvals: string;
      retention_risks: string; sla_risks: string; open_complaints: string; quarantined_rows: string;
    }>(
      "SELECT " +
      "(SELECT COUNT(*) FROM customers WHERE tenant_id = $1)::text AS customers, " +
      "(SELECT COUNT(*) FROM events WHERE tenant_id = $1)::text AS events, " +
      "(SELECT COUNT(*) FROM recommendations WHERE tenant_id = $1 AND status = 'PENDING_REVIEW' " +
        "AND is_holdout = FALSE AND (expires_at IS NULL OR expires_at > NOW()))::text AS pending_approvals, " +
      "(SELECT COUNT(*) FROM recommendations WHERE tenant_id = $1 AND action_type = 'winback_followup' " +
        "AND status IN ('PENDING_REVIEW', 'APPROVED', 'EDITED_AND_APPROVED') AND is_holdout = FALSE)::text AS retention_risks, " +
      "(SELECT COUNT(*) FROM recommendations WHERE tenant_id = $1 AND action_type = 'resolve_complaint' " +
        "AND status IN ('PENDING_REVIEW', 'APPROVED', 'EDITED_AND_APPROVED') AND is_holdout = FALSE)::text AS sla_risks, " +
      "(SELECT COUNT(*) FROM events WHERE tenant_id = $1 AND event_type = 'complaint_opened' " +
        "AND COALESCE(payload->>'status', 'open') = 'open')::text AS open_complaints, " +
      "(SELECT COUNT(*) FROM ingestion_quarantine WHERE tenant_id = $1)::text AS quarantined_rows",
      [tenantId]
    );

    const attribution = await client.query<{
      attribution_type: "INTERVENTION" | "HOLDOUT_CONTROL";
      total_records: string; measured_records: string; pending_records: string;
      conversion_count: string; reply_count: string; attributed_revenue: string;
    }>(
      "SELECT attribution_type, COUNT(*)::text AS total_records, " +
      "COUNT(*) FILTER (WHERE outcome_status <> 'PENDING')::text AS measured_records, " +
      "COUNT(*) FILTER (WHERE outcome_status = 'PENDING')::text AS pending_records, " +
      "COUNT(*) FILTER (WHERE outcome_status = 'CONVERTED')::text AS conversion_count, " +
      "COUNT(*) FILTER (WHERE reply_observed = TRUE OR outcome_status = 'REPLIED')::text AS reply_count, " +
      "COALESCE(SUM(attributed_revenue) FILTER (WHERE outcome_status <> 'PENDING'), 0)::text AS attributed_revenue " +
      "FROM action_outcomes WHERE tenant_id = $1 GROUP BY attribution_type",
      [tenantId]
    );

    const blank = () => ({
      total_records: 0, measured_records: 0, pending_records: 0,
      conversion_count: 0, conversion_rate: 0,
      reply_count: 0, reply_rate: 0, attributed_revenue: 0
    });
    const metrics = { INTERVENTION: blank(), HOLDOUT_CONTROL: blank() };
    for (const row of attribution.rows) {
      const metric = metrics[row.attribution_type];
      metric.total_records = Number(row.total_records);
      metric.measured_records = Number(row.measured_records);
      metric.pending_records = Number(row.pending_records);
      metric.conversion_count = Number(row.conversion_count);
      metric.reply_count = Number(row.reply_count);
      metric.attributed_revenue = Number(row.attributed_revenue);
      metric.conversion_rate = metric.measured_records ? metric.conversion_count / metric.measured_records : 0;
      metric.reply_rate = metric.measured_records ? metric.reply_count / metric.measured_records : 0;
    }

    const values = counts.rows[0];
    const parsedCounts = {
      customers: Number(values?.customers ?? 0),
      events: Number(values?.events ?? 0),
      pending_approvals: Number(values?.pending_approvals ?? 0),
      retention_risks: Number(values?.retention_risks ?? 0),
      sla_risks: Number(values?.sla_risks ?? 0),
      open_complaints: Number(values?.open_complaints ?? 0),
      quarantined_rows: Number(values?.quarantined_rows ?? 0)
    };
    return {
      counts: parsedCounts,
      operational_shifts: [
        { key: "retention", label: "Customers outside their usual return window", count: parsedCounts.retention_risks },
        { key: "service", label: "Service follow-ups needing attention", count: parsedCounts.sla_risks },
        { key: "complaints", label: "Open customer complaints", count: parsedCounts.open_complaints },
        { key: "data_quality", label: "Rows needing data review", count: parsedCounts.quarantined_rows }
      ],
      attribution: {
        intervention: metrics.INTERVENTION,
        holdout_control: metrics.HOLDOUT_CONTROL,
        incremental_conversion_lift: metrics.INTERVENTION.conversion_rate - metrics.HOLDOUT_CONTROL.conversion_rate,
        attribution_window_days: 14
      },
      synthetic_data_disclosure: true
    };
  });
}

export async function listWorkspaceCustomers(
  pool: Pool, tenantId: string, options: { search?: string; limit?: number }
) {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const search = options.search?.trim() ?? "";
    const limit = Math.max(1, Math.min(options.limit ?? 100, 200));
    const result = await client.query(
      "SELECT c.id, c.display_name, c.primary_email, c.primary_phone_e164, " +
      "c.lifecycle_stage, c.consent_status, c.created_at, c.updated_at, " +
      "COUNT(DISTINCT e.source_system)::integer AS channel_count, MAX(e.occurred_at) AS last_activity_at " +
      "FROM customers c LEFT JOIN events e ON e.tenant_id = c.tenant_id AND e.customer_id = c.id " +
      "WHERE c.tenant_id = $1 AND ($2 = '' OR c.display_name ILIKE '%' || $2 || '%' " +
      "OR c.primary_email ILIKE '%' || $2 || '%' OR c.primary_phone_e164 ILIKE '%' || $2 || '%') " +
      "GROUP BY c.id ORDER BY MAX(e.occurred_at) DESC NULLS LAST, c.created_at DESC LIMIT $3",
      [tenantId, search, limit]
    );
    return { items: result.rows, count: result.rowCount ?? result.rows.length };
  });
}

export async function getCustomerTimeline(pool: Pool, tenantId: string, customerId: string, limit = 150) {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const customer = await client.query(
      "SELECT id, display_name, primary_email, primary_phone_e164, lifecycle_stage, consent_status, created_at " +
      "FROM customers WHERE tenant_id = $1 AND id = $2",
      [tenantId, customerId]
    );
    if (!customer.rows[0]) return null;
    const events = await client.query(
      "SELECT id, source_system, source_event_id, event_type, occurred_at, payload, summary_text, ingested_at " +
      "FROM events WHERE tenant_id = $1 AND customer_id = $2 ORDER BY occurred_at DESC, id DESC LIMIT $3",
      [tenantId, customerId, Math.max(1, Math.min(limit, 300))]
    );
    const links = await client.query(
      "SELECT id, source_system, source_identifier, identifier_type, match_rule, confidence, status, created_at " +
      "FROM identity_links WHERE tenant_id = $1 AND customer_id = $2 ORDER BY created_at DESC",
      [tenantId, customerId]
    );
    return { customer: customer.rows[0], events: events.rows, identity_links: links.rows };
  });
}

export async function listWorkspaceEvents(
  pool: Pool, tenantId: string, options: { customerId?: string; sourceSystem?: string; limit?: number }
) {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const result = await client.query(
      "SELECT id, customer_id, source_system, source_event_id, event_type, occurred_at, payload, summary_text, ingested_at " +
      "FROM events WHERE tenant_id = $1 AND ($2::uuid IS NULL OR customer_id = $2) " +
      "AND ($3 = '' OR source_system = $3) ORDER BY occurred_at DESC, id DESC LIMIT $4",
      [tenantId, options.customerId ?? null, options.sourceSystem ?? "", Math.max(1, Math.min(options.limit ?? 100, 300))]
    );
    return { items: result.rows, count: result.rowCount ?? result.rows.length };
  });
}

export async function listIdentityLinks(
  pool: Pool, tenantId: string, status: "PROPOSED" | "CONFIRMED" | "REJECTED" | "ALL" = "PROPOSED"
) {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const result = await client.query(
      "SELECT link.id, link.customer_id, customer.display_name AS customer_name, " +
      "link.source_system, link.source_identifier, link.identifier_type, link.match_rule, " +
      "link.confidence, link.status, link.created_at FROM identity_links link " +
      "JOIN customers customer ON customer.tenant_id = link.tenant_id AND customer.id = link.customer_id " +
      "WHERE link.tenant_id = $1 AND ($2 = 'ALL' OR link.status = $2) " +
      "ORDER BY CASE link.status WHEN 'PROPOSED' THEN 0 ELSE 1 END, link.confidence ASC, link.created_at DESC LIMIT 200",
      [tenantId, status]
    );
    return { items: result.rows, count: result.rowCount ?? result.rows.length };
  });
}

export async function decideIdentityLink(
  pool: Pool, tenantId: string, actorId: string, identityLinkId: string, decision: IdentityDecision
) {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const selected = await client.query<{ id: string; status: string; customer_id: string }>(
      "SELECT id, status, customer_id FROM identity_links WHERE tenant_id = $1 AND id = $2 FOR UPDATE",
      [tenantId, identityLinkId]
    );
    const link = selected.rows[0];
    if (!link) return null;
    if (link.status !== "PROPOSED") return { conflict: true as const, current_status: link.status };
    const updated = await client.query(
      "UPDATE identity_links SET status = $1 WHERE tenant_id = $2 AND id = $3 AND status = 'PROPOSED' " +
      "RETURNING id, customer_id, status",
      [decision, tenantId, identityLinkId]
    );
    await client.query(
      "INSERT INTO audit_logs (tenant_id, actor_id, action, target_type, target_id, metadata) " +
      "VALUES ($1, $2, 'IDENTITY_LINK_REVIEWED', 'identity_link', $3, $4::jsonb)",
      [tenantId, actorId, identityLinkId, JSON.stringify({ decision, customer_id: link.customer_id, merge_performed: false })]
    );
    return updated.rows[0] ?? null;
  });
}

export async function listTemporalMemory(pool: Pool, tenantId: string, customerId?: string) {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const result = await client.query(
      "SELECT memory.id, memory.customer_id, customer.display_name AS customer_name, " +
      "memory.memory_tier, memory.memory_key, memory.memory_value, memory.source_event_ids, " +
      "memory.base_weight, memory.decay_half_life_days, memory.observed_at, memory.expires_at, " +
      "ROUND((memory.base_weight::double precision * POWER(0.5::double precision, " +
      "GREATEST(EXTRACT(EPOCH FROM (NOW() - memory.observed_at)) / 86400.0, 0) / " +
      "memory.decay_half_life_days::double precision))::numeric, 4) AS current_weight " +
      "FROM customer_memory_items memory JOIN customers customer " +
      "ON customer.tenant_id = memory.tenant_id AND customer.id = memory.customer_id " +
      "WHERE memory.tenant_id = $1 AND ($2::uuid IS NULL OR memory.customer_id = $2) " +
      "AND (memory.expires_at IS NULL OR memory.expires_at > NOW()) " +
      "ORDER BY memory.customer_id, CASE memory.memory_tier WHEN 'session' THEN 0 WHEN 'recent' THEN 1 ELSE 2 END, " +
      "memory.observed_at DESC LIMIT 500",
      [tenantId, customerId ?? null]
    );
    return { items: result.rows, count: result.rowCount ?? result.rows.length };
  });
}

export async function listIngestionQuarantine(pool: Pool, tenantId: string, limit = 100) {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const result = await client.query(
      "SELECT id, batch_id, source_system, row_number, raw_payload, error_reasons, created_at " +
      "FROM ingestion_quarantine WHERE tenant_id = $1 ORDER BY created_at DESC, row_number ASC LIMIT $2",
      [tenantId, Math.max(1, Math.min(limit, 200))]
    );
    return { items: result.rows, count: result.rowCount ?? result.rows.length };
  });
}

export async function listWorkspaceCopilotRuns(pool: Pool, tenantId: string, limit = 50) {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const result = await client.query(
      "SELECT id, customer_id, initiated_by, query_text, state, clarification_prompt, observed_facts, " +
      "inferred_signals, unknown_gaps, confidence, recommendation_id, error_detail, created_at, updated_at " +
      "FROM copilot_runs WHERE tenant_id = $1 ORDER BY updated_at DESC, created_at DESC LIMIT $2",
      [tenantId, Math.max(1, Math.min(limit, 100))]
    );
    return { items: result.rows, count: result.rowCount ?? result.rows.length };
  });
}
