"use client";

import { useCallback, useEffect, useState } from "react";
import { apiFetch, jsonBody } from "../../lib/api";
import type { ApiList, Recommendation } from "../../lib/types";
import { useWorkspace } from "../workspace-shell";
import { Badge, ConfidenceBadge, EmptyState, ErrorState, EvidenceSections, formatDate, LoadingState, PageHeading, StatusLine } from "../ui";

type LocalRecommendation = Recommendation & { localStatus?: string; dispatchMessage?: string };

export function IntelligenceScreen() {
  const { ready, revision, actorId } = useWorkspace();
  const [items, setItems] = useState<LocalRecommendation[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const result = await apiFetch<ApiList<Recommendation>>("/recommendations?limit=100");
      setItems(result.items.filter((item) => !item.is_holdout && item.status === "PENDING_REVIEW"));
      setDrafts((current) => {
        const next = { ...current };
        for (const item of result.items) if (next[item.id] === undefined) next[item.id] = item.suggested_action.draft_message ?? "";
        return next;
      });
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not load recommendations."); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { if (ready) void load(); }, [ready, revision, load]);

  async function decide(item: LocalRecommendation, decision: "APPROVED" | "EDITED_AND_APPROVED" | "REJECTED") {
    if (decision === "REJECTED" && (reasons[item.id] ?? "").trim().length < 3) {
      setNotice("Add a short reason before rejecting this suggestion.");
      return;
    }
    setBusy(item.id); setNotice(null);
    try {
      const body: Record<string, unknown> = {
        recommendation_id: item.id,
        reviewer_id: actorId,
        decision
      };
      if (decision === "EDITED_AND_APPROVED") {
        body.edited_action = {
          channel: item.suggested_action.channel ?? "internal_task",
          subject: item.suggested_action.subject ?? null,
          draft_message: drafts[item.id] ?? ""
        };
      }
      if (decision === "REJECTED") body.rejection_reason = reasons[item.id];
      await apiFetch("/recommendations/" + item.id + "/approval", { method: "POST", body: jsonBody(body) });
      setItems((current) => current.map((row) => row.id === item.id
        ? { ...row, localStatus: decision } : row));
      setNotice(decision === "REJECTED" ? "This suggestion was rejected and recorded." : "Approval recorded. You can now run the mocked action.");
    } catch (caught) { setNotice(caught instanceof Error ? caught.message : "The decision could not be saved."); }
    finally { setBusy(null); }
  }

  async function dispatch(item: LocalRecommendation) {
    setBusy(item.id); setNotice(null);
    try {
      const key = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : item.id + "-" + Date.now();
      const result = await apiFetch<{ delivery_status: string; idempotent_replay?: boolean }>(
        "/recommendations/" + item.id + "/execute",
        { method: "POST", headers: { "idempotency-key": key } }
      );
      setItems((current) => current.map((row) => row.id === item.id ? { ...row, localStatus: "EXECUTED" } : row));
      setNotice(result.idempotent_replay ? "The earlier mocked dispatch was safely reused." : "Mocked action recorded successfully.");
    } catch (caught) { setNotice(caught instanceof Error ? caught.message : "The action could not be dispatched."); }
    finally { setBusy(null); }
  }

  return (
    <main className="content-wrap">
      <PageHeading eyebrow="Decision queue" title="Review the next useful action." description="Each suggestion explains why it matters, what is known, what is only a pattern, and what is still missing. Nothing is sent without your approval." actions={<button className="button secondary" onClick={() => void load()}>Refresh queue</button>} />
      {notice ? <div className="panel small" role="status" style={{ marginBottom: 14 }}>{notice}</div> : null}
      {loading && items.length === 0 ? <LoadingState /> : error ? <ErrorState message={error} retry={() => void load()} /> : null}
      {!loading && !error && items.length === 0 ? <div className="panel"><EmptyState title="No actions are waiting for review." detail="New suggestions will appear here when the intelligence service finds a supported next step." /></div> : null}
      <div className="card-list">
        {items.map((item) => {
          const status = item.localStatus ?? item.status;
          const approved = status === "APPROVED" || status === "EDITED_AND_APPROVED";
          return (
            <article className="list-card" key={item.id}>
              <div className="risk-line" style={{ alignItems: "flex-start" }}>
                <div style={{ minWidth: 0 }}>
                  <div className="inline-meta"><Badge>{item.action_type.replaceAll("_", " ")}</Badge><ConfidenceBadge value={item.confidence} /><span>Priority {Math.round(Number(item.priority_score) * 100)} / 100</span></div>
                  <h2 className="list-card-title" style={{ marginTop: 10 }}>{item.title}</h2>
                  <p className="muted" style={{ margin: "4px 0 0" }}><strong>Why now?</strong> {item.explanation}</p>
                  <div className="small muted" style={{ marginTop: 7 }}>Added {formatDate(item.created_at)}{item.expires_at ? " · Review by " + formatDate(item.expires_at) : ""}</div>
                </div>
                <StatusLine status={status} />
              </div>
              <EvidenceSections observed={item.observed_facts ?? []} inferred={item.inferred_signals ?? []} unknown={item.unknown_gaps ?? []} />
              {status === "PENDING_REVIEW" ? (
                <div className="stack" style={{ marginTop: 15 }}>
                  <label className="form-field">
                    <span className="field-label">Suggested message — edit before approval</span>
                    <textarea className="textarea" value={drafts[item.id] ?? ""} onChange={(event) => setDrafts((current) => ({ ...current, [item.id]: event.target.value }))} />
                  </label>
                  <label className="form-field">
                    <span className="field-label">Reason (required only when rejecting)</span>
                    <input className="input" value={reasons[item.id] ?? ""} onChange={(event) => setReasons((current) => ({ ...current, [item.id]: event.target.value }))} placeholder="Why should this suggestion not proceed?" />
                  </label>
                  <div className="button-row">
                    <button className="button" disabled={busy === item.id} onClick={() => void decide(item, "APPROVED")}>Approve</button>
                    <button className="button secondary" disabled={busy === item.id || !(drafts[item.id] ?? "").trim()} onClick={() => void decide(item, "EDITED_AND_APPROVED")}>Edit &amp; approve</button>
                    <button className="button danger" disabled={busy === item.id} onClick={() => void decide(item, "REJECTED")}>Reject</button>
                  </div>
                </div>
              ) : approved ? (
                <div className="button-row" style={{ marginTop: 15 }}>
                  <Badge tone="success">Approved by reviewer</Badge>
                  <button className="button" disabled={busy === item.id} onClick={() => void dispatch(item)}>Dispatch (Mocked Gateway)</button>
                </div>
              ) : status === "EXECUTED" ? (
                <div style={{ marginTop: 15 }}><Badge tone="success">Mocked action recorded</Badge></div>
              ) : <div style={{ marginTop: 15 }}><Badge tone="danger">No dispatch available</Badge></div>}
            </article>
          );
        })}
      </div>
    </main>
  );
}
