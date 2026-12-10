import { expect, test } from "@playwright/test";

test.describe.configure({ mode: "serial" });

test("CSV ingestion, quarantine, approval, mocked dispatch and tenant isolation", async ({ page }) => {
  await page.goto("/connections");
  await expect(page.getByText("Synthetic Demo Data")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Bring your existing data together." })).toBeVisible();

  const eventId = "phase4-e2e-" + Date.now();
  const csv = [
    "event_id,event_type,occurred_at,email,phone,customer_name,amount",
    eventId + ",order_placed,2026-12-10T10:00:00Z,phase4-upload@example.invalid,+919876543210,Phase Four Upload,199.50",
    "phase4-invalid-" + Date.now() + ",not_a_supported_event,not-a-date,,,,"
  ].join("\n");
  await page.locator('input[type="file"]').setInputFiles({
    name: "phase4-e2e.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(csv, "utf8")
  });
  const eventIdMapping = page.getByLabel("Event ID");
  await expect(eventIdMapping).toBeVisible({ timeout: 30_000 });
  await eventIdMapping.selectOption("event_id");
  await page.getByRole("button", { name: "Upload and validate" }).click();
  await expect(page.getByText(/Upload processed\./)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("Inserted", { exact: true })).toBeVisible();
  await expect(page.getByText("Quarantined", { exact: true })).toBeVisible();

  await page.goto("/intelligence");
  await expect(page.getByRole("heading", { name: "Review the next useful action." })).toBeVisible();
  const demoRecommendation = await page.evaluate(async () => {
    const response = await fetch("/api/backend/recommendations?limit=100");
    if (!response.ok) throw new Error("Recommendation queue returned HTTP " + response.status);
    const result = await response.json() as { items: Array<{ id: string; title: string }> };
    return result.items.find((item) => item.title.startsWith("Phase 4 E2E demo follow-up")) ?? null;
  });
  expect(demoRecommendation).toBeTruthy();
  if (!demoRecommendation) throw new Error("No pending Phase 4 E2E recommendation was returned.");
  const demoRecommendationId = demoRecommendation.id;
  const demoRecommendationCard = page.locator(".list-card").filter({ hasText: demoRecommendation.title });
  const approveButton = demoRecommendationCard.getByRole("button", { name: "Approve", exact: true });
  await expect(approveButton).toBeVisible({ timeout: 30_000 });
  await approveButton.click();
  await expect(page.getByText("Approval recorded. You can now run the mocked action.")).toBeVisible();

  const dispatchResponsePromise = page.waitForResponse((response) =>
    response.url().includes("/api/backend/recommendations/" + demoRecommendationId + "/execute")
  );
  const dispatchButton = demoRecommendationCard.getByRole("button", { name: "Dispatch (Mocked Gateway)" });
  await expect(dispatchButton).toBeVisible();
  await dispatchButton.click();
  const dispatchResponse = await dispatchResponsePromise;
  const dispatchPayload = await dispatchResponse.json() as {
    delivery_status?: string;
    idempotent_replay?: boolean;
    error?: string;
    message?: string;
    id?: string;
  };
  expect(
    dispatchResponse.ok(),
    "Mocked dispatch failed: HTTP " + dispatchResponse.status() + " " +
    JSON.stringify(dispatchPayload)
  ).toBe(true);
  expect(dispatchPayload.delivery_status).toBe("MOCK_SENT");
  await expect(page.getByRole("status")).toContainText(
    /Mocked action recorded successfully|earlier mocked dispatch was safely reused/
  );

  const replay = await page.evaluate(async (recommendationId) => {
    const key = "phase4-e2e-replay-" + Date.now();
    const execute = async () => {
      const response = await fetch("/api/backend/recommendations/" + recommendationId + "/execute", {
        method: "POST",
        headers: { "idempotency-key": key }
      });
      return {
        status: response.status,
        body: await response.json() as { id?: string; idempotent_replay?: boolean; delivery_status?: string }
      };
    };
    return { first: await execute(), second: await execute() };
  }, demoRecommendationId);
  expect(replay.first.status).toBe(200);
  expect(replay.second.status).toBe(200);
  expect(replay.first.body.idempotent_replay).toBe(true);
  expect(replay.second.body.idempotent_replay).toBe(true);
  expect(replay.first.body.id).toBe(replay.second.body.id);

  const measure = await page.evaluate(async () => {
    const response = await fetch("/api/backend/actions/outcomes/measure", { method: "POST" });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  });
  expect(measure.status).toBe(200);

  await page.goto("/overview");
  await expect(page.getByRole("heading", { name: "A clear view of what needs attention." })).toBeVisible();
  await expect(page.getByText(/awaiting the full 14-day window/).first()).toBeVisible();
  const tenantAIds = await page.evaluate(async () => {
    const response = await fetch("/api/backend/customers?limit=5");
    if (!response.ok) throw new Error("Tenant A customer request failed.");
    const payload = await response.json() as { items: Array<{ id: string }> };
    return payload.items.map((item) => item.id);
  });
  expect(tenantAIds.length).toBeGreaterThan(0);

  await page.getByLabel("Switch synthetic tenant").selectOption("B");
  await expect(page.getByText("Synthetic Store B")).toBeVisible();
  const tenantBIds = await page.evaluate(async () => {
    const response = await fetch("/api/backend/customers?limit=5");
    if (!response.ok) throw new Error("Tenant B customer request failed.");
    const payload = await response.json() as { items: Array<{ id: string }> };
    return payload.items.map((item) => item.id);
  });
  expect(tenantBIds.length).toBeGreaterThan(0);
  expect(tenantBIds.some((id) => tenantAIds.includes(id))).toBe(false);

  const crossTenantProbe = await page.evaluate(async (customerId) => {
    const response = await fetch("/api/backend/customers/" + customerId + "/timeline");
    return response.status;
  }, tenantAIds[0]);
  expect(crossTenantProbe).toBe(404);

  await page.goto("/customers");
  await expect(page.getByRole("heading", { name: "One customer view across channels." })).toBeVisible();
  await expect(page.getByText("Customer directory")).toBeVisible();

  await page.goto("/context-explorer");
  await expect(page.getByRole("heading", { name: "Explore the context behind each decision." })).toBeVisible();
  await expect(page.getByText("Identity review queue")).toBeVisible();
  await page.getByRole("button", { name: "Confirm identifier" }).first().click();
  await expect(page.getByText(/No customer merge was performed/)).toBeVisible();
  await page.getByRole("button", { name: "Reject", exact: true }).first().click();
  await expect(page.getByText("The proposed identifier was rejected.")).toBeVisible();

  const workspaceEndpoints = await page.evaluate(async () => {
    const paths = [
      "/overview/summary",
      "/customers?limit=5",
      "/context/events?limit=5",
      "/context/identity-links?status=PROPOSED",
      "/context/memory",
      "/ingestion/quarantine?limit=5",
      "/copilot/runs?limit=5",
      "/recommendations?limit=5",
      "/attribution/summary"
    ];
    const responses = await Promise.all(paths.map(async (path) => {
      const response = await fetch("/api/backend" + path);
      return { path, status: response.status };
    }));
    return responses;
  });
  expect(workspaceEndpoints.every((item) => item.status === 200)).toBe(true);

  await page.goto("/copilot");
  await expect(page.getByRole("heading", { name: "Work through a question with evidence." })).toBeVisible();
  const tenantBComplaintEvents = await page.evaluate(async () => {
    const response = await fetch("/api/backend/context/events?limit=300");
    if (!response.ok) throw new Error("Tenant B event query returned HTTP " + response.status);
    const payload = await response.json() as {
      items: Array<{ id: string; event_type: string; summary_text: string | null }>;
    };
    return payload.items
      .filter((event) => event.event_type === "complaint_opened" ||
        (event.summary_text ?? "").toLowerCase().includes("complaint"))
      .map((event) => ({ id: event.id, event_type: event.event_type, summary_text: event.summary_text }));
  });
  expect(tenantBComplaintEvents.length, "Tenant B should have synthetic complaint evidence.").toBeGreaterThan(0);

  const investigationQuestion = "complaint";
  await page.getByPlaceholder("For example: Review recent unresolved delivery issues").fill(investigationQuestion);
  await page.getByRole("button", { name: "Create investigation" }).click();
  await expect(page.getByRole("heading", { name: investigationQuestion })).toBeVisible();
  await page.getByRole("button", { name: "Begin investigation" }).click();
  const investigationResponsePromise = page.waitForResponse((response) =>
    response.url().includes("/api/backend/copilot/runs/") && response.url().endsWith("/investigate")
  );
  await page.getByRole("button", { name: "Gather verified events" }).click();
  const investigationResponse = await investigationResponsePromise;
  const investigationResult = await investigationResponse.json() as {
    state?: string;
    observed_facts?: Array<{ event_id: string; fact: string }>;
    unknown_gaps?: string[];
    error?: string;
    message?: string;
  };
  expect(
    investigationResponse.ok(),
    "Copilot evidence search failed: HTTP " + investigationResponse.status() + " " +
    JSON.stringify(investigationResult)
  ).toBe(true);
  expect(
    investigationResult.state,
    "Copilot should ground its answer in Tenant B complaint events. Returned: " +
    JSON.stringify(investigationResult.unknown_gaps)
  ).toBe("EVIDENCE_READY");
  expect(investigationResult.observed_facts?.length ?? 0).toBeGreaterThan(0);
  await expect(page.getByText("Evidence gathered", { exact: true })).toBeVisible();
});
