"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { apiFetch } from "../../lib/api";
import type { ApiList, QuarantineRow } from "../../lib/types";
import { useWorkspace } from "../workspace-shell";
import { Badge, EmptyState, ErrorState, formatDate, LoadingState, PageHeading, Panel } from "../ui";

type UploadSummary = { batchId: string; inserted: number; duplicates: number; quarantined: number; archiveKey: string };

const defaultMapping = {
  source_event_id: "event_id",
  event_type: "event_type",
  occurred_at: "occurred_at",
  "identifiers.email": "email",
  "identifiers.phone": "phone",
  "identifiers.display_name": "customer_name",
  "payload.amount": "amount"
};

export function ConnectionsScreen() {
  const { ready, revision } = useWorkspace();
  const [file, setFile] = useState<File | null>(null);
  const [mapping, setMapping] = useState(JSON.stringify(defaultMapping, null, 2));
  const [sourceSystem, setSourceSystem] = useState("csv");
  const [uploading, setUploading] = useState(false);
  const [summary, setSummary] = useState<UploadSummary | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [quarantine, setQuarantine] = useState<QuarantineRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadQuarantine = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const result = await apiFetch<ApiList<QuarantineRow>>("/ingestion/quarantine?limit=100");
      setQuarantine(result.items);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not load the quarantine list."); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { if (ready) void loadQuarantine(); }, [ready, revision, loadQuarantine]);

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file) { setNotice("Choose a CSV or Excel workbook first."); return; }
    let parsedMapping: unknown;
    try { parsedMapping = JSON.parse(mapping) as unknown; }
    catch { setNotice("Column mapping must be valid JSON."); return; }
    setUploading(true); setNotice(null); setSummary(null);
    try {
      const form = new FormData();
      form.set("sourceSystem", sourceSystem);
      form.set("columnMapping", JSON.stringify(parsedMapping));
      form.set("file", file, file.name);
      const result = await apiFetch<UploadSummary>("/ingestion/upload", { method: "POST", body: form });
      setSummary(result);
      setNotice("Upload processed. The original file was archived in the tenant's private storage path.");
      await loadQuarantine();
    } catch (caught) { setNotice(caught instanceof Error ? caught.message : "The upload could not be processed."); }
    finally { setUploading(false); }
  }

  return (
    <main className="content-wrap">
      <PageHeading eyebrow="Data connections" title="Bring your existing data together." description="Start with a CSV or Excel export. Each accepted row is checked, duplicate events are skipped, and rows needing attention are kept for review." />
      <div className="grid grid-2">
        <Panel title="Upload a data file" subtitle="CSV and XLSX are supported. The raw file is archived before row processing.">
          <form className="stack" onSubmit={(event) => void upload(event)}>
            <label className="form-field"><span className="field-label">File</span><input className="input" type="file" accept=".csv,.xlsx" onChange={(event) => setFile(event.target.files?.[0] ?? null)} /></label>
            <label className="form-field"><span className="field-label">Source system</span><select className="select" value={sourceSystem} onChange={(event) => setSourceSystem(event.target.value)}><option value="csv">CSV export</option><option value="shopify">Shopify export</option><option value="woocommerce">WooCommerce export</option><option value="pos">Point of sale</option><option value="whatsapp">WhatsApp export</option><option value="gmail">Email export</option></select></label>
            <label className="form-field"><span className="field-label">Column mapping (JSON)</span><textarea className="textarea code" style={{ minHeight: 180 }} value={mapping} onChange={(event) => setMapping(event.target.value)} /></label>
            <button className="button" type="submit" disabled={uploading || !file}>{uploading ? "Processing file…" : "Upload and validate"}</button>
          </form>
          {notice ? <div className="small" role="status" style={{ marginTop: 12 }}>{notice}</div> : null}
        </Panel>
        <Panel title="Latest ingestion result" subtitle="Counts are returned by the live ingestion service.">
          {summary ? (
            <>
              <div className="grid grid-3">
                <div><div className="stat-label">Inserted</div><div className="stat-value">{summary.inserted}</div></div>
                <div><div className="stat-label">Duplicates skipped</div><div className="stat-value">{summary.duplicates}</div></div>
                <div><div className="stat-label">Quarantined</div><div className="stat-value">{summary.quarantined}</div></div>
              </div>
              <div className="small muted" style={{ marginTop: 14 }}>Batch {summary.batchId}</div>
              <div className="small muted code">{summary.archiveKey}</div>
            </>
          ) : <EmptyState title="No upload in this session yet." detail="When a file is processed, inserted, duplicate and quarantined counts appear here." />}
          <div className="small muted" style={{ marginTop: 15 }}>A repeated source event is not inserted twice. Invalid rows remain visible with the reasons they could not be accepted.</div>
        </Panel>
      </div>
      <Panel title="Rows needing review" subtitle="The quarantine list belongs to the selected tenant.">
        {loading && quarantine.length === 0 ? <LoadingState /> : error ? <ErrorState message={error} retry={() => void loadQuarantine()} /> : null}
        {quarantine.length ? (
          <div className="card-list">
            {quarantine.map((row) => (
              <details className="list-card" key={row.id}>
                <summary style={{ cursor: "pointer" }}>
                  <div className="risk-line">
                    <strong>Row {row.row_number ?? "—"} · {row.source_system}</strong>
                    <Badge tone="warning">Needs review</Badge>
                  </div>
                  <div className="small muted">{formatDate(row.created_at)} · Batch {row.batch_id.slice(0, 8)}</div>
                </summary>
                <div className="grid grid-2" style={{ marginTop: 13 }}>
                  <div><div className="field-label">Error reasons</div><ul>{(Array.isArray(row.error_reasons) ? row.error_reasons : [row.error_reasons]).map((reason, index) => <li className="small" key={index}>{typeof reason === "string" ? reason : JSON.stringify(reason)}</li>)}</ul></div>
                  <div><div className="field-label">Original row data</div><pre className="code" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{JSON.stringify(row.raw_payload, null, 2)}</pre></div>
                </div>
              </details>
            ))}
          </div>
        ) : !loading ? <EmptyState title="No quarantined rows." detail="Rows that fail validation will appear here with a specific explanation." /> : null}
      </Panel>
      <Panel title="Coming next" subtitle="These live connectors are not enabled in this MVP. File uploads remain available.">
        <div className="connector-grid">
          {[
            { name: "Shopify", label: "Store orders and delivery updates", mark: "S" },
            { name: "WhatsApp Business", label: "Customer conversations and replies", mark: "W" },
            { name: "Google Workspace", label: "Gmail and shared service inboxes", mark: "G" }
          ].map((item) => <div className="connector-card" key={item.name}><div className="connector-logo">{item.mark}</div><h3 className="panel-title">{item.name}</h3><p className="small muted">{item.label}</p><Badge>Coming next</Badge></div>)}
        </div>
      </Panel>
    </main>
  );
}
