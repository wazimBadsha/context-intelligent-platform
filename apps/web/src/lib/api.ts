export class ApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly code?: string) {
    super(message);
    this.name = "ApiError";
  }
}

export async function apiFetch<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const response = await fetch("/api/backend" + path, {
    ...options,
    cache: "no-store",
    headers: {
      ...(options.headers ?? {}),
      ...(options.body instanceof FormData ? {} : { "content-type": "application/json" })
    }
  });
  const raw = await response.text();
  let payload: unknown = null;
  if (raw) {
    try { payload = JSON.parse(raw) as unknown; }
    catch { payload = { message: raw }; }
  }
  if (!response.ok) {
    const record = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const message = typeof record.message === "string"
      ? record.message
      : typeof record.error === "string"
        ? record.error
        : "The request could not be completed.";
    throw new ApiError(message, response.status, typeof record.error === "string" ? record.error : undefined);
  }
  return payload as T;
}

export function jsonBody(value: unknown): string {
  return JSON.stringify(value);
}
