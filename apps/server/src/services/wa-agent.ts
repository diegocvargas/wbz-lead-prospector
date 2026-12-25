import type Anthropic from "@anthropic-ai/sdk";
import {
  BOT_STAGES,
  checkReply,
  isQualified,
  type Qualification,
  qualificationSchema,
  SERVICE_INTERESTS,
  slotLabel,
  type WaContent,
} from "@wbz/core";
import { companies, conversations, messages, qualifications, stageEvents, waMessages } from "@wbz/db";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { z } from "zod";
import { logError } from "../lib/log.ts";
import { markReadAndTyping } from "../lib/whatsapp.ts";
import { latestAudit } from "./audit.ts";
import { bookingBlockers } from "./calendar.ts";
import { availableSlots, bookCall, cancelCall, nextCall } from "./calls.ts";
import { fixedText, handOff, optOutWithGoodbye, transcript } from "./conversations.ts";
import { DeferJobError, dispatch } from "./jobs.ts";
import { asData, callClaude, LlmBudgetError, LlmOffError, LlmOutputError, sellerBlock, textOf } from "./llm.ts";
import { queueNotice } from "./notify.ts";
import type { Runtime } from "./runtime.ts";
import {
  botBlockers,
  type Conversation,
  queueWaMessage,
  releaseLease,
  takeLease,
  type WaMessage,
  whatsappBlockers,
} from "./wa-outbox.ts";

/**
 * The WhatsApp qualifier (prompts/whatsapp-agent.md). It answers people who
 * wrote first. Every tool works on the lead of this conversation, chosen here
 * and never by the model, so a message can't make it read or change another.
 */

type Company = typeof companies.$inferSelect;

/** Longer than the slowest run: a few Claude calls and a calendar. */
const LEASE_MS = 5 * 60_000;

interface Turn {
  rt: Runtime;
  conv: Conversation;
  company: Company;
  /** Messages to send, in order. The last one is the reply. */
  out: WaContent[];
  replied: boolean;
  optOut: boolean;
  /** Set when this run handed the thread over, so its own reply may still go. */
  handedOff: boolean;
}

interface ToolResult {
  data: unknown;
  isError?: boolean;
}

interface Tool<S extends z.ZodObject = z.ZodObject> {
  description: string;
  schema: S;
  run: (t: Turn, input: z.infer<S>) => Promise<ToolResult>;
}
const tool = <S extends z.ZodObject>(description: string, schema: S, run: Tool<S>["run"]): Tool => ({
  description,
  schema,
  run: run as unknown as Tool["run"],
});
const refuse = (error: string): ToolResult => ({ data: { error }, isError: true });

