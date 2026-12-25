import type { Stage } from "./stages.ts";

/** A change the dashboard assistant suggests. It is only data until the operator presses its button. */
export type AssistantProposal = {
  leadId: string;
  leadName: string;
  status: "open" | "done" | "dismissed";
} & (
  | { kind: "stage"; stage: Stage; note: string | null }
  | { kind: "note"; note: string }
  | { kind: "regenerate"; draftId: string; note: string }
);
