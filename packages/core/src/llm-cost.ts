import type { AppConfig } from "./config.ts";

export interface TokenUsage {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

/** Cost in USD. Null when the model has no price in config: callers must refuse to call it. */
export function llmCostUsd(model: string, u: TokenUsage, config: AppConfig): number | null {
  const p = config.llm.prices[model];
  if (!p) return null;
  return (
    (u.input * p.input + u.output * p.output + u.cacheWrite * p.cacheWrite + u.cacheRead * p.cacheRead) / 1_000_000
  );
}
