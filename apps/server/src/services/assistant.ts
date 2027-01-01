import type Anthropic from "@anthropic-ai/sdk";
import {
  type AssistantProposal,
  CHANNELS,
  DRAFT_STATUSES,
  maskContacts,
  normalizeText,
  PLATFORMS,
  STAGES,
  TIERS,
} from "@wbz/core";
import {
  assistantChats,
  assistantMessages,
  calls,
  companies,
  type DbOrTx,
  drafts,
  qualifications,
  stageEvents,
} from "@wbz/db";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { latestAudit } from "./audit.ts";
import { logAction } from "./audit-log.ts";
import { leadConversations, transcript } from "./conversations.ts";
import { type ActionResult, regenerateDraft } from "./drafts.ts";
import { addNote, changeStage, getGroup, listLeads } from "./leads.ts";
import { asData, callClaude, LlmBudgetError, LlmOffError, llmSpentToday, textOf } from "./llm.ts";
import { metricsReport, type Rate, SMALL_SAMPLE } from "./metrics.ts";
import { progressReport } from "./progress.ts";
import type { Runtime } from "./runtime.ts";
import { latestScore } from "./scoring.ts";
import { todayData } from "./today.ts";
import { usageReport } from "./usage.ts";

/**
 * Dashboard assistant (docs/assistant.md, step 2). The model picks from typed
 * tools; there is no free-form query, and no tool that writes: the propose_*
 * ones only return a proposal, which the operator confirms with a button. Emails and
 * phones are never in a result, so they never reach the model.
 */

const ROWS = 50;
const TRANSCRIPT_ROWS = 60;

interface Tool {
  description: string;
  schema: z.ZodObject;
  /** Returns the data plus the leads it is about. */
  run: (db: DbOrTx, input: never, rt: Runtime) => Promise<ToolOutput>;
}
interface ToolOutput {
  data: unknown;
  leads: string[];
  proposal?: AssistantProposal;
}
const tool = <S extends z.ZodObject>(
  description: string,
  schema: S,
  run: (db: DbOrTx, input: z.infer<S>, rt: Runtime) => Promise<ToolOutput>,
): Tool => ({ description, schema, run: run as Tool["run"] });

const cents = (usd: number) => Math.round(usd * 10_000) / 10_000;
const percent = (part: number, whole: number) => (whole ? Math.round((part / whole) * 1000) / 10 : null);

const PROPOSED =
  "Shown to the operator as a button. Nothing changes until they press it: say so, don't say it is done.";
/** An opt-out is permanent, so it is never one click away in a chat. */
const PROPOSABLE_STAGES = STAGES.filter((s) => s !== "opted_out");

