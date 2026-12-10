"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

type TenantKey = "A" | "B";
type WorkspaceContextValue = {
  ready: boolean;
  tenant: TenantKey;
  tenantLabel: string;
  actorId: string;
  revision: number;
  error: string | null;
  switchTenant: (tenant: TenantKey) => Promise<void>;
};
const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

const navigation = [
  { href: "/overview", label: "Overview", icon: "▦" },
  { href: "/intelligence", label: "Intelligence", icon: "✧" },
  { href: "/customers", label: "Customers", icon: "◎" },
  { href: "/context-explorer", label: "Context Explorer", icon: "⌘" },
  { href: "/copilot", label: "Copilot", icon: "◉" },
  { href: "/connections", label: "Connections", icon: "⇄" }
];

export function useWorkspace(): WorkspaceContextValue {
  const value = useContext(WorkspaceContext);
  if (!value) throw new Error("Workspace context is unavailable.");
  return value;
}

export function WorkspaceShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [tenant, setTenant] = useState<TenantKey>("A");
  const [tenantLabel, setTenantLabel] = useState("Synthetic Store A");
  const [actorId, setActorId] = useState("demo-owner");
  const [ready, setReady] = useState(false);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const switchTenant = useCallback(async (nextTenant: TenantKey) => {
    setError(null);
    try {
      const response = await fetch("/api/demo/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tenant: nextTenant })
      });
      const result = await response.json() as { tenant?: TenantKey; label?: string; actorId?: string; message?: string; error?: string };
      if (!response.ok) throw new Error(result.message ?? result.error ?? "Could not open the selected demo workspace.");
      setTenant(nextTenant);
      setTenantLabel(result.label ?? (nextTenant === "A" ? "Synthetic Store A" : "Synthetic Store B"));
      setActorId(result.actorId ?? "demo-owner");
      setReady(true);
      setRevision((current) => current + 1);
    } catch (caught) {
      setReady(false);
      setError(caught instanceof Error ? caught.message : "Could not open the demo workspace.");
    }
  }, []);

  useEffect(() => { void switchTenant("A"); }, [switchTenant]);

  const context = useMemo(
    () => ({ ready, tenant, tenantLabel, actorId, revision, error, switchTenant }),
    [ready, tenant, tenantLabel, actorId, revision, error, switchTenant]
  );

  return (
    <WorkspaceContext.Provider value={context}>
      <div className="app-shell">
        <aside className="sidebar">
          <div className="brand">
            <div className="brand-mark">CI</div>
            <div className="brand-text">
              <div className="brand-name">Context Intelligence</div>
              <div className="brand-caption">Business workspace</div>
            </div>
          </div>
          <div className="nav-label">Workspace</div>
          <nav className="nav-list" aria-label="Main navigation">
            {navigation.map((item) => {
              const active = pathname === item.href || (item.href !== "/overview" && pathname.startsWith(item.href + "/"));
              return (
                <Link className={"nav-link" + (active ? " active" : "")} href={item.href} key={item.href}>
                  <span className="nav-icon" aria-hidden="true">{item.icon}</span>
                  <span>{item.label}</span>
                </Link>
              );
            })}
          </nav>
          <div className="sidebar-foot">
            Layer 1 · Context engine<br />Layer 2 · Business copilot
          </div>
        </aside>
        <div className="main-area">
          <header className="topbar">
            <div className="topbar-title">{tenantLabel}</div>
            <div className="topbar-actions">
              <span className="demo-pill"><span className="demo-dot" />Synthetic Demo Data</span>
              <label className="small muted" htmlFor="tenant-picker">Workspace</label>
              <select
                id="tenant-picker"
                className="tenant-select"
                aria-label="Switch synthetic tenant"
                value={tenant}
                onChange={(event) => void switchTenant(event.target.value as TenantKey)}
              >
                <option value="A">Tenant A</option>
                <option value="B">Tenant B</option>
              </select>
            </div>
          </header>
          {error ? (
            <main className="content-wrap"><div className="error-state" role="alert">{error} Check DEMO_MODE, JWT_SECRET and the two tenant IDs on the server.</div></main>
          ) : !ready ? (
            <main className="content-wrap"><div className="loading-state">Preparing a private synthetic workspace…</div></main>
          ) : children}
        </div>
      </div>
    </WorkspaceContext.Provider>
  );
}
