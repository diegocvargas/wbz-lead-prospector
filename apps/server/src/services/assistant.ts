import type Anthropic from "@anthropic-ai/sdk";
import { CHANNELS, DRAFT_STATUSES, normalizeText, PLATFORMS, STAGES, TIERS } from "@wbz/core";
import { assistantChats, assistantMessages, companies, type DbOrTx, drafts, stageEvents } from "@wbz/db";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { latestAudit } from "./audit.ts";
import { getGroup, listLeads } from "./leads.ts";
import { asData, callClaude, LlmBudgetError, LlmOffError, textOf } from "./llm.ts";
import type { Runtime } from "./runtime.ts";
import { latestScore } from "./scoring.ts";

/**
 * Read-only assistant (docs/assistant.md, step 1). The model picks from typed
 * tools; there is no tool that writes, and no free-form query. Emails and
 * phones are never in a result, so they never reach the model.
 */

const ROWS = 50;

interface Tool {
  description: string;
  schema: z.ZodObject;
  /** Returns the data plus the leads it is about. */
  run: (db: DbOrTx, input: never) => Promise<{ data: unknown; leads: string[] }>;
}
const tool = <S extends z.ZodObject>(
  description: string,
  schema: S,
  run: (db: DbOrTx, input: z.infer<S>) => Promise<{ data: unknown; leads: string[] }>,
): Tool => ({ description, schema, run: run as Tool["run"] });

