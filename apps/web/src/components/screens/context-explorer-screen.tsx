"use client";

import { useCallback, useEffect, useState } from "react";
import { apiFetch, jsonBody } from "../../lib/api";
import type { ApiList, IdentityLink, MemoryItem, WorkspaceEvent } from "../../lib/types";
import { useWorkspace } from "../workspace-shell";
import { Badge, EmptyState, ErrorState, formatDate, LoadingState, PageHeading, Panel } from "../ui";

export function ContextExplorerScreen() {
  const { ready, revision } = useWorkspace();
  const [events, setEvents] = useState<WorkspaceEvent[]>([]);
  const [links, setLinks] = useState<IdentityLink[]>([]);
  const [memory, setMemory] = useState<MemoryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const [eventResult, linkResult, memoryResult] = await Promise.all([
        apiFetch<ApiList<WorkspaceEvent>>("/context/events?limit=120"),
        apiFetch<ApiList<IdentityLink>>("/context/identity-links?status=PROPOSED"),
        apiFetch<ApiList<MemoryItem>>("/context/memory")
      ]);
      setEvents(eventResult.items);
      setLinks(linkResult.items);
      setMemory(memoryResult.items);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not load context records."); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { if (ready) void load(); }, [ready, revision, load]);

  async function decide(link: IdentityLink, decision: "CONFIRMED" | "REJECTED") {
    setBusy(link.id); setNotice(null);
    try {
      await apiFetch("/context/identity-links/" + link.id + "/decision", {
        method: "POST", body: jsonBody({ decision })
      });
      setLinks((current) => current.filter((item) => item.id !== link.id));
      setNotice(decision === "CONFIRMED"
        ? "The proposed identifier is now confirmed on its existing customer record. No customer merge was performed."
        : "The proposed identifier was rejected.");
    } catch (caught) { setNotice(caught instanceof Error ? caught.message : "The identity decision could not be saved."); }
    finally { setBusy(null); }
  }

  const tiers: Array<MemoryItem["memory_tier"]> = ["session", "recent", "long_term"];
  return (
    <main className="content-wrap">
      <PageHeading eyebrow="Evidence and history" title="Explore the context behind each decision." description="Inspect canonical events, where customer identifiers came from, and how older information fades over time." actions={<button className="button secondary" onClick={() => void load()}>Refresh</button>} />
      {notice ? <div className="panel small" role="status" style={{ marginBottom: 14 }}>{notice}</div> : null}
      {loading && events.length === 0 ? <LoadingState /> : null}
      {error ? <ErrorState message={error} retry={() => void load()} /> : null}
      <div className="grid grid-2">
        <Panel title="Linked canonical events" subtitle={events.length + " recent events in this tenant"}>
          {events.length ? (
            <div className="table-wrap">
              <table className="data-table">
                <thead><tr><th>Event</th><th>Source</th><th>Customer</th><th>When</th></tr></thead>
                <tbody>{events.map((event) => (
                  <tr key={event.id}>
                    <td><strong>{event.event_type.replaceAll("_", " ")}</strong><div className="small muted code">{event.id}</div></td>
                    <td><Badge>{event.source_system}</Badge></td>
                    <td className="code">{event.customer_id ?? "Operational"}</td>
                    <td>{formatDate(event.occurred_at)}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          ) : <EmptyState title="No events found." detail="Ingested orders, messages and operations will appear here." />}
        </Panel>
        <Panel title="Identity review queue" subtitle="Uncertain matches stay separate until a person reviews the source.">
          {links.length ? links.map((link) => (
            <div className="list-card" key={link.id} style={{ marginBottom: 9 }}>
              <div className="risk-line"><strong>{link.customer_name ?? "Customer record"}</strong><Badge tone="warning">Proposed match</Badge></div>
              <div className="small muted" style={{ marginTop: 7 }}>{link.source_system} · {link.identifier_type} · {link.match_rule}</div>
              <div style={{ marginTop: 6, overflowWrap: "anywhere" }}>{link.source_identifier}</div>
              <div className="inline-meta" style={{ marginTop: 6 }}>Confidence {Math.round(Number(link.confidence) * 100)}% · {formatDate(link.created_at)}</div>
              <div className="button-row" style={{ marginTop: 10 }}>
                <button className="button" disabled={busy === link.id} onClick={() => void decide(link, "CONFIRMED")}>Confirm identifier</button>
                <button className="button danger" disabled={busy === link.id} onClick={() => void decide(link, "REJECTED")}>Reject</button>
              </div>
            </div>
          )) : <EmptyState title="No identity decisions are waiting." detail="Confirmed and proposed source links are preserved with their provenance." />}
          <div className="small muted">Confirming a link records your review; it does not silently merge two customer records.</div>
        </Panel>
      </div>
      <Panel title="Three layers of customer memory" subtitle="Each item has a current weight calculated from its age and configured half-life.">
        {memory.length ? (
          <div className="grid grid-3">
            {tiers.map((tier) => {
              const tierItems = memory.filter((item) => item.memory_tier === tier);
              return (
                <div className={"memory-tier " + tier} key={tier}>
                  <div className="risk-line"><strong>{tier.replace("_", " ")}</strong><Badge>{tierItems.length} items</Badge></div>
                  <div className="small muted" style={{ margin: "5px 0 12px" }}>
                    {tier === "session" ? "The current working session." : tier === "recent" ? "Recent activity that fades as it gets older." : "Longer-term customer patterns."}
                  </div>
                  <div className="stack">
                    {tierItems.slice(0, 12).map((item) => (
                      <div className="list-card" key={item.id}>
                        <strong>{item.memory_key.replaceAll("_", " ")}</strong>
                        <div className="small muted">{item.customer_name ?? item.customer_id}</div>
                        <div className="risk-line" style={{ marginTop: 7 }}><span className="small">Current weight</span><strong>{Number(item.current_weight).toFixed(3)}</strong></div>
                        <div className="progress" style={{ marginTop: 5 }}><span style={{ width: Math.max(0, Math.min(100, Number(item.current_weight) * 100)) + "%" }} /></div>
                        <div className="small muted" style={{ marginTop: 5 }}>Observed {formatDate(item.observed_at)} · half-life {item.decay_half_life_days} days</div>
                      </div>
                    ))}
                    {!tierItems.length ? <div className="small muted">No items in this layer.</div> : null}
                    {tierItems.length > 12 ? <div className="small muted">Showing first 12 items in this layer.</div> : null}
                  </div>
                </div>
              );
            })}
          </div>
        ) : <EmptyState title="No memory items have been materialized." detail="Run the workspace bootstrap worker to create session, recent and long-term context." />}
      </Panel>
    </main>
  );
}
