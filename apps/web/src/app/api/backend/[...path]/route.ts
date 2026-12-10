import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { DEMO_COOKIE_NAME, isDemoModeEnabled } from "../../../../lib/demo-session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type RouteContext = { params: Promise<{ path: string[] }> };

async function proxy(request: Request, context: RouteContext): Promise<Response> {
  if (!isDemoModeEnabled()) return NextResponse.json({ error: "DEMO_MODE_DISABLED" }, { status: 404 });
  const cookieStore = await cookies();
  const token = cookieStore.get(DEMO_COOKIE_NAME)?.value;
  if (!token) return NextResponse.json({ error: "DEMO_SESSION_REQUIRED" }, { status: 401 });

  const { path } = await context.params;
  if (!Array.isArray(path) || path.length === 0 || path.some((part) => !/^[a-zA-Z0-9_-]+$/.test(part))) {
    return NextResponse.json({ error: "INVALID_API_PATH" }, { status: 400 });
  }
  const base = process.env.API_BASE_URL ?? "http://127.0.0.1:3000";
  let url: URL;
  try {
    url = new URL(base);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Unsupported API protocol");
    url.pathname = "/" + path.map(encodeURIComponent).join("/");
    url.search = new URL(request.url).search;
  } catch {
    return NextResponse.json({ error: "API_PROXY_CONFIGURATION_INVALID" }, { status: 500 });
  }

  const method = request.method.toUpperCase();
  const body = method === "GET" || method === "HEAD" ? undefined : await request.arrayBuffer();

  const headers = new Headers();
  headers.set("authorization", "Bearer " + token);
  // Do not forward a JSON content type for body-less POSTs (e.g. the
  // idempotent Action Gateway execute endpoint). Fastify rejects an empty
  // JSON body; multipart and JSON payloads keep their original content type.
  const contentType = request.headers.get("content-type");
  if (contentType && body && body.byteLength > 0) headers.set("content-type", contentType);
  const idempotencyKey = request.headers.get("idempotency-key");
  if (idempotencyKey) headers.set("idempotency-key", idempotencyKey);

  try {
    const upstream = await fetch(url, { method, headers, body, cache: "no-store" });
    const responseHeaders = new Headers();
    const upstreamType = upstream.headers.get("content-type");
    if (upstreamType) responseHeaders.set("content-type", upstreamType);
    responseHeaders.set("cache-control", "no-store");
    return new Response(await upstream.arrayBuffer(), {
      status: upstream.status,
      headers: responseHeaders
    });
  } catch {
    return NextResponse.json({ error: "API_UNAVAILABLE" }, { status: 502 });
  }
}

export async function GET(request: Request, context: RouteContext) { return proxy(request, context); }
export async function POST(request: Request, context: RouteContext) { return proxy(request, context); }