export const AGENT_TOOLS: Record<string, Tool> = {
  update_qualification: tool(
    "Save what the lead just told you. Send only the fields you learned now. Call it after each new piece of information.",
    qualificationSchema,
    async (t, input) => {
      if (!Object.keys(input).length) return refuse("Send at least one field");
      return { data: await saveQualification(t, input) };
    },
  ),
  get_available_slots: tool(
    "Free times for the call, already spread over a few days. Offer 2 or 3 as choices, using `label` as the title and `slot` as the value.",
    z.object({
      from_date: z.iso.date().optional().describe("Only from this day on, YYYY-MM-DD"),
      period: z.enum(["morning", "afternoon"]).optional(),
    }),
    async (t, input) => {
      const slots = await availableSlots(t.rt, input);
      if (!slots) return refuse("Booking is not available. Ask which days and times suit them, then hand off.");
      return { data: slots.length ? { slots } : { slots, note: "Nothing free in this range. Try a wider one." } };
    },
  ),
  book_call: tool(
    "Book the call at a time the lead chose, or move the one already booked to a new time. `slot` is a value from get_available_slots or from a tapped choice.",
    z.object({
      slot: z.iso.datetime({ offset: true }),
      email: z.email().max(254).optional().describe("Only if the lead gave one, for the calendar invitation"),
    }),
    async (t, input) => {
      const r = await bookCall(t.rt, {
        company: t.company,
        conversationId: t.conv.id,
        slot: input.slot,
        name: t.conv.profileName ?? t.company.name,
        email: input.email ?? null,
      });
      if (!r.ok) return refuse(r.error);
      return {
        data: { booked: slotLabel(r.call.startsAt), moved: r.moved, meeting_link: r.call.meetingUrl, reminders: true },
      };
    },
  ),
  cancel_call: tool(
    "Cancel the lead's upcoming call. Only when they clearly ask to cancel. To change the time, use book_call instead.",
    z.object({}),
    async (t) => {
      const call = await nextCall(t.rt.db, t.company.id, t.rt.now());
      if (!call) return refuse("There is no upcoming call");
      const r = await cancelCall(t.rt, call.id, "system");
      return r.ok ? { data: { cancelled: slotLabel(call.startsAt) } } : refuse(r.error);
    },
  ),
  send_portfolio_item: tool(
    "Send one real case of this service as its own message, before your reply. Don't describe the case yourself.",
    z.object({ service: z.enum(SERVICE_INTERESTS) }),
    async (t, { service }) => {
      const sent = await sentTexts(t);
      const item = t.rt.settings.config.portfolio.find((p) => p.service === service && !sent.includes(p.url));
      if (!item) return refuse("There is no other case for this service. Say it can be shown in the call.");
      const text = [item.title, item.description, item.url].filter(Boolean).join("\n");
      t.out.push({ type: "text", text });
      return { data: { sent: item.title } };
    },
  ),
  handoff_to_human: tool(
    "Pass the conversation to the operator. You stop answering after your next reply, so use that reply to say who will answer.",
    z.object({ reason: z.string().trim().min(3).max(300).describe("For the operator, in Portuguese") }),
    async (t, { reason }) => {
      const jobId = await handOff(t.rt.db, t.rt, t.conv, reason);
      await dispatch(t.rt.queue, [jobId]);
      t.handedOff = true;
      return { data: { ok: true } };
    },
  ),
  mark_opt_out: tool(
    "The person doesn't want to be contacted any more. Permanent. A goodbye is sent for you, so don't write one.",
    z.object({}),
    async (t) => {
      t.optOut = true;
      return { data: { ok: true } };
    },
  ),
  reply: tool(
    "Send your message and end your turn. Call it alone, after you have the results of the other tools.",
    z.object({
      text: z.string(),
      choices: z
        .array(z.object({ title: z.string(), value: z.string().min(1) }))
        .optional()
        .describe("Buttons under the message. Up to 3 with titles of up to 20 characters, or a list of up to 10 (24)."),
    }),
    async (t, input) => {
      const choices = input.choices ?? [];
      const text = input.text.trim();
      const problems = checkReply({ text, choices }, await allowedHosts(t));
      if (text.includes(OFFERED)) problems.push("buttons go in `choices`, not in the text");
      if (problems.length) return refuse(`Not sent: ${problems.join("; ")}. Fix it and call reply again.`);
      t.out.push(choices.length ? { type: "choices", text, choices } : { type: "text", text });
      t.replied = true;
      return { data: { ok: true } };
    },
  ),
};

const TOOL_DEFS: Anthropic.Tool[] = Object.entries(AGENT_TOOLS).map(([name, t]) => {
  const { $schema: _drop, ...schema } = z.toJSONSchema(t.schema, { io: "input" });
  return { name, description: t.description, input_schema: schema as Anthropic.Tool.InputSchema };
});

/** Tools whose answer can't change the reply, so both may come in one turn. */
const WITH_REPLY = ["update_qualification", "reply"];

