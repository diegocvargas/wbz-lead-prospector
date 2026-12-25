/** Runtime prompts live in /prompts at the repo root (CLAUDE.md), never in code. */
export const PROMPT_FILES = {
  scoring: "scoring.md",
  outreach: "outreach-draft.md",
  reviewSummary: "review-summary.md",
  assistant: "dashboard-assistant.md",
  whatsapp: "whatsapp-agent.md",
} as const;

export type PromptName = keyof typeof PROMPT_FILES;
export type Prompts = Record<PromptName, string>;
