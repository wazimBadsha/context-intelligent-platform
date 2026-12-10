export interface ApiList<T> { items: T[]; count: number; }

export interface Recommendation {
  id: string;
  customer_id: string | null;
  action_type: string;
  priority_score: number | string;
  confidence: number | string;
  title: string;
  explanation: string;
  observed_facts: Array<{ event_id: string; fact: string; occurred_at?: string }>;
  inferred_signals: Array<{ hypothesis: string; confidence: number; metric_name?: string; metric_value?: number }>;
  unknown_gaps: string[];
  suggested_action: { channel?: string; recipient?: string; subject?: string; draft_message?: string; [key: string]: unknown };
  status: string;
  is_holdout: boolean;
  expires_at?: string | null;
  created_at: string;
}
export interface Customer {
  id: string;
  display_name: string | null;
  primary_email: string | null;
  primary_phone_e164: string | null;
  lifecycle_stage: string;
  consent_status: "GRANTED" | "REVOKED" | "ERASURE_REQUESTED" | "ERASED";
  channel_count: number;
  last_activity_at: string | null;
}
export interface WorkspaceEvent {
  id: string;
  customer_id: string | null;
  source_system: string;
  source_event_id: string;
  event_type: string;
  occurred_at: string;
  payload: Record<string, unknown>;
  summary_text: string | null;
}
export interface CopilotRun {
  id: string;
  customer_id: string | null;
  initiated_by: string;
  query_text: string;
  state: "IDLE" | "INVESTIGATING" | "CLARIFICATION_REQUIRED" | "EVIDENCE_READY" | "LOW_CONFIDENCE" | "ACTION_PREPARED" | "APPROVED" | "FAILED";
  clarification_prompt: string | null;
  observed_facts: Array<{ event_id: string; fact: string; occurred_at?: string }>;
  inferred_signals: Array<{ hypothesis: string; confidence: number }>;
  unknown_gaps: string[];
  confidence: number | null;
  recommendation_id: string | null;
  error_detail: string | null;
  created_at: string;
  updated_at: string;
}
export interface OverviewSummary {
  counts: {
    customers: number; events: number; pending_approvals: number;
    retention_risks: number; sla_risks: number; open_complaints: number; quarantined_rows: number;
  };
  operational_shifts: Array<{ key: string; label: string; count: number }>;
  attribution: {
    intervention: AttributionMetric;
    holdout_control: AttributionMetric;
    incremental_conversion_lift: number;
    attribution_window_days: number;
  };
  synthetic_data_disclosure: boolean;
}
export interface AttributionMetric {
  total_records: number;
  measured_records: number;
  pending_records: number;
  conversion_count: number;
  conversion_rate: number;
  reply_count: number;
  reply_rate: number;
  attributed_revenue: number;
}
export interface IdentityLink {
  id: string;
  customer_id: string;
  customer_name: string | null;
  source_system: string;
  source_identifier: string;
  identifier_type: string;
  match_rule: string;
  confidence: number | string;
  status: "PROPOSED" | "CONFIRMED" | "REJECTED";
  created_at: string;
}
export interface MemoryItem {
  id: string;
  customer_id: string;
  customer_name: string | null;
  memory_tier: "session" | "recent" | "long_term";
  memory_key: string;
  memory_value: unknown;
  source_event_ids: string[];
  base_weight: number | string;
  decay_half_life_days: number | string;
  observed_at: string;
  current_weight: number | string;
}
export interface QuarantineRow {
  id: string;
  batch_id: string;
  source_system: string;
  row_number: number | null;
  raw_payload: Record<string, unknown>;
  error_reasons: Array<{ message?: string }> | unknown;
  created_at: string;
}
