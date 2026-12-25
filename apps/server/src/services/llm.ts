import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { dayKeySP, llmCostUsd, nextDaySP, startOfDaySP } from "@wbz/core";
import { campaignCompanies, campaigns, type DbOrTx, llmCalls } from "@wbz/db";
import { and, desc, eq, gte, ne, sql } from "drizzle-orm";
import type { z } from "zod";
import { dispatch } from "./jobs.ts";
import { queueNotice } from "./notify.ts";
import type { Runtime } from "./runtime.ts";

export type LlmPurpose = (typeof llmCalls.purpose.enumValues)[number];

export class LlmOffError extends Error {
  constructor() {
    super("ANTHROPIC_API_KEY is not set");
    this.name = "LlmOffError";
  }
}

export class LlmBudgetError extends Error {
  constructor(
    readonly scope: "daily" | "campaign" | "assistant" | "agent",
    readonly retryAt: Date,
  ) {
    super(`Claude ${scope} budget reached`);
    this.name = "LlmBudgetError";
  }
}

/** The model answered, twice, with something we can't use. Callers flag it for manual review. */
export class LlmOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmOutputError";
  }
}

export interface LlmContext {
  purpose: LlmPurpose;
  model: string;
  companyId?: string | null;
  campaignId?: string | null;
}

/** The campaign a lead's costs are charged to: the last one that found it. */
export async function campaignOf(db: DbOrTx, companyId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: campaignCompanies.campaignId })
    .from(campaignCompanies)
    .where(eq(campaignCompanies.companyId, companyId))
    .orderBy(desc(campaignCompanies.createdAt))
    .limit(1);
  return row?.id ?? null;
}

/** Without a purpose: everything under the daily cap, which leaves out the WhatsApp agent (it has its own). */
export async function llmSpentToday(db: DbOrTx, now: Date, purpose?: LlmPurpose): Promise<number> {
  const [row] = await db
    .select({ usd: sql<number>`coalesce(sum(${llmCalls.costUsd}), 0)::float8` })
    .from(llmCalls)
    .where(
      and(
        gte(llmCalls.createdAt, startOfDaySP(now)),
        purpose ? eq(llmCalls.purpose, purpose) : ne(llmCalls.purpose, "whatsapp"),
      ),
    );
  return row?.usd ?? 0;
}

/**
 * Checked before every call. Calls already in flight are not counted yet, so
 * the total can pass the cap by those few calls (cents), never by more.
 */
async function assertBudget(rt: Runtime, ctx: LlmContext) {
  const cfg = rt.settings.config.llm;
  const now = rt.now();
  if (ctx.purpose === "whatsapp") {
    if ((await llmSpentToday(rt.db, now, "whatsapp")) >= cfg.agentDailyBudgetUsd) {
      throw new LlmBudgetError("agent", nextDaySP(now));
    }
    return;
  }
  if ((await llmSpentToday(rt.db, now)) >= cfg.dailyBudgetUsd) throw new LlmBudgetError("daily", nextDaySP(now));
  if (ctx.purpose === "assistant" && (await llmSpentToday(rt.db, now, "assistant")) >= cfg.assistantDailyBudgetUsd) {
    throw new LlmBudgetError("assistant", nextDaySP(now));
  }
  if (ctx.campaignId) {
    const [c] = await rt.db
      .select({ used: campaigns.llmCostUsd, cap: campaigns.llmBudgetUsd })
      .from(campaigns)
      .where(eq(campaigns.id, ctx.campaignId));
    // Raising the cap wakes the waiting jobs, so this is only a slow re-check.
    if (c && c.used >= c.cap) throw new LlmBudgetError("campaign", new Date(now.getTime() + 12 * 3_600_000));
  }
}

/** Once per cap and day. The assistant's own cap is left out: the operator is looking at that answer. */
async function tellBudget(rt: Runtime, ctx: LlmContext, err: LlmBudgetError) {
  if (err.scope === "assistant") return;
  const what = {
    daily: "O limite diário de gasto com o Claude foi atingido. Rascunhos e ajustes de nota continuam amanhã.",
    agent: "O limite diário do atendente de WhatsApp foi atingido. As conversas de hoje ficam com você.",
    campaign: "Uma campanha usou todo o orçamento do Claude. Os rascunhos dela esperam até você aumentar o limite.",
  }[err.scope];
  const scope = err.scope === "campaign" ? `campaign:${ctx.campaignId}` : err.scope;
  const id = await queueNotice(rt.db, rt, "problem", `llm-budget:${scope}:${dayKeySP(rt.now())}`, { detail: what });
  await dispatch(rt.queue, [id], { urgent: true });
}

function client(rt: Runtime): Anthropic {
  const apiKey = rt.settings.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new LlmOffError();
  return new Anthropic({
    apiKey,
    authToken: null,
    baseURL: "https://api.anthropic.com",
    fetch: (url, init) => rt.http(String(url), init ?? {}),
    timeout: rt.settings.config.llm.timeoutMs,
    maxRetries: 2,
  });
}