async function leadOf(db: DbOrTx, id: string) {
  const [c] = await db
    .select({ id: companies.id, name: companies.name, stage: companies.stage })
    .from(companies)
    .where(eq(companies.id, id));
  return c;
}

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
            id: d.id,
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
            id: drafts.id,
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
  get_metrics: tool(
    "Results of the outreach for leads first contacted in the period: funnel, reply rates (by niche, channel, version A/B, first message or follow-up), calls booked per week, cost per qualified lead and per campaign.",
    z.object({ days: z.enum(["30", "90", "180", "all"]).optional().describe("Default 90") }),
    async (_db, i, rt) => {
      const r = await metricsReport(rt, rt.now(), i.days ?? "90");
      const rate = (rows: Rate[], unit: string) =>
        rows.slice(0, ROWS).map((x) => ({
          name: x.key,
          [unit]: x.sent,
          replied: x.replied,
          reply_rate_pct: percent(x.replied, x.sent),
          ...(x.sent < SMALL_SAMPLE ? { small_sample: true } : {}),
        }));
      return {
        data: {
          period_days: r.range,
          messages_sent: r.messages,
          bounced: r.bounced,
          asked_to_stop: r.optedOut,
          funnel: Object.fromEntries(r.funnel.map((f) => [f.stage, f.leads])),
          reply_rate_pct: percent(r.funnel[1]?.leads ?? 0, r.funnel[0]?.leads ?? 0),
          by_niche: rate(r.byNiche, "leads"),
          by_channel: rate(r.byChannel, "messages"),
          by_version: rate(r.byVariant, "messages"),
          by_step: rate(r.byStep, "messages"),
          calls_booked_per_week: r.weeks,
          qualified: r.qualified,
          cost_per_qualified_usd: r.costPerQualified && cents(r.costPerQualified),
          campaigns: r.perCampaign.slice(0, ROWS).map(({ id: _id, usd, ...c }) => ({ ...c, cost_usd: cents(usd) })),
        },
        leads: [],
      };
    },
  ),
  get_progress: tool(
    "The operator's own progress: points, level, this week's points against the goal, missions, streak of active weeks, badges, and what each result or habit is worth.",
    z.object({}),
    async (_db, _i, rt) => {
      const p = await progressReport(rt);
      if (!p) return { data: { note: "Gamification is turned off in APP_CONFIG" }, leads: [] };
      const { outcomes, habits } = rt.settings.config.gamification;
      return {
        data: {
          points: p.points,
          level: { number: p.level.number, name: p.level.name },
          next_level: p.level.next && { name: p.level.next.name, points_missing: p.level.next.points - p.points },
          this_week: p.week,
          streak_weeks: p.streak,
          badges_earned: p.badges.filter((b) => b.earnedAt).map((b) => b.name),
          badges_next: p.badges
            .filter((b) => !b.earnedAt)
            .map((b) => ({ name: b.name, how: b.description, done: b.done, of: b.target })),
          points_for_results: outcomes,
          points_for_habits: habits,
        },
        leads: [],
      };
    },
  ),
  get_costs: tool(
    "What was spent: Claude today against its daily caps, and Claude (by use), Google Places and WhatsApp over the last 30 days, in US dollars. For cost per lead use get_metrics.",
    z.object({}),
    async (db, _i, rt) => {
      const now = rt.now();
      const { llm, whatsapp } = rt.settings.config;
      const [usage, metrics, agent] = await Promise.all([
        usageReport(db, now),
        metricsReport(rt, now, "30"),
        llmSpentToday(db, now, "whatsapp"),
      ]);
      return {
        data: {
          claude_today: { usd: cents(await llmSpentToday(db, now)), cap_usd: llm.dailyBudgetUsd },
          whatsapp_agent_today: { usd: cents(agent), cap_usd: llm.agentDailyBudgetUsd },
          last_30_days: {
            claude_usd: cents(usage.month),
            claude_by_use: usage.byPurpose.map((x) => ({ use: x.purpose, calls: x.calls, usd: cents(x.usd) })),
            google_places_usd: cents(metrics.cost.places),
            whatsapp_usd: cents(usage.whatsappMessages * whatsapp.messageCostUsd),
            whatsapp_messages: usage.whatsappMessages,
          },
          campaigns_since_start: usage.perCampaign.map((c) => ({
            name: c.name,
            claude_usd: cents(c.llmUsed),
            claude_cap_usd: c.llmCap,
            places_requests: c.placesUsed,
            places_request_cap: c.placesCap,
          })),
        },
        leads: [],
      };
    },
  ),
  get_today: tool(
    "What is waiting for the operator now: calls today, conversations to answer, replies, drafts to review, messages to send by hand, new tier A leads and problems. Use it for 'what should I do today?'.",
    z.object({}),
    async (_db, _i, rt) => {
      const d = await todayData(rt);
      return {
        data: {
          calls_today: d.todaysCalls.map((c) => ({ at: c.call.startsAt, lead: c.name, status: c.call.status })),
          whatsapp_waiting_for_operator: d.waiting.length,
          replies_this_week: d.replies.map((r) => ({ lead: r.name, at: r.at, how: r.note })),
          drafts_to_review: d.pendingDrafts,
          messages_to_send_by_hand: d.byHand,
          top_leads: d.topLeads.map((l) => ({ name: l.name, city: l.city, priority: l.priority, stage: l.stage })),
          emails: { waiting_to_go: d.queued, sent_today: d.sentToday, daily_cap: d.dailyCap, failed: d.failed },
          leads_without_score: d.unscored,
          leads_without_draft: d.undrafted,
          stopped_jobs: d.dead,
          campaigns_out_of_budget: d.overBudget.map((c) => c.name),
          off: [...d.draftingBlockers, ...d.sendingBlockers],
        },
        leads: [...new Set([...d.replies.map((r) => r.id), ...d.topLeads.map((l) => l.id)])],
      };
    },
  ),
  summarize_conversation: tool(
    `The WhatsApp conversation with a lead (its last ${TRANSCRIPT_ROWS} messages), what the bot learned and the booked calls, for you to summarize. Phones and emails are hidden.`,
    z.object({ lead_id: z.uuid() }),
    async (db, { lead_id }) => {
      const lead = await leadOf(db, lead_id);
      if (!lead) return { data: { error: "No lead with this id" }, leads: [] };
      const [threads, [q], booked] = await Promise.all([
        leadConversations(db, lead_id),
        db.select().from(qualifications).where(eq(qualifications.companyId, lead_id)),
        db.select().from(calls).where(eq(calls.companyId, lead_id)).orderBy(desc(calls.startsAt)).limit(5),
      ]);
      const thread = threads[0];
      if (!thread) return { data: { lead: lead.name, note: "No WhatsApp conversation yet" }, leads: [lead_id] };
      const rows = await transcript(db, thread.id, TRANSCRIPT_ROWS);
      return {
        data: {
          lead: lead.name,
          answered_by: thread.mode === "bot" ? "bot" : "operator",
          handoff_reason: thread.handoffReason,
          learned: q && {
            main_pain: q.mainPain && maskContacts(q.mainPain),
            service: q.serviceInterest,
            timeline: q.timeline,
            decision_maker: q.decisionMaker,
            budget: q.budgetRange,
          },
          calls: booked.map((c) => ({ at: c.startsAt, status: c.status })),
          messages: rows.map((m) => ({ at: m.createdAt, from: m.author, text: maskContacts(m.text) })),
        },
        leads: [lead_id],
      };
    },
  ),
  propose_stage_change: tool(
    "Suggest moving a lead to another stage. The operator sees a button and decides.",
    z.object({ lead_id: z.uuid(), stage: z.enum(PROPOSABLE_STAGES), note: z.string().trim().max(500).optional() }),
    async (db, { lead_id, stage, note }) => {
      const lead = await leadOf(db, lead_id);
      if (!lead) return { data: { error: "No lead with this id" }, leads: [] };
      if (lead.stage === "opted_out" || lead.stage === stage) {
        return { data: { error: `The lead is at "${lead.stage}", so this can't be proposed` }, leads: [lead_id] };
      }
      return {
        data: { proposed: PROPOSED },
        leads: [lead_id],
        proposal: { kind: "stage", leadId: lead_id, leadName: lead.name, stage, note: note || null, status: "open" },
      };
    },
  ),
  propose_note: tool(
    "Suggest a note for a lead's timeline. The operator sees a button and decides.",
    z.object({ lead_id: z.uuid(), note: z.string().trim().min(1).max(500) }),
    async (db, { lead_id, note }) => {
      const lead = await leadOf(db, lead_id);
      if (!lead) return { data: { error: "No lead with this id" }, leads: [] };
      return {
        data: { proposed: PROPOSED },
        leads: [lead_id],
        proposal: { kind: "note", leadId: lead_id, leadName: lead.name, note, status: "open" },
      };
    },
  ),
  propose_regenerate_draft: tool(
    "Suggest rewriting a pending draft (both versions) with a note for the writer. Take the draft id from list_drafts or get_lead.",
    z.object({ draft_id: z.uuid(), note: z.string().trim().min(3).max(500) }),
    async (db, { draft_id, note }) => {
      const [d] = await db
        .select({ status: drafts.status, leadId: drafts.companyId, leadName: companies.name })
        .from(drafts)
        .innerJoin(companies, eq(companies.id, drafts.companyId))
        .where(eq(drafts.id, draft_id));
      if (!d) return { data: { error: "No draft with this id" }, leads: [] };
      if (d.status !== "pending") return { data: { error: `This draft is already ${d.status}` }, leads: [d.leadId] };
      return {
        data: { proposed: PROPOSED },
        leads: [d.leadId],
        proposal: {
          kind: "regenerate",
          leadId: d.leadId,
          leadName: d.leadName,
          draftId: draft_id,
          note,
          status: "open",
        },
      };
    },
  ),
};

