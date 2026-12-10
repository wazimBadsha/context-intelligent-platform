import { parsePhoneNumberFromString } from "libphonenumber-js";

export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) return null;
  return normalized;
}

export function normalizePhoneE164(value: unknown, defaultCountry = "IN"): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = parsePhoneNumberFromString(value.trim(), defaultCountry as "IN");
    return parsed && parsed.isValid() ? parsed.number : null;
  } catch {
    return null;
  }
}

export function normalizeName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  return normalized || null;
}
