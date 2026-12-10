import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020";
import type { AnySchema } from "ajv";
import addFormats from "ajv-formats";

const schemaPath = resolve(process.cwd(), "contracts/action_approval.schema.json");
const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as AnySchema;
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const validate = ajv.compile(schema);

export type ApprovalDecision = "APPROVED" | "EDITED_AND_APPROVED" | "REJECTED";

export interface EditedAction {
  channel: "whatsapp" | "email" | "internal_task";
  recipient?: string;
  subject?: string | null;
  draft_message?: string;
}

export interface ActionApprovalPayload {
  recommendation_id: string;
  reviewer_id: string;
  decision: ApprovalDecision;
  edited_action?: EditedAction | null;
  rejection_reason?: string | null;
}

export function validateActionApproval(value: unknown): string[] {
  if (validate(value)) return [];
  return (validate.errors ?? []).map((error) =>
    (error.instancePath || "/") + " " + (error.message ?? "is invalid")
  );
}
