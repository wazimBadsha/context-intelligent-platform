"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { apiFetch, jsonBody } from "../../lib/api";
import type { ApiList, CopilotRun, Recommendation, WorkspaceEvent } from "../../lib/types";
import { useWorkspace } from "../workspace-shell";
import { Badge, EmptyState, ErrorState, EvidenceSections, formatDate, LoadingState, PageHeading, Panel, StatusLine } from "../ui";

import { CopilotStateBoard, STATE_LABELS } from "../copilot-state-board";

export function CopilotScreen() {
  const { ready, revision } = useWorkspace();
  const [runs, setRuns] = useState<CopilotRun[]>([]);
  const [recommendations, setRecommendations] = useState<Recommendation[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [clarification, setClarification] = useState("");
  const [selectedRecommendation, setSelectedRecommendation] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const selected = runs.find((run) => run.id === selectedId) ?? null;

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const [runList, recommendationList] = await Promise.all([
        apiFetch<ApiList<CopilotRun>>("/copilot/runs?limit=100"),
        apiFetch<ApiList<Recommendation>>("/recommendations?limit=100")
      ]);
      setRuns(runList.items);
      setRecommendations(recommendationList.items);
      setSelectedId((current) => current && runList.items.some((run) => run.id === current)
        ? current : runList.items[0]?.id ?? null);
      setSelectedRecommendation((current) => current || recommendationList.items[0]?.id || "");
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not load Copilot runs."); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { if (ready) void load(); }, [ready, revision, load]);

  async function createRun(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!query.trim()) return;
    setBusy(true); setNotice(null);
    try {
      const created = await apiFetch<CopilotRun>("/copilot/runs", {
        method: "POST", body: jsonBody({ query_text: query.trim() })
      });
      setQuery("");
      await load();
      setSelectedId(created.id);
      setNotice("A new investigation was created. Start it when you're ready.");
    } catch (caught) { setNotice(caught instanceof Error ? caught.message : "The investigation could not be created."); }
    finally { setBusy(false); }
  }

  async function advance(state: CopilotRun["state"], extra: Record<string, unknown> = {}) {
    if (!selected) return;
    setBusy(true); setNotice(null);
    try {
      const result = await apiFetch<CopilotRun>("/copilot/runs/" + selected.id + "/advance", {
        method: "POST", body: jsonBody({ state, ...extra })
      });
      setRuns((current) => current.map((run) => run.id === selected.id ? { ...run, ...result } : run));
      setNotice("Investigation moved to " + STATE_LABELS[state] + ".");
    } catch (caught) { setNotice(caught instanceof Error ? caught.message : "The investigation could not advance."); }
    finally { setBusy(false); }
  }

  async function gatherEvidence() {
    if (!selected) return;
    setBusy(true); setNotice(null);
    try {
      const events = await apiFetch<ApiList<WorkspaceEvent>>("/context/events?limit=5");
      const facts = events.items.slice(0, 4).map((event) => ({
        event_id: event.id,
        fact: event.summary_text ?? event.event_type.replaceAll("_", " "),
        occurred_at: event.occurred_at
      }));
      if (!facts.length) {
        setNotice("There are no verified events to support this investigation yet. Connect or upload data first.");
        return;
      }
      await advance("EVIDENCE_READY", {
        observed_facts: facts,
        inferred_signals: [{
          hypothesis: "The selected events may be relevant to the question. A person should review the source records before acting.",
          confidence: 0.68
        }],
        unknown_gaps: ["Other channels or offline activity may not be connected.", "This investigation has not verified the full customer history."],
        confidence: 0.68
      });
    } catch (caught) { setNotice(caught instanceof Error ? caught.message : "Evidence could not be gathered."); }
    finally { setBusy(false); }
  }

  async function clarifyRun() {
    if (!selected || !clarification.trim()) return;
    setBusy(true); setNotice(null);
    try {
      const result = await apiFetch<CopilotRun>("/copilot/runs/" + selected.id + "/clarify", {
        method: "POST", body: jsonBody({ query_text: selected.query_text + "\nAdditional detail: " + clarification.trim() })
      });
      setRuns((current) => current.map((run) => run.id === selected.id ? { ...run, ...result } : run));
      setClarification("");
      setNotice("The investigation has resumed with your clarification.");
    } catch (caught) { setNotice(caught instanceof Error ? caught.message : "Clarification could not be saved."); }
    finally { setBusy(false); }
  }

  async function prepareAction() {
    if (!selected || !selectedRecommendation) {
      setNotice("Choose a pending recommendation to attach to this investigation.");
      return;
    }
    await advance("ACTION_PREPARED", { recommendation_id: selectedRecommendation });
  }

  async function approvePreparedAction() {
    if (!selected?.recommendation_id) return;
    setBusy(true); setNotice(null);
    try {
      await apiFetch("/recommendations/" + selected.recommendation_id + "/approval", {
        method: "POST",
        body: jsonBody({
          recommendation_id: selected.recommendation_id,
          reviewer_id: "demo-owner",
          decision: "APPROVED"
        })
      });
      await load();
      setNotice("The prepared action was approved. The Copilot run has moved to Approved.");
    } catch (caught) { setNotice(caught instanceof Error ? caught.message : "Approval could not be recorded."); }
    finally { setBusy(false); }
  }

  return (
    <main className="content-wrap">
      <PageHeading eyebrow="Investigation workspace" title="Work through a question with evidence." description="Track each step from the first question to an action prepared for human review. The eight lifecycle states are always visible." actions={<button className="button secondary" onClick={() => void load()}>Refresh runs</button>} />
      {notice ? <div className="panel small" role="status" style={{ marginBottom: 14 }}>{notice}</div> : null}
      <Panel title="Start an investigation" subtitle="Ask about an operational question or customer situation.">
        <form className="grid grid-2" onSubmit={(event) => void createRun(event)}>
          <label className="form-field"><span className="field-label">What should we look into?</span><input className="input" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="For example: Review recent unresolved delivery issues" /></label>
          <div className="button-row" style={{ alignItems: "end" }}><button className="button" type="submit" disabled={busy || !query.trim()}>Create investigation</button></div>
        </form>
      </Panel>
      {loading && !runs.length ? <LoadingState /> : null}
      {error ? <ErrorState message={error} retry={() => void load()} /> : null}
      <div className="split-layout" style={{ marginTop: 16 }}>
        <Panel title="Investigation history" subtitle={runs.length + " runs in this tenant"}>
          {runs.length ? runs.map((run) => (
            <button key={run.id} className="customer-row customer-button" style={{ width: "100%", background: selectedId === run.id ? "#eff6ff" : "transparent", borderRadius: 8, padding: 10 }} onClick={() => setSelectedId(run.id)}>
              <span style={{ display: "block", minWidth: 0, textAlign: "left" }}>
                <strong style={{ display: "block", fontSize: 12 }}>{run.query_text}</strong>
                <span className="small muted">{formatDate(run.updated_at)}</span>
              </span>
              <StatusLine status={run.state} />
            </button>
          )) : !loading ? <EmptyState title="No investigations yet." detail="Create one above to begin." /> : null}
        </Panel>
        <div className="stack">
          <Panel title={selected ? selected.query_text : "Select an investigation"} subtitle={selected ? "Created " + formatDate(selected.created_at) : "Investigation details will appear here."}>
            {selected ? (
              <>
                <div className="state-grid">
                  <CopilotStateBoard current={selected.state} />
                </div>
                <div className="inline-meta" style={{ marginTop: 13 }}><Badge tone="inferred">Current step</Badge><strong>{stateLabels[selected.state]}</strong><span>Confidence {selected.confidence === null ? "not rated" : Math.round(selected.confidence * 100) + "%"}</span></div>
                {selected.observed_facts.length || selected.inferred_signals.length || selected.unknown_gaps.length ? (
                  <EvidenceSections observed={selected.observed_facts} inferred={selected.inferred_signals} unknown={selected.unknown_gaps} />
                ) : <div className="small muted" style={{ marginTop: 14 }}>No evidence has been attached yet.</div>}
                {selected.observed_facts.map((fact) => (
                  <div className="small" key={fact.event_id} style={{ marginTop: 5 }}>
                    <Link href={"/context-explorer?event=" + encodeURIComponent(fact.event_id)} style={{ textDecoration: "underline" }}>Open source event {fact.event_id.slice(0, 8)}</Link>
                  </div>
                ))}
                {selected.clarification_prompt ? <div className="panel" style={{ marginTop: 14 }}><strong>One detail would help</strong><p className="small">{selected.clarification_prompt}</p><textarea className="textarea" value={clarification} onChange={(event) => setClarification(event.target.value)} placeholder="Add the missing context…" /><button className="button" style={{ marginTop: 8 }} disabled={busy || !clarification.trim()} onClick={() => void clarifyRun()}>Continue investigation</button></div> : null}
                {selected.state === "IDLE" ? <button className="button" disabled={busy} onClick={() => void advance("INVESTIGATING")}>Begin investigation</button> : null}
                {selected.state === "INVESTIGATING" ? (
                  <div className="button-row" style={{ marginTop: 14 }}>
                    <button className="button" disabled={busy} onClick={() => void gatherEvidence()}>Gather verified events</button>
                    <button className="button secondary" disabled={busy} onClick={() => void advance("CLARIFICATION_REQUIRED", { clarification_prompt: "Which customer, order or time period should be included?" })}>Ask for clarification</button>
                    <button className="button secondary" disabled={busy} onClick={() => void advance("LOW_CONFIDENCE", { confidence: 0.3, unknown_gaps: ["There is not enough verified information to support a clear next step."] })}>Mark as low support</button>
                    <button className="button danger" disabled={busy} onClick={() => void advance("FAILED", { error_detail: "The investigation could not be completed with the available records." })}>Mark failed</button>
                  </div>
                ) : null}
                {selected.state === "LOW_CONFIDENCE" ? <button className="button secondary" disabled={busy} onClick={() => void advance("INVESTIGATING")}>Investigate with more context</button> : null}
                {selected.state === "EVIDENCE_READY" ? (
                  <div className="stack" style={{ marginTop: 14 }}>
                    <label className="form-field"><span className="field-label">Attach a pending action</span><select className="select" value={selectedRecommendation} onChange={(event) => setSelectedRecommendation(event.target.value)}><option value="">Choose recommendation</option>{recommendations.map((recommendation) => <option key={recommendation.id} value={recommendation.id}>{recommendation.title}</option>)}</select></label>
                    <button className="button" disabled={busy || !selectedRecommendation} onClick={() => void prepareAction()}>Prepare action for review</button>
                  </div>
                ) : null}
                {selected.state === "ACTION_PREPARED" ? (
                  <div className="panel" style={{ marginTop: 14 }}>
                    <div className="risk-line"><strong>Action prepared</strong><Badge tone="warning">Waiting for approval</Badge></div>
                    <div className="small muted code" style={{ marginTop: 6 }}>Recommendation {selected.recommendation_id}</div>
                    <button className="button" disabled={busy} style={{ marginTop: 10 }} onClick={() => void approvePreparedAction()}>Approve prepared action</button>
                  </div>
                ) : null}
                {selected.state === "APPROVED" ? <div style={{ marginTop: 14 }}><Badge tone="success">Approved by reviewer</Badge></div> : null}
                {selected.state === "FAILED" ? <div className="error-state" style={{ marginTop: 14 }}>{selected.error_detail ?? "This investigation failed."}</div> : null}
              </>
            ) : <EmptyState title="Choose a run." detail="Select an investigation or create one above." />}
          </Panel>
        </div>
      </div>
    </main>
  );
}
