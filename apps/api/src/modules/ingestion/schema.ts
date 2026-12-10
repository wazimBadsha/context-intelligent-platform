import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import canonicalEventSchema from "../../../../../contracts/canonical_event.schema.json";

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);

const validateCanonicalEvent = ajv.compile<Record<string, unknown>>(canonicalEventSchema);

export function validateEventContract(event: unknown): string[] {
  if (!validateCanonicalEvent(event)) {
    return (validateCanonicalEvent.errors ?? []).map((error) => {
      const path = error.instancePath || "/";
      return path + " " + error.message;
    });
  }

  const record = event as Record<string, unknown>;
  const payload = record.payload as Record<string, unknown>;
  if (record.event_type === "order_placed") {
    const amount = payload.amount;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) {
      return ["/payload/amount must be a finite non-negative number for order_placed events"];
    }
  }

  return [];
}