async function runTool(t: Turn, name: string, input: unknown, siblings: string[]): Promise<ToolResult> {
  const def = Object.hasOwn(AGENT_TOOLS, name) ? AGENT_TOOLS[name] : undefined;
  if (!def) return refuse(`Unknown tool ${name}`);
  if (name === "reply" && siblings.some((s) => !WITH_REPLY.includes(s))) {
    return refuse("Not sent: read the results of the other tools first, then call reply.");
  }
  const parsed = def.schema.strict().safeParse(input);
  if (!parsed.success) {
    return refuse(parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "));
  }
  try {
    return await def.run(t, parsed.data);
  } catch (err) {
    if (name !== "book_call" && name !== "get_available_slots") throw err;
    logError(err, { step: name });
    // The calendar is down. The conversation goes on without it.
    return refuse("The calendar did not answer. Ask which times suit them and hand off to the operator.");
  }
}

async function saveQualification(t: Turn, input: z.infer<typeof qualificationSchema>) {
  const { rt, company, conv } = t;
  const set = {
    ...(input.main_pain ? { mainPain: input.main_pain } : {}),
    ...(input.service_interest ? { serviceInterest: input.service_interest } : {}),
    ...(input.timeline ? { timeline: input.timeline } : {}),
    ...(input.decision_maker == null ? {} : { decisionMaker: input.decision_maker }),
    ...(input.budget_range ? { budgetRange: input.budget_range } : {}),
  };
  const { q, qualified, jobId } = await rt.db.transaction(async (tx) => {
    const [c] = await tx.select().from(companies).where(eq(companies.id, company.id)).for("update");
    const [row] = await tx
      .insert(qualifications)
      .values({ companyId: company.id, ...set })
      .onConflictDoUpdate({ target: qualifications.companyId, set: { ...set, updatedAt: rt.now() } })
      .returning();
    const q = row as Qualification;
    const qualified = isQualified(q);
    const moves = qualified && c?.stage === "replied";
    // Touching the lead is also what tells the CRM that there is something new (ADR-0009).
    await tx
      .update(companies)
      .set({ updatedAt: rt.now(), ...(moves ? { stage: "qualified" as const } : {}) })
      .where(eq(companies.id, company.id));
    if (!moves) return { q, qualified, jobId: null };
    await tx.insert(stageEvents).values({
      companyId: company.id,
      fromStage: "replied",
      toStage: "qualified",
      actor: "system",
      note: "qualified on WhatsApp",
    });
    const jobId = await queueNotice(tx, rt, "qualified", company.id, {
      companyId: company.id,
      conversationId: conv.id,
      ...(q.mainPain ? { detail: q.mainPain } : {}),
    });
    return { q, qualified, jobId };
  });
  await dispatch(rt.queue, [jobId]);
  const missing = [
    !q.mainPain && "main_pain",
    !q.serviceInterest && "service_interest",
    !q.timeline && "timeline",
    q.decisionMaker == null && "decision_maker",
    !q.budgetRange && "budget_range",
  ].filter(Boolean);
  return { saved: true, qualified, still_unknown: missing };
}

async function sentTexts(t: Turn): Promise<string> {
  const rows = await t.rt.db
    .select({ text: waMessages.text })
    .from(waMessages)
    .where(and(eq(waMessages.conversationId, t.conv.id), eq(waMessages.author, "bot")));
  return [...rows.map((r) => r.text), ...t.out.map((o) => o.text)].join("\n");
}

const hostOf = (url: string | null | undefined) =>
  url && URL.canParse(url) ? new URL(url).hostname.replace(/^www\./, "").toLowerCase() : null;

/** Links the bot may write: the studio's site, its cases, the lead's own site and the meeting link. */
async function allowedHosts(t: Turn): Promise<string[]> {
  const { config } = t.rt.settings;
  const call = await nextCall(t.rt.db, t.company.id, t.rt.now());
  return [
    config.brand.websiteUrl,
    ...config.portfolio.map((p) => p.url),
    t.company.websiteUrl,
    call?.meetingUrl,
  ].flatMap((u) => hostOf(u) ?? []);
}

/** What the agent knows before the first word. Changes every turn, so it stays out of the cached prompt. */
async function leadContext(t: Turn): Promise<string> {
  const { rt, company } = t;
  const now = rt.now();
  const [audit, [q], call, [sent]] = await Promise.all([
    latestAudit(rt.db, company.id),
    rt.db.select().from(qualifications).where(eq(qualifications.companyId, company.id)),
    nextCall(rt.db, company.id, now),
    rt.db
      .select({ channel: messages.channel, body: messages.body })
      .from(messages)
      .where(and(eq(messages.companyId, company.id), eq(messages.status, "sent")))
      .orderBy(desc(messages.sentAt))
      .limit(1),
  ]);
  const services = [...new Set(rt.settings.config.portfolio.map((p) => p.service))];
  const today = now.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "full", timeStyle: "short" });
  return [
    "LEAD CONTEXT",
    `Now: ${today} (horário de Brasília).`,
    `Booking: ${bookingBlockers(rt).length ? "off. Ask which times suit them and hand off." : "on."}`,
    `Cases to show with send_portfolio_item: ${services.join(", ") || "none"}.`,
    asData("lead", {
      business: company.name,
      name_on_whatsapp: t.conv.profileName,
      wrote_first_without_our_message: !sent,
      city: company.city,
      niche: company.niche,
      site: company.domain,
      audit_findings: (audit?.findings ?? []).slice(0, 5).map((f) => f.text),
      our_last_message: sent && { channel: sent.channel, text: sent.body.slice(0, 1000) },
      known_so_far: q && {
        main_pain: q.mainPain,
        service_interest: q.serviceInterest,
        timeline: q.timeline,
        decision_maker: q.decisionMaker,
        budget_range: q.budgetRange,
      },
      booked_call: call && { when: slotLabel(call.startsAt), meeting_link: call.meetingUrl },
    }),
  ].join("\n");
}

