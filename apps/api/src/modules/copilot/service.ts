import type { Pool, PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { withTenantTransaction } from "../../middleware/tenantContext";
import {
  validateCopilotRun,
  type CopilotRunContract,
  type CopilotState
} from "./contract";

const ALLOWED_TRANSITIONS: Record<CopilotState, readonly CopilotState[]> = {
  IDLE: ["INVESTIGATING"],
  INVESTIGATING: ["CLARIFICATION_REQUIRED", "EVIDENCE_READY", "LOW_CONFIDENCE", "FAILED"],
  CLARIFICATION_REQUIRED: ["INVESTIGATING", "FAILED"],
  EVIDENCE_READY: ["ACTION_PREPARED", "LOW_CONFIDENCE", "FAILED"],
  LOW_CONFIDENCE: ["INVESTIGATING", "FAILED"],
  ACTION_PREPARED: ["APPROVED", "FAILED"],
  APPROVED: [],
  FAILED: []
};

export class CopilotRunNotFoundError extends Error {}
export class InvalidCopilotTransitionError extends Error {}
export class InvalidCopilotContractError extends Error {
  constructor(public readonly errors: string[]) {
    super(errors.join("; "));
  }
}
export class CopilotOwnershipError extends Error {}

interface CopilotRow extends CopilotRunContract {
  id: string;
}

function contractFromRow(row: Record<string, unknown>): CopilotRunContract {
  return {
    tenant_id: String(row.tenant_id),
    customer_id: row.customer_id ? String(row.customer_id) : null,
    initiated_by: String(row.initiated_by),
    query_text: String(row.query_text),
    state: row.state as CopilotState,
    clarification_prompt: row.clarification_prompt ? String(row.clarification_prompt) : null,
    observed_facts: (row.observed_facts ?? []) as CopilotRunContract["observed_facts"],
    inferred_signals: (row.inferred_signals ?? []) as CopilotRunContract["inferred_signals"],
    unknown_gaps: (row.unknown_gaps ?? []) as string[],
    confidence: row.confidence === null || row.confidence === undefined ? null : Number(row.confidence),
    recommendation_id: row.recommendation_id ? String(row.recommendation_id) : null,
    error_detail: row.error_detail ? String(row.error_detail) : null
  };
}

function assertContract(value: CopilotRunContract): void {
  const errors = validateCopilotRun(value);
  if (errors.length) throw new InvalidCopilotContractError(errors);
}


async function assertTenantEvidence(
  client: PoolClient,
  tenantId: string,
  facts: CopilotRunContract["observed_facts"]
): Promise<void> {
  if (facts.length === 0) return;
  const ids = [...new Set(facts.map((fact) => fact.event_id))];
  const result = await client.query<{ id: string; occurred_at: Date }>(
    "SELECT id, occurred_at FROM events WHERE tenant_id = $1 AND id = ANY($2::uuid[])",
    [tenantId, ids]
  );
  if (result.rows.length !== ids.length) {
    throw new CopilotOwnershipError("One or more evidence events do not belong to this tenant.");
  }
  const timestamps = new Map(result.rows.map((row) => [row.id, new Date(row.occurred_at).toISOString()]));
  for (const fact of facts) {
    const actual = timestamps.get(fact.event_id);
    if (!actual) throw new CopilotOwnershipError("Evidence event tenant ownership could not be verified.");
    if (fact.occurred_at && new Date(fact.occurred_at).toISOString() !== actual) {
      throw new InvalidCopilotContractError([
        "/observed_facts/occurred_at must match the persisted event timestamp"
      ]);
    }
    fact.occurred_at = actual;
  }
}

async function fetchRun(client: PoolClient, tenantId: string, runId: string): Promise<CopilotRow> {
  const result = await client.query(
    "SELECT id, tenant_id, customer_id, initiated_by, query_text, state, clarification_prompt, " +
    "observed_facts, inferred_signals, unknown_gaps, confidence, recommendation_id, error_detail " +
    "FROM copilot_runs WHERE tenant_id = $1 AND id = $2",
    [tenantId, runId]
  );
  const row = result.rows[0];
  if (!row) throw new CopilotRunNotFoundError("Copilot run was not found in this tenant.");
  if (String(row.tenant_id) !== tenantId) throw new CopilotOwnershipError("Copilot run tenant ownership mismatch.");
  return { ...contractFromRow(row), id: String(row.id) };
}

export async function createCopilotRun(
  pool: Pool,
  tenantId: string,
  actorId: string,
  input: { query_text: string; customer_id?: string | null }
): Promise<CopilotRow> {
  const runId = randomUUID();
  return withTenantTransaction(pool, tenantId, async (client) => {
    if (input.customer_id) {
      const customer = await client.query(
        "SELECT id FROM customers WHERE tenant_id = $1 AND id = $2",
        [tenantId, input.customer_id]
      );
      if (customer.rowCount !== 1) throw new CopilotOwnershipError("Customer does not belong to this tenant.");
    }
    const value: CopilotRunContract = {
      tenant_id: tenantId,
      customer_id: input.customer_id ?? null,
      initiated_by: actorId,
      query_text: input.query_text,
      state: "IDLE",
      clarification_prompt: null,
      observed_facts: [],
      inferred_signals: [],
      unknown_gaps: [],
      confidence: null,
      recommendation_id: null,
      error_detail: null
    };
    assertContract(value);
    await client.query(
      "INSERT INTO copilot_runs (id, tenant_id, customer_id, initiated_by, query_text, state, " +
      "clarification_prompt, observed_facts, inferred_signals, unknown_gaps, confidence, recommendation_id, error_detail) " +
      "VALUES ($1, $2, $3, $4, $5, 'IDLE', NULL, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, NULL, NULL, NULL)",
      [runId, tenantId, value.customer_id, actorId, value.query_text]
    );
    await client.query(
      "INSERT INTO audit_logs (tenant_id, actor_id, action, target_type, target_id, metadata) " +
      "VALUES ($1, $2, 'COPILOT_RUN_CREATED', 'copilot_run', $3, $4::jsonb)",
      [tenantId, actorId, runId, JSON.stringify({ state: "IDLE" })]
    );
    return { ...value, id: runId };
  });
}

export async function inspectCopilotRun(pool: Pool, tenantId: string, runId: string): Promise<CopilotRow> {
  return withTenantTransaction(pool, tenantId, async (client) => fetchRun(client, tenantId, runId));
}

export interface CopilotAdvanceInput {
  state: CopilotState;
  clarification_prompt?: string | null;
  observed_facts?: CopilotRunContract["observed_facts"];
  inferred_signals?: CopilotRunContract["inferred_signals"];
  unknown_gaps?: string[];
  confidence?: number | null;
  recommendation_id?: string | null;
  error_detail?: string | null;
}

export async function advanceCopilotRun(
  pool: Pool,
  tenantId: string,
  actorId: string,
  runId: string,
  input: CopilotAdvanceInput
): Promise<CopilotRow> {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const current = await fetchRun(client, tenantId, runId);
    if (!ALLOWED_TRANSITIONS[current.state].includes(input.state)) {
      throw new InvalidCopilotTransitionError("Transition " + current.state + " -> " + input.state + " is not allowed.");
    }
    const next: CopilotRunContract = {
      tenant_id: current.tenant_id,
      customer_id: current.customer_id,
      initiated_by: current.initiated_by,
      query_text: current.query_text,
      state: input.state,
      clarification_prompt: input.clarification_prompt === undefined ? current.clarification_prompt : input.clarification_prompt,
      observed_facts: input.observed_facts ?? current.observed_facts,
      inferred_signals: input.inferred_signals ?? current.inferred_signals,
      unknown_gaps: input.unknown_gaps ?? current.unknown_gaps,
      confidence: input.confidence === undefined ? current.confidence : input.confidence,
      recommendation_id: input.recommendation_id === undefined ? current.recommendation_id : input.recommendation_id,
      error_detail: input.error_detail === undefined ? current.error_detail : input.error_detail
    };
    assertContract(next);
    await assertTenantEvidence(client, tenantId, next.observed_facts);
    if (input.state === "ACTION_PREPARED" || input.state === "APPROVED") {
      if (!next.recommendation_id) throw new InvalidCopilotContractError(["/recommendation_id is required for this state"]);
      const recommendation = await client.query(
        "SELECT id FROM recommendations WHERE tenant_id = $1 AND id = $2",
        [tenantId, next.recommendation_id]
      );
      if (recommendation.rowCount !== 1) throw new CopilotOwnershipError("Recommendation does not belong to this tenant.");
    }
    await client.query(
      "UPDATE copilot_runs SET state = $1, clarification_prompt = $2, observed_facts = $3::jsonb, " +
      "inferred_signals = $4::jsonb, unknown_gaps = $5::jsonb, confidence = $6, " +
      "recommendation_id = $7, error_detail = $8, updated_at = NOW() WHERE tenant_id = $9 AND id = $10",
      [
        next.state, next.clarification_prompt, JSON.stringify(next.observed_facts),
        JSON.stringify(next.inferred_signals), JSON.stringify(next.unknown_gaps),
        next.confidence, next.recommendation_id, next.error_detail, tenantId, runId
      ]
    );
    return { ...next, id: runId };
  });
}

