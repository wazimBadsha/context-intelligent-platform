import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { normalizeEmail, normalizeName, normalizePhoneE164 } from "./normalization";

export interface IdentityIdentifiers {
  email?: string | null;
  phone?: string | null;
  external_customer_id?: string | null;
  display_name?: string | null;
}

export interface IdentityResolution {
  customerId: string;
  confidence: number;
  status: "CONFIRMED" | "PROPOSED";
  matchRule: string;
}

interface IdentityKey {
  identifierType: "email" | "phone_e164" | "external_id";
  sourceIdentifier: string;
  matchRule: "exact_email" | "exact_phone" | "exact_external_id";
}

async function createCustomer(
  client: PoolClient,
  tenantId: string,
  identifiers: IdentityIdentifiers,
  normalizedEmail: string | null,
  normalizedPhone: string | null
): Promise<string> {
  const result = await client.query<{ id: string }>(
    "INSERT INTO customers (tenant_id, display_name, primary_email, primary_phone_e164) " +
    "VALUES ($1, $2, $3, $4) RETURNING id",
    [
      tenantId,
      typeof identifiers.display_name === "string" && identifiers.display_name.trim()
        ? identifiers.display_name.trim()
        : null,
      normalizedEmail,
      normalizedPhone
    ]
  );
  return result.rows[0].id;
}

async function insertIdentityLink(
  client: PoolClient,
  tenantId: string,
  customerId: string,
  sourceSystem: string,
  identifierType: string,
  sourceIdentifier: string,
  matchRule: string,
  confidence: number,
  status: "CONFIRMED" | "PROPOSED"
): Promise<void> {
  await client.query(
    "INSERT INTO identity_links " +
    "(tenant_id, customer_id, source_system, source_identifier, identifier_type, match_rule, confidence, status) " +
    "VALUES ($1, $2, $3, $4, $5, $6, $7, $8) " +
    "ON CONFLICT (tenant_id, source_system, identifier_type, source_identifier) DO NOTHING",
    [tenantId, customerId, sourceSystem, sourceIdentifier, identifierType, matchRule, confidence, status]
  );
}

/**
 * Exact normalized identifiers may auto-link. A name-only or conflicting record
 * creates a distinct customer and a PROPOSED provenance link; it never merges.
 */
export async function resolveCustomerIdentity(
  client: PoolClient,
  tenantId: string,
  sourceSystem: string,
  identifiers: IdentityIdentifiers
): Promise<IdentityResolution> {
  const normalizedEmail = normalizeEmail(identifiers.email);
  const normalizedPhone = normalizePhoneE164(identifiers.phone);
  const externalCustomerId = typeof identifiers.external_customer_id === "string"
    ? identifiers.external_customer_id.trim()
    : "";

  const keys: IdentityKey[] = [];
  if (normalizedEmail) keys.push({
    identifierType: "email", sourceIdentifier: normalizedEmail, matchRule: "exact_email"
  });
  if (normalizedPhone) keys.push({
    identifierType: "phone_e164", sourceIdentifier: normalizedPhone, matchRule: "exact_phone"
  });
  if (externalCustomerId) keys.push({
    identifierType: "external_id", sourceIdentifier: externalCustomerId, matchRule: "exact_external_id"
  });

  const matchedCustomerIds = new Set<string>();
  for (const key of keys) {
    const match = await client.query<{ customer_id: string }>(
      "SELECT customer_id FROM identity_links " +
      "WHERE tenant_id = $1 AND identifier_type = $2 AND source_identifier = $3 " +
      "AND status = 'CONFIRMED' AND ($2 <> 'external_id' OR source_system = $4)",
      [tenantId, key.identifierType, key.sourceIdentifier, sourceSystem]
    );
    for (const row of match.rows) matchedCustomerIds.add(row.customer_id);
  }

  if (matchedCustomerIds.size === 1) {
    const customerId = Array.from(matchedCustomerIds)[0];
    for (const key of keys) {
      await insertIdentityLink(
        client, tenantId, customerId, sourceSystem,
        key.identifierType, key.sourceIdentifier, key.matchRule, 1.0, "CONFIRMED"
      );
    }
    return {
      customerId,
      confidence: 1.0,
      status: "CONFIRMED",
      matchRule: keys[0]?.matchRule ?? "exact_identifier"
    };
  }

  if (matchedCustomerIds.size === 0 && keys.length > 0) {
    const customerId = await createCustomer(
      client, tenantId, identifiers, normalizedEmail, normalizedPhone
    );
    for (const key of keys) {
      await insertIdentityLink(
        client, tenantId, customerId, sourceSystem,
        key.identifierType, key.sourceIdentifier, key.matchRule, 1.0, "CONFIRMED"
      );
    }
    return {
      customerId,
      confidence: 1.0,
      status: "CONFIRMED",
      matchRule: keys[0].matchRule
    };
  }

  const normalizedName = normalizeName(identifiers.display_name);
  const customerId = await createCustomer(
    client, tenantId, identifiers, normalizedEmail, normalizedPhone
  );

  if (matchedCustomerIds.size > 1) {
    for (const key of keys) {
      await insertIdentityLink(
        client, tenantId, customerId, sourceSystem,
        key.identifierType, key.sourceIdentifier, "conflicting_identifiers", 0.5, "PROPOSED"
      );
    }
  }
  if (normalizedName) {
    await insertIdentityLink(
      client, tenantId, customerId, sourceSystem,
      "name", normalizedName, "fuzzy_proposed", 0.5, "PROPOSED"
    );
  } else if (matchedCustomerIds.size > 1) {
    await insertIdentityLink(
      client, tenantId, customerId, sourceSystem,
      "identity_conflict", "conflict-" + randomUUID(), "conflicting_identifiers", 0.5, "PROPOSED"
    );
  }

  return {
    customerId,
    confidence: 0.5,
    status: "PROPOSED",
    matchRule: matchedCustomerIds.size > 1 ? "conflicting_identifiers" : "name_only"
  };
}
