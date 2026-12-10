import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020";
import type { AnySchema } from "ajv";
import addFormats from "ajv-formats";

const schemaPath = resolve(process.cwd(), "contracts/copilot_run.schema.json");
const copilotSchema = JSON.parse(readFileSync(schemaPath, "utf8")) as AnySchema;
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const validate = ajv.compile(copilotSchema);

export type CopilotState =
  | "IDLE"
  | "INVESTIGATING"
  | "CLARIFICATION_REQUIRED"
  | "EVIDENCE_READY"
  | "LOW_CONFIDENCE"
  | "ACTION_PREPARED"
  | "APPROVED"
  | "FAILED";

export interface CopilotRunContract {
  tenant_id: string;
  customer_id: string | null;
  initiated_by: string;
  query_text: string;
  state: CopilotState;
  clarification_prompt: string | null;
  observed_facts: Array<{ event_id: string; fact: string; occurred_at?: string }>;
  inferred_signals: Array<{ hypothesis: string; confidence: number }>;
  unknown_gaps: string[];
  confidence: number | null;
  recommendation_id: string | null;
  error_detail: string | null;
}

export function validateCopilotRun(value: CopilotRunContract): string[] {
  const valid = validate(value);
  if (valid) return [];
  return (validate.errors ?? []).map((error) => {
    const path = error.instancePath || "/";
    return path + " " + (error.message ?? "is invalid");
  });
}