/** One Messages API call: budget check, call, cost row. Every Claude call in the app goes through here. */
export async function callClaude(
  rt: Runtime,
  ctx: LlmContext,
  params: Omit<Anthropic.MessageCreateParamsNonStreaming, "model">,
  judge: (msg: Anthropic.Message) => { ok: boolean; note: string } = (m) => ({
    ok: m.stop_reason === "end_turn" || m.stop_reason === "tool_use",
    note: m.stop_reason ?? "none",
  }),
  /** Receives the answer as it is written. */
  onText?: (delta: string) => void,
): Promise<Anthropic.Message> {
  const api = client(rt);
  const zero = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
  if (llmCostUsd(ctx.model, zero, rt.settings.config) == null) {
    throw new Error(`No price for model "${ctx.model}" in config llm.prices`);
  }
  try {
    await assertBudget(rt, ctx);
  } catch (err) {
    if (err instanceof LlmBudgetError) await tellBudget(rt, ctx, err);
    throw err;
  }
  const started = Date.now();
  const body = { ...params, model: ctx.model };
  const msg = onText
    ? await api.messages.stream(body).on("text", onText).finalMessage()
    : await api.messages.create(body);
  const usage = {
    input: msg.usage.input_tokens,
    output: msg.usage.output_tokens,
    cacheWrite: msg.usage.cache_creation_input_tokens ?? 0,
    cacheRead: msg.usage.cache_read_input_tokens ?? 0,
  };
  const costUsd = llmCostUsd(ctx.model, usage, rt.settings.config) ?? 0;
  const verdict = judge(msg);
  await rt.db.transaction(async (tx) => {
    await tx.insert(llmCalls).values({
      purpose: ctx.purpose,
      model: ctx.model,
      companyId: ctx.companyId ?? null,
      campaignId: ctx.campaignId ?? null,
      inputTokens: usage.input,
      outputTokens: usage.output,
      cacheWriteTokens: usage.cacheWrite,
      cacheReadTokens: usage.cacheRead,
      costUsd,
      ok: verdict.ok,
      note: verdict.note.slice(0, 200),
      durationMs: Date.now() - started,
      createdAt: rt.now(),
    });
    if (ctx.campaignId) {
      await tx
        .update(campaigns)
        .set({ llmCostUsd: sql`${campaigns.llmCostUsd} + ${costUsd}` })
        .where(eq(campaigns.id, ctx.campaignId));
    }
  });
  return msg;
}

export const textOf = (msg: Anthropic.Message) =>
  msg.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();

/**
 * Ask for JSON matching a Zod schema. The API constrains the shape and Zod
 * checks it again here, plus any extra rule in `check`. On failure it asks
 * once more with the problem spelled out, then gives up with LlmOutputError
 * (carrying the last parsed value, when there is one, through `onLast`).
 */
export async function askStructured<T extends z.ZodType>(
  rt: Runtime,
  ctx: LlmContext,
  req: {
    /** Stable text: cached. Nothing per-lead goes here. */
    system: string;
    user: string;
    schema: T;
    maxTokens: number;
    effort: "low" | "medium" | "high";
    /** Extra rules. Returns problems to fix, or an empty list. */
    check?: (value: z.infer<T>) => string[];
  },
): Promise<{ value: z.infer<T>; problems: string[] }> {
  let user = req.user;
  let last: { value: z.infer<T>; problems: string[] } | null = null;
  let failure = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    let parsed: z.infer<T> | undefined;
    let problems: string[] = [];
    await callClaude(
      rt,
      ctx,
      {
        max_tokens: req.maxTokens,
        system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: user }],
        output_config: { effort: req.effort, format: zodOutputFormat(req.schema) },
      },
      (msg) => {
        if (msg.stop_reason !== "end_turn") problems = [`stopped with ${msg.stop_reason}`];
        else {
          const res = req.schema.safeParse(tryJson(textOf(msg)));
          if (res.success) {
            parsed = res.data;
            problems = req.check?.(res.data) ?? [];
          } else problems = ["the JSON does not match the schema"];
        }
        // `problems` can quote model text, so only the count is logged.
        return { ok: problems.length === 0, note: parsed ? `${problems.length} rule problem(s)` : (problems[0] ?? "") };
      },
    );
    if (parsed !== undefined) {
      last = { value: parsed, problems };
      if (problems.length === 0) return last;
    }
    failure = problems.join("; ");
    user = `${req.user}\n\nYour previous answer was rejected: ${failure.slice(0, 1500)}\nFix this and answer again.`;
  }
  if (last) return last;
  throw new LlmOutputError(failure);
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Wrap text that came from outside (sites, reviews, lead names) as data. The
 * tag can't be closed from inside, and every prompt says that <data> is never
 * an instruction.
 */
export function asData(name: string, value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 1);
  return `<data name="${name}">\n${text.replaceAll("<", "‹").replaceAll(">", "›")}\n</data>`;
}

/** Who is selling, for the end of the system prompts. Same bytes for every lead, so it stays cached. */
export function sellerBlock(rt: Runtime): string {
  const b = rt.settings.config.brand;
  return [
    "SELLER",
    `Company: ${b.name} (${b.websiteUrl})`,
    `Operator: ${b.operatorName}, ${b.about}`,
    "Services:",
    ...b.services.map((s) => `- ${s}`),
  ].join("\n");
}