export const ASSISTANT_TOOLS: Record<string, Tool> = {
  search_leads: tool(
    `Find leads by filters, best priority first by default. Returns up to ${ROWS} rows and the total that match. ` +
      "Use it for lists and for 'how many leads with X'. Leave out the filters you don't need.",
    z.object({
      text: z.string().max(100).optional().describe("Part of the business name or domain"),
      tier: z.enum(TIERS).optional(),
      stage: z.enum(STAGES).optional().describe("contacted = message sent and no reply yet"),
      niche: z.string().max(120).optional().describe("Exact niche as stored, e.g. 'clínica odontológica'"),
      city: z.string().max(120).optional(),
      platform: z.enum([...PLATFORMS, "none"]).optional(),
      website: z.enum(["yes", "no"]).optional(),
      sort: z.enum(["priority", "added"]).optional(),
      limit: z.number().int().min(1).max(ROWS).optional(),
    }),
    async (db, i) => {
      const { text, limit, ...f } = i;
      const { rows, total } = await listLeads(db, { ...f, q: text, sort: i.sort ?? "priority" });
      const shown = rows.slice(0, limit ?? 20);
      return {
        data: {
          total,
          leads: shown.map((r) => ({
            id: r.id,
            name: r.name,
            city: r.city,
            niche: r.niche,
            tier: r.tier,
            priority: r.priority,
            stage: r.stage,
            site: r.domain,
            platform: r.platform,
            branch: Boolean(r.groupId),
          })),
        },
        leads: shown.map((r) => r.id),
      };
    },
  ),
  get_lead: tool(
    "Everything about one lead: audit findings, scores with the points behind them, drafts and timeline. Use the id from search_leads.",
    z.object({ id: z.uuid() }),
    async (db, { id }) => {
      const [c] = await db.select().from(companies).where(eq(companies.id, id));
      if (!c) return { data: { error: "No lead with this id" }, leads: [] };
      const [audit, score, events, written, group] = await Promise.all([
        latestAudit(db as never, id),
        latestScore(db, id),
        db
          .select()
          .from(stageEvents)
          .where(eq(stageEvents.companyId, id))
          .orderBy(desc(stageEvents.createdAt))
          .limit(20),
        db.select().from(drafts).where(eq(drafts.companyId, id)).orderBy(desc(drafts.createdAt)).limit(10),
        getGroup(db, c),
      ]);
      return {
        data: {
          id: c.id,
          name: c.name,
          city: c.city,
          niche: c.niche,
          stage: c.stage,
          site: c.domain,
          platform: c.platform,
          google: { rating: c.googleRating, reviews: c.googleReviewCount },
          channels: { email: Boolean(c.email), instagram: Boolean(c.instagramHandle) },
          group: group.map((g) => ({ name: g.name, city: g.city, main: !g.groupId })),
          audit: audit && {
            date: audit.audit.finishedAt,
            status: audit.audit.status,
            findings: audit.findings.map((f) => ({ severity: f.severity, text: f.text })),
          },
          score: score && {
            fit: score.fit,
            pay: score.pay,
            priority: score.priority,
            tier: score.tier,
            rule_scores: { fit: score.fitRules, pay: score.payRules },
            adjustments: { fit: score.fitAdjust, pay: score.payAdjust },
            reason: score.reason,
            points: score.breakdown,
            best_offer: score.bestOffer,
          },
          drafts: written.map((d) => ({
            channel: d.channel,
            version: d.variant,
            status: d.status,
            subject: d.subject,
            angle: d.angle,
            reject_reason: d.rejectReason,
          })),
          timeline: events.map((e) => ({
            at: e.createdAt,
            from: e.fromStage,
            to: e.toStage,
            by: e.actor,
            note: e.note,
          })),
        },
        leads: [id],
      };
    },
  ),
  list_drafts: tool(
    `Outreach drafts by status, newest first, up to ${ROWS}, with the total. pending = waiting for the operator's review.`,
    z.object({
      status: z.enum(DRAFT_STATUSES),
      channel: z.enum(CHANNELS).optional(),
      limit: z.number().int().min(1).max(ROWS).optional(),
    }),
    async (db, i) => {
      const where = and(eq(drafts.status, i.status), i.channel ? eq(drafts.channel, i.channel) : undefined);
      const [rows, total] = await Promise.all([
        db
          .select({
            leadId: drafts.companyId,
            lead: companies.name,
            tier: companies.tier,
            channel: drafts.channel,
            version: drafts.variant,
            subject: drafts.subject,
            angle: drafts.angle,
            reject_reason: drafts.rejectReason,
            created: drafts.createdAt,
          })
          .from(drafts)
          .innerJoin(companies, eq(companies.id, drafts.companyId))
          .where(where)
          .orderBy(desc(drafts.createdAt), drafts.variant)
          .limit(i.limit ?? 20),
        db.$count(drafts, where),
      ]);
      return { data: { total, drafts: rows }, leads: [...new Set(rows.map((r) => r.leadId))] };
    },
  ),
  get_pipeline_counts: tool(
    "How many leads are in each stage and tier, optionally for one niche or city, plus how many leads there are in total.",
    z.object({ niche: z.string().max(120).optional(), city: z.string().max(120).optional() }),
    async (db, i) => {
      // Accent-insensitive on the stored values, in code: there are at most a few hundred distinct ones.
      const rows = await db
        .select({
          stage: companies.stage,
          tier: companies.tier,
          niche: companies.niche,
          city: companies.city,
          n: sql<number>`count(*)::int`,
        })
        .from(companies)
        .groupBy(companies.stage, companies.tier, companies.niche, companies.city);
      const match = (value: string | null, wanted?: string) =>
        !wanted || normalizeText(value).includes(normalizeText(wanted));
      const hit = rows.filter((r) => match(r.niche, i.niche) && match(r.city, i.city));
      const sum = (key: "stage" | "tier" | "niche" | "city") => {
        const out: Record<string, number> = {};
        for (const r of hit) out[r[key] ?? "none"] = (out[r[key] ?? "none"] ?? 0) + r.n;
        return Object.fromEntries(
          Object.entries(out)
            .sort((a, b) => b[1] - a[1])
            .slice(0, ROWS),
        );
      };
      return {
        data: {
          total: hit.reduce((n, r) => n + r.n, 0),
          by_stage: sum("stage"),
          by_tier: sum("tier"),
          by_niche: sum("niche"),
          by_city: sum("city"),
        },
        leads: [],
      };
    },
  ),
};

