import { NextResponse } from "next/server";
import {
  createDemoSessionJwt, DEMO_COOKIE_NAME, getDemoActorId, isDemoModeEnabled, resolveDemoTenant
} from "../../../../lib/demo-session";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  if (!isDemoModeEnabled()) {
    return NextResponse.json({ error: "DEMO_MODE_DISABLED" }, { status: 404 });
  }
  try {
    const body = await request.json() as { tenant?: unknown };
    const tenant = resolveDemoTenant(body.tenant);
    const actorId = getDemoActorId();
    const token = createDemoSessionJwt(tenant.id);
    const response = NextResponse.json({ tenant: tenant.key, label: tenant.label, actorId });
    response.cookies.set(DEMO_COOKIE_NAME, token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 3600
    });
    return response;
  } catch (error) {
    return NextResponse.json({
      error: "DEMO_SESSION_FAILED",
      message: error instanceof Error ? error.message : "A demo session could not be created."
    }, { status: 400 });
  }
}

export async function DELETE() {
  const response = NextResponse.json({ cleared: true });
  response.cookies.set(DEMO_COOKIE_NAME, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 0
  });
  return response;
}