export async function investigateCopilotRun(
  pool: Pool,
  tenantId: string,
  actorId: string,
  runId: string
): Promise<CopilotRow> {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const current = await fetchRun(client, tenantId, runId);
    if (!ALLOWED_TRANSITIONS[current.state].includes("EVIDENCE_READY") &&
        !ALLOWED_TRANSITIONS[current.state].includes("LOW_CONFIDENCE")) {
      throw new InvalidCopilotTransitionError("Only an INVESTIGATING run can search for supporting events.");
    }

    const stopWords = new Set([
      "the", "and", "for", "with", "from", "that", "this", "what", "when",
      "where", "which", "who", "why", "how", "about", "look", "into", "review"
    ]);
    const terms = [...new Set(
      current.query_text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []
    )].filter((term) => !stopWords.has(term)).slice(0, 8);

    let facts: CopilotRunContract["observed_facts"] = [];
    let nextState: CopilotState = "LOW_CONFIDENCE";
    let gaps: string[] = [];

    if (terms.length === 0) {
      gaps = ["Add a specific order, delivery, complaint or customer detail so the event search can be narrowed."];
    } else {
      const clauses = terms.map((_, index) =>
        "(event_type ILIKE $" + (index + 3) + " OR COALESCE(summary_text, '') ILIKE $" +
        (index + 3) + " OR payload::text ILIKE $" + (index + 3) + ")"
      );
      const values: Array<string | null> = [tenantId, current.customer_id, ...terms.map((term) => "%" + term + "%")];
      const matched = await client.query<{
        id: string;
        event_type: string;
        occurred_at: Date;
        summary_text: string | null;
      }>(
        "SELECT id, event_type, occurred_at, summary_text FROM events " +
        "WHERE tenant_id = $1 AND ($2::uuid IS NULL OR customer_id = $2) " +
        "AND (" + clauses.join(" OR ") + ") " +
        "ORDER BY occurred_at DESC, id DESC LIMIT 8",
        values
      );
      if (matched.rows.length > 0) {
        facts = matched.rows.map((event) => ({
          event_id: String(event.id),
          fact: event.summary_text || ("A " + event.event_type.replaceAll("_", " ") + " event was recorded."),
          occurred_at: new Date(event.occurred_at).toISOString()
        }));
        nextState = "EVIDENCE_READY";
        gaps = [
          "Text matching only searches connected event descriptions and payloads.",
          "Offline activity and unconnected channels may not be represented."
        ];
      } else {
        gaps = [
          "No connected event matched the specific terms in this question.",
          "Try a customer detail, order reference or another operational phrase."
        ];
      }
    }

    const next: CopilotRunContract = {
      tenant_id: current.tenant_id,
      customer_id: current.customer_id,
      initiated_by: current.initiated_by,
      query_text: current.query_text,
      state: nextState,
      clarification_prompt: null,
      observed_facts: facts,
      inferred_signals: [],
      unknown_gaps: gaps,
      confidence: null,
      recommendation_id: current.recommendation_id,
      error_detail: null
    };
    assertContract(next);
    await assertTenantEvidence(client, tenantId, next.observed_facts);
    await client.query(
      "UPDATE copilot_runs SET state = $1, clarification_prompt = NULL, observed_facts = $2::jsonb, " +
      "inferred_signals = '[]'::jsonb, unknown_gaps = $3::jsonb, confidence = NULL, " +
      "error_detail = NULL, updated_at = NOW() WHERE tenant_id = $4 AND id = $5",
      [next.state, JSON.stringify(next.observed_facts), JSON.stringify(next.unknown_gaps), tenantId, runId]
    );
    await client.query(
      "INSERT INTO audit_logs (tenant_id, actor_id, action, target_type, target_id, metadata) " +
      "VALUES ($1, $2, 'COPILOT_RUN_INVESTIGATED', 'copilot_run', $3, $4::jsonb)",
      [tenantId, actorId, runId, JSON.stringify({ state: next.state, matched_events: facts.length, search_mode: "tenant_scoped_text_match" })]
    );
    return { ...next, id: runId };
  });
}

export async function clarifyCopilotRun(
  pool: Pool,
  tenantId: string,
  actorId: string,
  runId: string,
  queryText: string
): Promise<CopilotRow> {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const current = await fetchRun(client, tenantId, runId);
    if (!ALLOWED_TRANSITIONS[current.state].includes("INVESTIGATING")) {
      throw new InvalidCopilotTransitionError("Only a clarification-required or low-confidence run can resume investigation.");
    }
    if (!queryText.trim()) throw new InvalidCopilotContractError(["query_text must not be empty"]);
    await client.query(
      "UPDATE copilot_runs SET state = 'INVESTIGATING', query_text = $1, clarification_prompt = NULL, " +
      "updated_at = NOW() WHERE tenant_id = $2 AND id = $3",
      [queryText.trim(), tenantId, runId]
    );
    return { ...current, query_text: queryText.trim(), state: "INVESTIGATING", clarification_prompt: null, id: runId };
  });
}
