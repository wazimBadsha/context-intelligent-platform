import Link from "next/link";
import type { ReactNode } from "react";

export function PageHeading({ eyebrow, title, description, actions }: {
  eyebrow: string; title: string; description: string; actions?: ReactNode;
}) {
  return (
    <div className="page-heading">
      <div>
        <div className="eyebrow">{eyebrow}</div>
        <h1 className="page-title">{title}</h1>
        <p className="page-description">{description}</p>
      </div>
      {actions ? <div>{actions}</div> : null}
    </div>
  );
}

export function Panel({ title, subtitle, actions, children }: {
  title: string; subtitle?: string; actions?: ReactNode; children: ReactNode;
}) {
  return (
    <section className="panel">
      <div className="panel-heading">
        <div>
          <h2 className="panel-title">{title}</h2>
          {subtitle ? <div className="muted small">{subtitle}</div> : null}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

export function Badge({ children, tone = "neutral" }: {
  children: ReactNode; tone?: "neutral" | "success" | "warning" | "danger" | "observed" | "inferred" | "unknown";
}) {
  return <span className={"badge " + tone}>{children}</span>;
}

export function LoadingState({ label = "Loading live workspace data…" }: { label?: string }) {
  return <div className="loading-state" role="status">{label}</div>;
}

export function EmptyState({ title, detail }: { title: string; detail: string }) {
  return <div className="empty-state"><strong>{title}</strong><div className="small">{detail}</div></div>;
}

export function ErrorState({ message, retry }: { message: string; retry?: () => void }) {
  return (
    <div className="error-state" role="alert">
      <div>{message}</div>
      {retry ? <button className="button secondary" onClick={retry} style={{ marginTop: 9 }}>Try again</button> : null}
    </div>
  );
}

export function ConfidenceBadge({ value }: { value: number | string | null | undefined }) {
  const confidence = Number(value ?? 0);
  const tone = confidence >= .8 ? "success" : confidence >= .55 ? "warning" : "danger";
  const label = confidence >= .8 ? "Strong support" : confidence >= .55 ? "Some support" : "Limited support";
  return <Badge tone={tone}>{label} · {Math.round(confidence * 100)}%</Badge>;
}

export function EvidenceSections({ observed, inferred, unknown }: {
  observed: Array<{ event_id: string; fact: string; occurred_at?: string }>;
  inferred: Array<{ hypothesis: string; confidence: number }>;
  unknown: string[];
}) {
  return (
    <div className="evidence-grid">
      <section className="evidence-section observed">
        <h4><Badge tone="observed">Observed</Badge> Facts</h4>
        {observed.length ? <ul>{observed.map((fact, index) => (
          <li key={fact.event_id + index}>
            {fact.fact}{" "}
            <Link href={"/context-explorer?event=" + encodeURIComponent(fact.event_id)}>Event {fact.event_id.slice(0, 8)}</Link>
            {fact.occurred_at ? <div className="small">{new Date(fact.occurred_at).toLocaleString()}</div> : null}
          </li>
        ))}</ul> : <div className="small">No verified event is attached.</div>}
      </section>
      <section className="evidence-section inferred">
        <h4><Badge tone="inferred">Inferred</Badge> Signals</h4>
        {inferred.length ? <ul>{inferred.map((signal, index) => (
          <li key={signal.hypothesis + index}>{signal.hypothesis}<div className="small">Support: {Math.round(signal.confidence * 100)}%</div></li>
        ))}</ul> : <div className="small">No pattern has been calculated.</div>}
      </section>
      <section className="evidence-section unknown">
        <h4><Badge tone="unknown">Unknown</Badge> Gaps</h4>
        {unknown.length ? <ul>{unknown.map((gap, index) => <li key={gap + index}>{gap}</li>)}</ul> : <div className="small">No additional gap was recorded.</div>}
      </section>
    </div>
  );
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return "Not recorded";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Not recorded" : date.toLocaleString();
}

export function formatPercent(value: number): string {
  return (value * 100).toFixed(1) + "%";
}

export function formatNumber(value: number | string | null | undefined): string {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number.toLocaleString() : "0";
}

export function consentTone(status: string): "success" | "warning" | "danger" | "neutral" {
  if (status === "GRANTED") return "success";
  if (status === "REVOKED" || status === "ERASED") return "danger";
  if (status === "ERASURE_REQUESTED") return "warning";
  return "neutral";
}

export function StatusLine({ status }: { status: string }) {
  const tone = status === "APPROVED" || status === "EXECUTED" || status === "CONFIRMED"
    ? "success"
    : status === "REJECTED" || status === "FAILED" || status === "ERASED"
      ? "danger"
      : status === "PENDING_REVIEW" || status === "PROPOSED" || status === "ERASURE_REQUESTED"
        ? "warning" : "neutral";
  return <Badge tone={tone}>{status.replaceAll("_", " ")}</Badge>;
}