/** Validate and run one tool call. Problems go back to the model as an error result. */
export async function runTool(db: DbOrTx, name: string, input: unknown) {
  const t = Object.hasOwn(ASSISTANT_TOOLS, name) ? ASSISTANT_TOOLS[name] : undefined;
  if (!t) return { content: `Unknown tool ${name}`, isError: true, leads: [] };
  const parsed = t.schema.strict().safeParse(input);
  if (!parsed.success) {
    return {
      content: `Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      isError: true,
      leads: [],
    };
  }
  const { data, leads } = await t.run(db, parsed.data as never);
  return { content: asData(name, data), isError: false, leads };
}

const TOOL_DEFS: Anthropic.Tool[] = Object.entries(ASSISTANT_TOOLS).map(([name, t]) => {
  const { $schema: _drop, ...schema } = z.toJSONSchema(t.schema, { io: "input" });
  return { name, description: t.description, input_schema: schema as Anthropic.Tool.InputSchema };
});

export type AskResult = { ok: true; chatId: string } | { ok: false; error: string; chatId: string | null };

/** Answer one question. Earlier turns go in as plain text; tool results are not replayed. */
export async function ask(
  rt: Runtime,
  input: { question: string; chatId: string | null; leadId: string | null },
): Promise<AskResult> {
  const { config } = rt.settings;
  let history: { role: "user" | "assistant"; text: string }[] = [];
  let chatId = input.chatId;
  if (chatId) {
    const chat = await getChat(rt.db, chatId);
    if (!chat) return { ok: false, error: "This chat no longer exists.", chatId: null };
    history = chat.messages.slice(-12);
  }

  const messages: Anthropic.MessageParam[] = history.map((m) => ({ role: m.role, content: m.text }));
  // A window can open on an answer; the API wants a question first.
  while (messages[0]?.role === "assistant") messages.shift();
  const today = rt.now().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "full" });
  const context = [`Today is ${today}.`];
  if (input.leadId) context.push(`The operator is on the page of the lead with id ${input.leadId}.`);
  messages.push({ role: "user", content: `${input.question}\n\n(${context.join(" ")})` });

  const leads = new Set<string>(input.leadId ? [input.leadId] : []);
  const used: string[] = [];
  let answer = "";
  try {
    for (let round = 0; ; round++) {
      const lastRound = round >= config.assistant.maxToolRounds;
      const msg = await callClaude(
        rt,
        { purpose: "assistant", model: config.models.assistant },
        {
          max_tokens: 8000,
          system: [{ type: "text", text: rt.prompts.assistant, cache_control: { type: "ephemeral" } }],
          tools: TOOL_DEFS,
          tool_choice: { type: lastRound ? "none" : "auto" },
          output_config: { effort: "low" },
          messages,
        },
      );
      const calls = msg.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
      if (msg.stop_reason !== "tool_use" || !calls.length) {
        answer = msg.stop_reason === "end_turn" ? textOf(msg) : "";
        break;
      }
      messages.push({ role: "assistant", content: msg.content });
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const c of calls) {
        const r = await runTool(rt.db, c.name, c.input);
        used.push(c.name);
        for (const id of r.leads) leads.add(id);
        results.push({ type: "tool_result", tool_use_id: c.id, content: r.content, is_error: r.isError });
      }
      messages.push({ role: "user", content: results });
    }
  } catch (err) {
    if (err instanceof LlmOffError) return { ok: false, error: "Set ANTHROPIC_API_KEY to use the assistant.", chatId };
    if (err instanceof LlmBudgetError) return { ok: false, error: `${err.message}. It resets tomorrow.`, chatId };
    throw err;
  }
  if (!answer) return { ok: false, error: "The assistant could not finish this answer. Try rephrasing it.", chatId };

  chatId = await rt.db.transaction(async (tx) => {
    let id = chatId;
    const now = rt.now();
    if (id) {
      const [alive] = await tx
        .update(assistantChats)
        .set({ updatedAt: now })
        .where(eq(assistantChats.id, id))
        .returning({ id: assistantChats.id });
      if (!alive) id = null;
    }
    if (!id) {
      const [chat] = await tx
        .insert(assistantChats)
        .values({ title: input.question.slice(0, 80) })
        .returning({ id: assistantChats.id });
      id = chat?.id as string;
    }
    await tx.insert(assistantMessages).values([
      { chatId: id, role: "user", text: input.question, leadIds: input.leadId ? [input.leadId] : [], createdAt: now },
      {
        chatId: id,
        role: "assistant",
        text: answer,
        leadIds: [...leads],
        tools: used,
        createdAt: new Date(now.getTime() + 1),
      },
    ]);
    return id;
  });
  return { ok: true, chatId };
}

export async function getChat(db: DbOrTx, id: string) {
  const [chat] = await db.select().from(assistantChats).where(eq(assistantChats.id, id));
  if (!chat) return null;
  const rows = await db
    .select()
    .from(assistantMessages)
    .where(eq(assistantMessages.chatId, id))
    .orderBy(asc(assistantMessages.createdAt));
  return { chat, messages: rows };
}

export const listChats = (db: DbOrTx) =>
  db.select().from(assistantChats).orderBy(desc(assistantChats.updatedAt)).limit(20);

export async function deleteChat(db: DbOrTx, id: string) {
  await db.delete(assistantChats).where(eq(assistantChats.id, id));
}