const OFFERED = "(botões:";

/** The thread as model turns. What the lead said since the bot's last reply always comes last. */
export function toTurns(rows: WaMessage[]): Anthropic.MessageParam[] {
  const seqOf = new Map(rows.map((r) => [r.id, r.seq]));
  const answered = Math.max(0, ...rows.map((r) => (r.replyTo && seqOf.get(r.replyTo)) || 0));
  const shown = rows.filter((r) => r.author === "lead" || !["cancelled", "failed"].includes(r.status));
  // A message that arrived while the bot was writing sits before that reply, but is still unanswered.
  const open = (r: WaMessage) => r.author === "lead" && r.seq > answered;
  const ordered = [...shown.filter((r) => !open(r)), ...shown.filter(open)];
  const turns = ordered.map((r): Anthropic.MessageParam => {
    if (r.author !== "lead") {
      // So "a primeira" means something. The values are left out: a time is looked up again before it is booked.
      const offered = r.content?.type === "choices" ? r.content.choices.map((c) => c.title).join(" | ") : "";
      return { role: "assistant", content: offered ? `${r.text}\n${OFFERED} ${offered})` : r.text };
    }
    return { role: "user", content: r.tapped ? `${r.text}\n[tapped a choice, value: ${r.tapped}]` : r.text };
  });
  while (turns[0]?.role === "assistant") turns.shift();
  return turns;
}

/** One turn of the conversation: calls Claude and its tools until there is a reply. */
async function think(t: Turn): Promise<void> {
  const { rt, conv, company } = t;
  const cfg = rt.settings.config;
  const turns = toTurns(await transcript(rt.db, conv.id, cfg.whatsapp.historyMessages));
  const system: Anthropic.TextBlockParam[] = [
    {
      type: "text",
      text: `${rt.prompts.whatsapp}\n\n${sellerBlock(rt)}`,
      cache_control: { type: "ephemeral" },
    },
    { type: "text", text: await leadContext(t) },
  ];
  for (let round = 0; round <= cfg.whatsapp.maxToolRounds; round++) {
    const last = round === cfg.whatsapp.maxToolRounds;
    const msg = await callClaude(
      rt,
      { purpose: "whatsapp", model: cfg.models.agent, companyId: company.id },
      {
        max_tokens: 4000,
        system,
        tools: TOOL_DEFS,
        tool_choice: { type: last ? "none" : "auto" },
        output_config: { effort: "low" },
        messages: turns,
      },
    );
    const calls = msg.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
    if (msg.stop_reason === "tool_use" && calls.length) {
      turns.push({ role: "assistant", content: msg.content });
      const results: Anthropic.ToolResultBlockParam[] = [];
      const names = calls.map((c) => c.name);
      for (const c of calls) {
        const r: ToolResult = t.replied ? refuse("You already replied") : await runTool(t, c.name, c.input, names);
        results.push({
          type: "tool_result",
          tool_use_id: c.id,
          content: JSON.stringify(r.data),
          is_error: r.isError ?? false,
        });
      }
      if (t.replied || t.optOut) return;
      turns.push({ role: "user", content: results });
      continue;
    }
    if (msg.stop_reason !== "end_turn") throw new LlmOutputError(`stopped with ${msg.stop_reason}`);
    // It wrote plain text instead of calling reply: the same rules apply.
    const r = await runTool(t, "reply", { text: textOf(msg) }, ["reply"]);
    if (!r.isError) return;
    turns.push({ role: "assistant", content: msg.content.length ? msg.content : "…" });
    turns.push({ role: "user", content: `[system] ${(r.data as { error: string }).error}` });
  }
  throw new LlmOutputError("no valid reply after every round");
}