/** Validate and run one tool call. Problems go back to the model as an error result. */
export async function runTool(
  rt: Runtime,
  name: string,
  input: unknown,
): Promise<{ content: string; isError: boolean; leads: string[]; proposal?: AssistantProposal }> {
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
  const { data, leads, proposal } = await t.run(rt.db, parsed.data as never, rt);
  return { content: asData(name, data), isError: false, leads, ...(proposal ? { proposal } : {}) };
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
  /** Receives the answer as it is written. `null` = what came so far was not the answer; start over. */
  onText?: (delta: string | null) => void,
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
  const proposals: AssistantProposal[] = [];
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
        undefined,
        onText,
      );
      const calls = msg.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
      if (msg.stop_reason !== "tool_use" || !calls.length) {
        answer = msg.stop_reason === "end_turn" ? textOf(msg) : "";
        break;
      }
      onText?.(null);
      messages.push({ role: "assistant", content: msg.content });
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const c of calls) {
        const r = await runTool(rt, c.name, c.input);
        used.push(c.name);
        for (const id of r.leads) leads.add(id);
        if (r.proposal && proposals.length < 10) proposals.push(r.proposal);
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
        proposals,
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

/**
 * The operator's answer to a proposal. Confirming runs the same service as the
 * matching button elsewhere. It is claimed first, so a double click acts once.
 */
export async function decideProposal(
  rt: Runtime,
  messageId: string,
  index: number,
  confirm: boolean,
): Promise<ActionResult & { chatId?: string }> {
  const setStatus = (from: AssistantProposal["status"], to: AssistantProposal["status"]) =>
    rt.db.transaction(async (tx) => {
      const [m] = await tx.select().from(assistantMessages).where(eq(assistantMessages.id, messageId)).for("update");
      const p = m?.proposals[index];
      if (!m || p?.status !== from) return null;
      const proposals = m.proposals.map((x, i) => (i === index ? { ...x, status: to } : x));
      await tx.update(assistantMessages).set({ proposals }).where(eq(assistantMessages.id, messageId));
      if (to === "done") {
        await logAction(tx, "assistant.confirm", { type: "lead", id: p.leadId }, { kind: p.kind });
      }
      return { proposal: p, chatId: m.chatId };
    });
  const claimed = await setStatus("open", confirm ? "done" : "dismissed");
  if (!claimed) return { ok: false, status: 409, error: "This suggestion was already decided." };
  if (!confirm) return { ok: true, chatId: claimed.chatId };
  let result: ActionResult;
  try {
    result = await carryOut(rt, claimed.proposal);
  } catch (err) {
    await setStatus("done", "open");
    throw err;
  }
  if (!result.ok) {
    await setStatus("done", "open");
    return result;
  }
  return { ok: true, chatId: claimed.chatId };
}

async function carryOut(rt: Runtime, p: AssistantProposal): Promise<ActionResult> {
  const gone: ActionResult = { ok: false, status: 404, error: "The lead no longer exists." };
  if (p.kind === "regenerate") return regenerateDraft(rt, p.draftId, p.note);
  if (p.kind === "note") return (await addNote(rt.db, p.leadId, p.note)) ? { ok: true } : gone;
  const moved = await changeStage(rt.db, p.leadId, p.stage, p.note, rt.settings.env.SUPPRESSION_SECRET);
  if (moved === "opted_out") return { ok: false, status: 409, error: "This lead opted out. An opt-out is permanent." };
  return moved ? { ok: true } : gone;
}
