import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { EvidenceSections } from "../src/components/ui";
import { CopilotStateBoard, COPILOT_STATES } from "../src/components/copilot-state-board";

const root = resolve(process.cwd());

describe("workspace epistemic evidence", () => {
  it("renders Observed, Inferred and Unknown as distinct sections", () => {
    render(
      <EvidenceSections
        observed={[{
          event_id: "10000000-0000-4000-8000-000000000001",
          fact: "A delivery complaint was recorded.",
          occurred_at: "2026-12-10T08:00:00.000Z"
        }]}
        inferred={[{ hypothesis: "A response may be overdue.", confidence: 0.72 }]}
        unknown={["The customer's offline store activity is not connected."]}
      />
    );

    expect(screen.getByText("Observed")).toBeInTheDocument();
    expect(screen.getByText("Inferred")).toBeInTheDocument();
    expect(screen.getByText("Unknown")).toBeInTheDocument();
    expect(screen.getByText("A delivery complaint was recorded.")).toBeInTheDocument();
    expect(screen.getByText("A response may be overdue.")).toBeInTheDocument();
    expect(screen.getByText("The customer's offline store activity is not connected.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Event 10000000/ })).toHaveAttribute(
      "href",
      expect.stringContaining("/context-explorer?event=")
    );
  });
});

describe("Copilot lifecycle board", () => {
  it("renders all eight lifecycle states and highlights the current state", () => {
    render(<CopilotStateBoard current="ACTION_PREPARED" />);
    expect(COPILOT_STATES).toHaveLength(8);
    for (const state of [
      "IDLE", "INVESTIGATING", "CLARIFICATION_REQUIRED", "EVIDENCE_READY",
      "LOW_CONFIDENCE", "ACTION_PREPARED", "APPROVED", "FAILED"
    ]) {
      expect(document.querySelector('[data-state="' + state + '"]')).toBeInTheDocument();
    }
    expect(document.querySelector('[data-state="ACTION_PREPARED"]')).toHaveAttribute("aria-current", "step");
  });
});

describe("six live workspace routes", () => {
  const routes = [
    "overview", "intelligence", "customers", "context-explorer", "copilot", "connections"
  ];

  it("ships all six App Router pages", () => {
    for (const route of routes) {
      expect(existsSync(resolve(root, "src/app", route, "page.tsx"))).toBe(true);
    }
  });

  it("wires each screen to API data and loading, empty and error handling", () => {
    const sources = routes.map((route) => {
      const page = readFileSync(resolve(root, "src/app", route, "page.tsx"), "utf8");
      const componentPath = page.match(/from\s+["']([^"']+)["']/)?.[1];
      if (!componentPath) throw new Error(route + " page is missing its screen component import.");
      const sourcePath = resolve(root, "src/app", route, componentPath + ".tsx");
      const componentSource = readFileSync(sourcePath, "utf8");
      expect(componentSource).toContain("apiFetch");
      expect(componentSource).toContain("LoadingState");
      expect(componentSource).toContain("EmptyState");
      expect(componentSource).toContain("ErrorState");
      return componentSource;
    });
    expect(sources).toHaveLength(6);
  });
});

describe("design system and server-only session boundary", () => {
  it("declares the locked --ci-* palette, typography and evidence tokens", () => {
    const tokens = readFileSync(resolve(root, "src/styles/tokens.css"), "utf8");
    for (const token of [
      "--ci-font-sans", "--ci-font-mono", "--ci-bg-canvas", "--ci-bg-surface",
      "--ci-bg-navy", "--ci-accent-primary", "--ci-observed-bg", "--ci-observed-text",
      "--ci-inferred-bg", "--ci-inferred-text", "--ci-unknown-bg", "--ci-unknown-text",
      "--ci-danger-bg", "--ci-radius-lg", "--ci-shadow-card"
    ]) expect(tokens).toContain(token);
  });

  it("does not expose JWT_SECRET to public environment or browser source", () => {
    const packageSource = readFileSync(resolve(root, "package.json"), "utf8");
    const bff = readFileSync(resolve(root, "src/app/api/backend/[...path]/route.ts"), "utf8");
    const session = readFileSync(resolve(root, "src/lib/demo-session.ts"), "utf8");
    const sessionRoute = readFileSync(resolve(root, "src/app/api/demo/session/route.ts"), "utf8");
    expect(packageSource).not.toContain("NEXT_PUBLIC_JWT_SECRET");
    expect(bff).not.toContain("NEXT_PUBLIC_JWT_SECRET");
    expect(session).toContain("process.env.JWT_SECRET");
    expect(session).not.toContain("NEXT_PUBLIC_JWT_SECRET");
    expect(sessionRoute).toContain("httpOnly");
    expect(bff).toContain("DEMO_COOKIE_NAME");
    expect(bff).toContain('headers.set("authorization", "Bearer " + token)');
  });
});