/** Job: answer what the lead wrote. */
export async function runWaReply(
  rt: Runtime,
  payload: Record<string, unknown>,
  job: { attempts: number; maxAttempts: number },
) {
  const conversationId = String(payload.conversationId);
  const messageId = String(payload.messageId);
  const cfg = rt.settings.config.whatsapp;
  const now = rt.now();

  if (!(await stillToAnswer(rt, conversationId, messageId))) return;
  if (!(await takeLease(rt, conversationId, "agentLease", LEASE_MS))) {
    throw new DeferJobError(new Date(now.getTime() + 10_000), "the bot is already writing in this conversation");
  }
  try {
    // Read again: another run may have finished between the check and the lease.
    const ready = await stillToAnswer(rt, conversationId, messageId);
    if (!ready) return;
    const { conv, company, inbound } = ready;
    const giveUp = (reason: string, say = true) => handOffWithNote(rt, conv, inbound.id, reason, say);

    if (!BOT_STAGES.includes(company.stage)) return await giveUp(`the lead is at "${company.stage}"`, false);
    const [blocker] = botBlockers(rt);
    if (blocker) return await giveUp(`the bot is off: ${blocker}`);
    if (now.getTime() - inbound.createdAt.getTime() > cfg.maxReplyAgeMinutes * 60_000) {
      return await giveUp("the message arrived too late for the bot to answer", false);
    }
    const today = await rt.db.$count(
      waMessages,
      and(
        eq(waMessages.conversationId, conv.id),
        eq(waMessages.author, "bot"),
        gte(waMessages.createdAt, new Date(now.getTime() - 86_400_000)),
      ),
    );
    if (today >= cfg.maxBotMessagesPerDay) return await giveUp("the bot reached its daily limit in this conversation");

    if (inbound.waMessageId) await markReadAndTyping(rt, inbound.waMessageId);
    const t: Turn = { rt, conv, company, out: [], replied: false, optOut: false, handedOff: false };
    try {
      await think(t);
    } catch (err) {
      const reason =
        err instanceof LlmBudgetError
          ? "the bot's Claude budget for today is used up"
          : err instanceof LlmOffError || err instanceof LlmOutputError || job.attempts >= job.maxAttempts
            ? "the bot could not write a good answer"
            : null;
      if (!reason) throw err; // retried with backoff
      return await giveUp(reason);
    }
    await finish(t, inbound);
  } finally {
    await releaseLease(rt, conversationId, "agentLease");
  }
}

/** The conversation, if this message still needs the bot: nobody answered, took over, or wrote after it. */
async function stillToAnswer(rt: Runtime, conversationId: string, messageId: string) {
  const [row] = await rt.db
    .select({ conv: conversations, company: companies })
    .from(conversations)
    .innerJoin(companies, eq(companies.id, conversations.companyId))
    .where(eq(conversations.id, conversationId));
  if (row?.conv.mode !== "bot" || row.company.stage === "opted_out") return null;
  const [inbound] = await rt.db.select().from(waMessages).where(eq(waMessages.id, messageId));
  if (!inbound) return null;
  const [other] = await rt.db
    .select({ id: waMessages.id })
    .from(waMessages)
    .where(
      and(
        eq(waMessages.conversationId, conversationId),
        // Its own reply, or a newer message whose job answers both.
        sql`(${waMessages.replyTo} = ${messageId} or (${waMessages.author} = 'lead' and ${waMessages.seq} > ${inbound.seq}))`,
      ),
    )
    .limit(1);
  return other ? null : { ...row, inbound };
}

/** Save the reply and queue it, unless the operator or an opt-out got there first. */
async function finish(t: Turn, inbound: WaMessage) {
  const { rt, conv } = t;
  const jobIds = await rt.db.transaction(async (tx) => {
    const [company] = await tx.select().from(companies).where(eq(companies.id, conv.companyId)).for("update");
    const [current] = await tx.select().from(conversations).where(eq(conversations.id, conv.id)).for("update");
    if (!current || !company || company.stage === "opted_out") return [];
    if (t.optOut) return optOutWithGoodbye(tx, rt, current, inbound.id);
    if (current.mode === "human" && !t.handedOff) return [];
    const ids: (string | null)[] = [];
    for (const content of t.out) {
      ids.push(await queueWaMessage(tx, rt, conv.id, { author: "bot", content, replyTo: inbound.id }));
    }
    return ids;
  });
  await dispatch(rt.queue, jobIds, { urgent: true });
}

/** The bot can't go on: tell the operator, and tell the lead that a person will answer. */
async function handOffWithNote(rt: Runtime, conv: Conversation, replyTo: string, reason: string, say: boolean) {
  const jobIds = await rt.db.transaction(async (tx) => {
    const ids = [await handOff(tx, rt, conv, reason)];
    if (say && !whatsappBlockers(rt).length) {
      const text = fixedText(rt, rt.settings.config.whatsapp.handoffReply);
      ids.push(await queueWaMessage(tx, rt, conv.id, { author: "bot", content: { type: "text", text }, replyTo }));
    }
    return ids;
  });
  await dispatch(rt.queue, jobIds, { urgent: true });
}
