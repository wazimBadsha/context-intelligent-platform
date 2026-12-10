import type { CopilotRun } from "../lib/types";

export const COPILOT_STATES: CopilotRun["state"][] = [
  "IDLE",
  "INVESTIGATING",
  "CLARIFICATION_REQUIRED",
  "EVIDENCE_READY",
  "LOW_CONFIDENCE",
  "ACTION_PREPARED",
  "APPROVED",
  "FAILED"
];

export const STATE_LABELS: Record<CopilotRun["state"], string> = {
  IDLE: "Not started",
  INVESTIGATING: "Looking into it",
  CLARIFICATION_REQUIRED: "Needs a detail",
  EVIDENCE_READY: "Evidence gathered",
  LOW_CONFIDENCE: "Not enough support",
  ACTION_PREPARED: "Action ready for review",
  APPROVED: "Approved",
  FAILED: "Could not complete"
};

export function CopilotStateBoard({ current }: { current: CopilotRun["state"] }) {
  return (
    <div className="state-grid" aria-label="All eight investigation states">
      {COPILOT_STATES.map((state) => (
        <div
          className={"state-chip" + (current === state ? " current" : "")}
          key={state}
          data-state={state}
          aria-current={current === state ? "step" : undefined}
        >
          {STATE_LABELS[state]}
          <div className="code" style={{ marginTop: 3 }}>{state}</div>
        </div>
      ))}
    </div>
  );
}
