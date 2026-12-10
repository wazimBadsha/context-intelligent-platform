"use client";

import { useCallback, useEffect, useState } from "react";
import { apiFetch, jsonBody } from "../../lib/api";
import type { ApiList, Customer, WorkspaceEvent } from "../../lib/types";
import { useWorkspace } from "../workspace-shell";
import { Badge, consentTone, EmptyState, ErrorState, formatDate, LoadingState, PageHeading, Panel, StatusLine } from "../ui";

type Timeline = { customer: Customer; events: WorkspaceEvent[]; identity_links: Array<{ id: string; source_system: string; match_rule: string; confidence: number; status: string }> };

export function CustomersScreen() {
  const { ready, revision } = useWorkspace();
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [timeline, setTimeline] = useState<Timeline | null>(null);
  const [loading, setLoading] = useState(false);
  const [timelineLoading, setTimelineLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [search, setSearch] = useState("");

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const result = await apiFetch<ApiList<Customer>>("/customers?limit=200");
      setCustomers(result.items);
      setSelectedId((current) => current && result.items.some((item) => item.id === current) ? current : result.items[0]?.id ?? null);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not load customers."); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { if (ready) void load(); }, [ready, revision, load]);
  useEffect(() => {
    if (!ready || !selectedId) { setTimeline(null); return; }
    let active = true;
    setTimelineLoading(true);
    void apiFetch<Timeline>("/customers/" + selectedId + "/timeline")
      .then((result) => { if (active) setTimeline(result); })
      .catch((caught: unknown) => { if (active) setNotice(caught instanceof Error ? caught.message : "Timeline could not be loaded."); })
      .finally(() => { if (active) setTimelineLoading(false); });
    return () => { active = false; };
  }, [ready, revision, selectedId]);

  async function updateConsent(status: "REVOKED" | "ERASURE_REQUESTED" | "ERASED") {
    if (!selectedId) return;
    const message = status === "REVOKED"
      ? "Revoke this customer's consent? Further outreach will be blocked."
      : status === "ERASURE_REQUESTED"
        ? "Record an erasure request for this customer?"
        : "Complete erasure? Personal details in related records will be scrubbed. This cannot be undone.";
    if (!window.confirm(message)) return;
    setNotice(null);
    try {
      const result = await apiFetch<{ consentStatus: Customer["consent_status"] }>(
        "/customers/" + selectedId + "/consent",
        { method: "POST", body: jsonBody({ status }) }
      );
      setCustomers((current) => current.map((item) => item.id === selectedId
        ? { ...item, consent_status: result.consentStatus,
          display_name: result.consentStatus === "ERASED" ? null : item.display_name,
          primary_email: result.consentStatus === "ERASED" ? null : item.primary_email,
          primary_phone_e164: result.consentStatus === "ERASED" ? null : item.primary_phone_e164 }
        : item));
      setNotice("Consent status updated to " + result.consentStatus + ".");
      await load();
    } catch (caught) { setNotice(caught instanceof Error ? caught.message : "Consent could not be updated."); }
  }

  const visible = customers.filter((item) => [
    item.display_name, item.primary_email, item.primary_phone_e164
  ].some((value) => (value ?? "").toLowerCase().includes(search.toLowerCase())));

  return (
    <main className="content-wrap">
      <PageHeading eyebrow="Customer relationships" title="One customer view across channels." description="Browse customer records and their verified activity across orders, messages and service. Consent status is visible before any follow-up." actions={<button className="button secondary" onClick={() => void load()}>Refresh</button>} />
      {notice ? <div className="panel small" role="status" style={{ marginBottom: 14 }}>{notice}</div> : null}
      {error ? <ErrorState message={error} retry={() => void load()} /> : null}
      {loading && customers.length === 0 ? <LoadingState /> : null}
      <div className="split-layout">
        <Panel title="Customer directory" subtitle={customers.length + " records in this tenant"}>
          <input className="input" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search name, email or phone" aria-label="Search customers" />
          <div style={{ marginTop: 10 }}>
            {visible.length ? visible.map((customer) => (
              <div className="customer-row" key={customer.id}>
                <span className="avatar">{(customer.display_name ?? "C").slice(0, 1).toUpperCase()}</span>
                <button className="customer-button" onClick={() => setSelectedId(customer.id)}>
                  <strong style={{ display: "block", fontSize: 12 }}>{customer.display_name ?? "Erased customer"}</strong>
                  <span className="small muted">{customer.channel_count} channels · {customer.lifecycle_stage}</span>
                </button>
                <Badge tone={consentTone(customer.consent_status)}>{customer.consent_status}</Badge>
              </div>
            )) : <EmptyState title="No matching customers." detail="Try a different search or upload a customer file in Connections." />}
          </div>
        </Panel>
        <div className="stack">
          <Panel title={timeline?.customer.display_name ?? "Customer timeline"} subtitle={timeline ? "Verified events and source history" : "Select a customer to inspect their record."}>
            {timelineLoading ? <LoadingState label="Loading the stitched timeline…" /> : timeline ? (
              <>
                <div className="grid grid-2">
                  <div><div className="stat-label">Consent</div><Badge tone={consentTone(timeline.customer.consent_status)}>{timeline.customer.consent_status}</Badge></div>
                  <div><div className="stat-label">Channels</div><div style={{ fontWeight: 750 }}>{customers.find((item) => item.id === selectedId)?.channel_count ?? 0}</div></div>
                </div>
                <div className="timeline">
                  {timeline.events.map((event) => (
                    <div className="timeline-item" key={event.id}>
                      <div className="risk-line"><strong>{event.event_type.replaceAll("_", " ")}</strong><Badge>{event.source_system}</Badge></div>
                      <div className="small muted">{formatDate(event.occurred_at)} · Event {event.id.slice(0, 8)}</div>
                      <div style={{ marginTop: 4 }}>{event.summary_text ?? JSON.stringify(event.payload)}</div>
                    </div>
                  ))}
                  {!timeline.events.length ? <EmptyState title="No linked events yet." detail="Events appear here once they are connected to this customer." /> : null}
                </div>
                <div style={{ borderTop: "1px solid var(--ci-border-subtle)", marginTop: 17, paddingTop: 15 }}>
                  <div className="panel-title" style={{ marginBottom: 9 }}>Privacy and consent controls</div>
                  <div className="button-row">
                    <button className="button danger" disabled={timeline.customer.consent_status !== "GRANTED"} onClick={() => void updateConsent("REVOKED")}>Revoke consent</button>
                    <button className="button secondary" disabled={timeline.customer.consent_status === "ERASED" || timeline.customer.consent_status === "ERASURE_REQUESTED"} onClick={() => void updateConsent("ERASURE_REQUESTED")}>Request erasure</button>
                    <button className="button danger" disabled={timeline.customer.consent_status === "ERASED"} onClick={() => void updateConsent("ERASED")}>Complete erasure</button>
                  </div>
                  <div className="small muted" style={{ marginTop: 7 }}>Erasure is terminal. Related personal details are removed or anonymized and an audit record is retained.</div>
                </div>
                <div style={{ marginTop: 15 }}>
                  <div className="panel-title">Identity provenance</div>
                  {timeline.identity_links.map((link) => <div className="inline-meta" key={link.id} style={{ marginTop: 7 }}><span>{link.source_system} · {link.match_rule}</span><StatusLine status={link.status} /></div>)}
                </div>
              </>
            ) : <EmptyState title="Choose a customer." detail="Their timeline and privacy controls will appear here." />}
          </Panel>
        </div>
      </div>
    </main>
  );
}
