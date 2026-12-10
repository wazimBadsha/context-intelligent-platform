"use client";

import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "../../lib/api";
import type { OverviewSummary } from "../../lib/types";
import { useWorkspace } from "../workspace-shell";
import { Badge, EmptyState, ErrorState, formatNumber, formatPercent, LoadingState, PageHeading, Panel } from "../ui";

export function OverviewScreen() {
  const { ready, revision } = useWorkspace();
  const [summary, setSummary] = useState<OverviewSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try { setSummary(await apiFetch<OverviewSummary>("/overview/summary")); }
    catch (caught) { setError(caught instanceof Error ? caught.message : "Could not load the overview."); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { if (ready) void load(); }, [ready, revision, load]);

  const counts = summary?.counts;
  return (
    <main className="content-wrap">
      <PageHeading
        eyebrow="Executive view"
        title="A clear view of what needs attention."
        description="See important changes across customers, service and incoming data. Every number is read from this workspace."
        actions={<button className="button secondary" onClick={() => void load()}>Refresh</button>}
      />
      {loading && !summary ? <LoadingState /> : error ? <ErrorState message={error} retry={() => void load()} /> : null}
      {!summary && !loading && !error ? (
        <div className="panel"><EmptyState title="No overview data is available." detail="The tenant has not returned an overview summary yet. Refresh or check the API connection." /></div>
      ) : null}
      {summary && counts ? (
        <>
          <div className="grid grid-4">
            <div className="stat-card"><div className="stat-label">Customers in this workspace</div><div className="stat-value">{formatNumber(counts.customers)}</div><div className="stat-note">Unified customer records</div></div>
            <div className="stat-card"><div className="stat-label">Events received</div><div className="stat-value">{formatNumber(counts.events)}</div><div className="stat-note">Orders, messages and service events</div></div>
            <div className="stat-card"><div className="stat-label">Waiting for your review</div><div className="stat-value">{formatNumber(counts.pending_approvals)}</div><div className="stat-note">Actions that have not been approved</div></div>
            <div className="stat-card"><div className="stat-label">Service risks needing attention</div><div className="stat-value">{formatNumber(counts.sla_risks + counts.open_complaints)}</div><div className="stat-note">{counts.sla_risks} follow-ups · {counts.open_complaints} open complaints</div></div>
          </div>
          <div className="grid grid-2" style={{ marginTop: 16 }}>
            <Panel title="Operational shifts" subtitle="Current signals calculated from this tenant's records.">
              <div className="stack">
                {summary.operational_shifts.map((shift) => (
                  <div className="risk-line" key={shift.key}>
                    <div>{shift.label}</div><Badge tone={shift.count > 0 ? "warning" : "success"}>{formatNumber(shift.count)}</Badge>
                  </div>
                ))}
              </div>
            </Panel>
            <Panel title="Outcome measurement" subtitle="Fourteen-day results are kept separate for actions and the comparison group.">
              <div className="grid grid-2">
                <div><div className="stat-label">Actions</div><div className="stat-value">{formatPercent(summary.attribution.intervention.conversion_rate)}</div><div className="stat-note">{summary.attribution.intervention.conversion_count} conversions / {summary.attribution.intervention.measured_records} measured actions</div>
                <div className="stat-note">{summary.attribution.intervention.pending_records} awaiting the full 14-day window</div></div>
                <div><div className="stat-label">Comparison group</div><div className="stat-value">{formatPercent(summary.attribution.holdout_control.conversion_rate)}</div><div className="stat-note">{summary.attribution.holdout_control.conversion_count} conversions / {summary.attribution.holdout_control.measured_records} measured controls</div>
                <div className="stat-note">{summary.attribution.holdout_control.pending_records} awaiting the full 14-day window</div></div>
              </div>
              <div style={{ marginTop: 15, paddingTop: 13, borderTop: "1px solid var(--ci-border-subtle)" }}>
                <div className="risk-line"><strong>Difference in conversion rates</strong><Badge tone="neutral">{(summary.attribution.incremental_conversion_lift * 100).toFixed(1)} pts</Badge></div>
                <div className="small muted" style={{ marginTop: 6 }}>Recorded attributed value (synthetic INR): ₹{formatNumber(summary.attribution.intervention.attributed_revenue)}</div>
                <div className="small muted">Comparison group value (synthetic INR): ₹{formatNumber(summary.attribution.holdout_control.attributed_revenue)}</div>
                <div className="small muted" style={{ marginTop: 8 }}>Only values stored with measured outcomes are shown. The observation window is {summary.attribution.attribution_window_days} days.</div>
              </div>
            </Panel>
          </div>
          <div className="inline-meta" style={{ marginTop: 16 }}>
            <Badge tone="warning">Synthetic Demo Data</Badge>
            <span>Illustrative data only. No live store connection or real-world revenue claim is implied.</span>
          </div>
        </>
      ) : null}
    </main>
  );
}
