import {
  BOT_STAGES,
  CONTACTABLE_STAGES,
  findRefCode,
  isStopWord,
  normalizeText,
  type SuppressionKey,
  type WaIdentity,
  type WaIdentityChange,
  type WaInbound,
  type WaWebhook,
  waIdToE164,
  windowOpen,
} from "@wbz/core";
import {
  companies,
  contacts,
  conversations,
  type DbOrTx,
  drafts,
  fieldSources,
  stageEvents,
  type Tx,
  waMessages,
} from "@wbz/db";
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { logAction } from "./audit-log.ts";
import type { ActionResult } from "./drafts.ts";
import { dispatch, enqueue } from "./jobs.ts";
import { queueNotice } from "./notify.ts";
import type { Runtime } from "./runtime.ts";
import { isSuppressed, onSuppressionList, optOutLead, stopOutreach } from "./suppression.ts";
import { applyStatus, type Conversation, cancelBotQueue, queueWaMessage, whatsappBlockers } from "./wa-outbox.ts";

type Company = typeof companies.$inferSelect;
export type IngestRt = Pick<Runtime, "db" | "settings" | "queue" | "now">;

/** One webhook at a time, so two first messages of one person can't open two threads. */
const INGEST_LOCK = 7_302_031;
const TEN_MINUTES = 600_000;

/** A text of the config, with the operator's name in it. */
export const fixedText = (rt: Pick<Runtime, "settings">, text: string) =>
  text.replaceAll("{operator}", rt.settings.config.brand.operatorName);

/**
 * Store what a verified webhook says and queue the work. No outside calls, so
 * Meta gets its answer at once. If it fails, Meta delivers it again, and the
 * message id makes the repeat a no-op.
 */
export async function ingestWebhook(rt: IngestRt, hook: WaWebhook): Promise<void> {
  for (const e of hook.events) {
    const { jobIds, replyJob } = await rt.db.transaction(async (tx): Promise<Queued> => {
      await tx.execute(sql`select pg_advisory_xact_lock(${INGEST_LOCK})`);
      if (e.kind === "message") return ingestMessage(tx, rt, e);
      await changeIdentity(tx, e);
      return { jobIds: [] };
    });
    await dispatch(rt.queue, jobIds, { urgent: true });
    // A second later than it is due, so the clock never finds it early.
    if (replyJob) await rt.queue.send(replyJob, rt.settings.config.whatsapp.replyDelaySeconds + 1, true);
  }
  const failed: (string | null)[] = [];
  for (const s of hook.statuses) failed.push(await applyStatus(rt, s));
  await dispatch(rt.queue, failed);
}

async function changeIdentity(tx: Tx, e: WaIdentityChange) {
  const [conv] = await tx.select().from(conversations).where(eq(conversations.waUserId, e.previousUserId));
  if (!conv) return;
  const other = await findThreads(tx, e.now);
  // The new identity already has a thread: the next message goes there.
  if (other.some((o) => o.id !== conv.id)) return;
  await tx
    .update(conversations)
    .set({
      ...(e.now.userId ? { waUserId: e.now.userId } : {}),
      ...(e.now.waId ? { waId: e.now.waId, phoneE164: waIdToE164(e.now.waId) } : {}),
    })
    .where(eq(conversations.id, conv.id));
}

const findThreads = (tx: Tx, who: WaIdentity) =>
  tx
    .select()
    .from(conversations)
    .where(
      or(
        who.waId ? eq(conversations.waId, who.waId) : undefined,
        who.userId ? eq(conversations.waUserId, who.userId) : undefined,
      ),
    )
    .orderBy(asc(conversations.createdAt));

interface Queued {
  jobIds: (string | null)[];
  /** Waits a few seconds for the rest of what the person is typing. */
  replyJob?: string | null;
}

async function ingestMessage(tx: Tx, rt: IngestRt, m: WaInbound): Promise<Queued> {
  const secret = rt.settings.env.SUPPRESSION_SECRET;
  const now = rt.now();
  const [seen] = await tx.select({ id: waMessages.id }).from(waMessages).where(eq(waMessages.waMessageId, m.id));
  if (seen) return { jobIds: [] };

  const phone = waIdToE164(m.from.waId);
  const jobIds: (string | null)[] = [];
  let conv = await joinThreads(tx, await findThreads(tx, m.from));
  const byRef = await companyByRef(tx, m.text);

  if (!conv) {
    const keys: SuppressionKey[] = [
      ...(phone ? [{ kind: "phone" as const, value: phone }] : []),
      ...(m.from.userId ? [{ kind: "whatsapp" as const, value: m.from.userId }] : []),
    ];
    const known = byRef ?? (phone ? await companyByPhone(tx, phone) : null);
    if (!known && (await onSuppressionList(tx, keys, secret))) {
      // Opted out and deleted: we keep nothing about this person, not even that they wrote.
      const notice = await queueNotice(tx, rt, "waiting_message", `opted-out:${m.id}`, {
        detail: "Alguém que pediu para não ser contatado escreveu. Nada foi guardado nem respondido.",
      });
      return { jobIds: [notice] };
    }
    const company = known ?? (await createLead(tx, m, phone, now));
    [conv] = await tx
      .insert(conversations)
      .values({
        companyId: company.id,
        waId: m.from.waId,
        waUserId: m.from.userId,
        phoneE164: phone,
        profileName: m.profileName,
        lastInboundAt: m.at,
        lastMessageAt: now,
      })
      .returning();
  }
  if (!conv) throw new Error("the conversation was not created");

  // Someone who writes from another lead's link now talks about that business.
  const companyId = byRef && byRef.stage !== "opted_out" ? byRef.id : conv.companyId;
  [conv] = await tx
    .update(conversations)
    .set({
      companyId,
      waId: conv.waId ?? m.from.waId,
      waUserId: conv.waUserId ?? m.from.userId,
      phoneE164: conv.phoneE164 ?? phone,
      profileName: m.profileName ?? conv.profileName,
      lastInboundAt: conv.lastInboundAt && conv.lastInboundAt > m.at ? conv.lastInboundAt : m.at,
      lastMessageAt: now,
    })
    .where(eq(conversations.id, conv.id))
    .returning();
  if (!conv) throw new Error("the conversation is gone");
  const [row] = await tx
    .insert(waMessages)
    .values({
      conversationId: conv.id,
      author: "lead",
      status: "received",
      text: m.text,
      readable: m.readable,
      tapped: m.tapped,
      waMessageId: m.id,
      createdAt: m.at,
    })
    .returning({ id: waMessages.id });

  const [company] = await tx.select().from(companies).where(eq(companies.id, companyId)).for("update");
  if (!company || !row) throw new Error("the lead is gone");
  const about = { companyId, conversationId: conv.id };
  const waiting = (detail?: string) =>
    queueNotice(tx, rt, "waiting_message", `${conv?.id}:${Math.floor(now.getTime() / TEN_MINUTES)}`, {
      ...about,
      ...(detail ? { detail } : {}),
    });

  // An opt-out is permanent. Writing again reaches the operator, never the bot.
  if (company.stage === "opted_out" || (await isSuppressed(tx, company, secret))) {
    await tx
      .update(conversations)
      .set({ mode: "human", handoffReason: "opted out" })
      .where(eq(conversations.id, conv.id));
    jobIds.push(await waiting("Este contato pediu para não receber mensagens. O bot não respondeu."));
    return { jobIds };
  }

  if (CONTACTABLE_STAGES.includes(company.stage)) {
    await stopOutreach(tx, [companyId], "the lead wrote on WhatsApp");
    await tx.update(companies).set({ stage: "replied" }).where(eq(companies.id, companyId));
    await tx.insert(stageEvents).values({
      companyId,
      fromStage: company.stage,
      toStage: "replied",
      actor: "system",
      note: "wrote on WhatsApp",
    });
    jobIds.push(await queueNotice(tx, rt, "new_reply", conv.id, about));
  }

  if (isStopWord(m.text)) {
    jobIds.push(...(await optOutWithGoodbye(tx, rt, conv, row.id)));
    return { jobIds };
  }
  if (conv.mode === "human") {
    jobIds.push(await waiting());
    return { jobIds };
  }
  const stage = CONTACTABLE_STAGES.includes(company.stage) ? "replied" : company.stage;
  if (!BOT_STAGES.includes(stage)) {
    jobIds.push(await handOff(tx, rt, conv, `the lead is at "${stage}"`));
    return { jobIds };
  }
  const reply = await enqueue(tx, null, {
    kind: "wa_reply",
    key: `wa_reply:${row.id}`,
    payload: { conversationId: conv.id, messageId: row.id },
    delaySeconds: rt.settings.config.whatsapp.replyDelaySeconds,
    maxAttempts: 3,
  });
  return { jobIds, replyJob: reply.id };
}

/** A person first seen by phone and later by user id can have two threads, until a message shows both. */
async function joinThreads(tx: Tx, threads: Conversation[]): Promise<Conversation | undefined> {
  const [keep, ...rest] = threads;
  for (const t of rest) {
    await tx
      .update(waMessages)
      .set({ conversationId: keep?.id as string })
      .where(eq(waMessages.conversationId, t.id));
    await tx.execute(sql`update calls set conversation_id = ${keep?.id} where conversation_id = ${t.id}`);
    await tx.delete(conversations).where(eq(conversations.id, t.id));
  }
  return keep;
}

async function companyByRef(tx: Tx, text: string): Promise<Company | null> {
  const code = findRefCode(text);
  if (!code) return null;
  const [row] = await tx
    .select({ company: companies })
    .from(drafts)
    .innerJoin(companies, eq(companies.id, drafts.companyId))
    .where(eq(drafts.refCode, code));
  return row?.company ?? null;
}

/** The lead with this phone, or with a contact who has it. A main lead goes before its branches. */
async function companyByPhone(tx: Tx, phone: string): Promise<Company | null> {
  const [row] = await tx
    .select()
    .from(companies)
    .where(
      or(
        eq(companies.phoneE164, phone),
        inArray(
          companies.id,
          tx.select({ id: contacts.companyId }).from(contacts).where(eq(contacts.phoneE164, phone)),
        ),
      ),
    )
    .orderBy(sql`${companies.groupId} is not null`, asc(companies.createdAt))
    .limit(1);
  return row ?? null;
}

/** Someone we did not know wrote first. All we have is what WhatsApp shows. */
async function createLead(tx: Tx, m: WaInbound, phone: string | null, now: Date): Promise<Company> {
  const name = m.profileName ?? "Contato do WhatsApp";
  const [company] = await tx
    .insert(companies)
    .values({
      name,
      normalizedName: normalizeText(name),
      matchName: normalizeText(name),
      phoneE164: phone,
      source: "whatsapp",
    })
    .returning();
  if (!company) throw new Error("the lead was not created");
  const source = {
    companyId: company.id,
    entityType: "company" as const,
    entityId: company.id,
    source: "whatsapp" as const,
    collectedAt: now,
  };
  await tx
    .insert(fieldSources)
    .values([
      { ...source, field: "name", value: name },
      ...(phone ? [{ ...source, field: "phoneE164", value: phone }] : []),
    ]);
  await tx.insert(stageEvents).values({ companyId: company.id, toStage: "discovered", actor: "system" });
  return company;
}

/** Opt the lead out and say goodbye once, with a fixed text. */
export async function optOutWithGoodbye(
  tx: Tx,
  rt: Pick<Runtime, "settings" | "now">,
  conv: Conversation,
  replyTo: string,
): Promise<(string | null)[]> {
  await optOutLead(tx, conv.companyId, {
    secret: rt.settings.env.SUPPRESSION_SECRET,
    reason: "asked to stop on WhatsApp",
    actor: "system",
  });
  const text = fixedText(rt, rt.settings.config.whatsapp.optOutReply);
  return [
    await queueWaMessage(tx, rt, conv.id, { author: "bot", content: { type: "text", text }, replyTo, farewell: true }),
  ];
}

/** Pause the bot in this thread and tell the operator. */
export async function handOff(
  tx: DbOrTx,
  rt: Pick<Runtime, "settings" | "now">,
  conv: Pick<Conversation, "id" | "companyId">,
  reason: string,
): Promise<string | null> {
  const now = rt.now();
  const [changed] = await tx
    .update(conversations)
    .set({ mode: "human", handoffReason: reason.slice(0, 300), handoffAt: now })
    .where(and(eq(conversations.id, conv.id), eq(conversations.mode, "bot")))
    .returning({ id: conversations.id });
  if (!changed) return null;
  return queueNotice(tx, rt, "handoff", `${conv.id}:${now.getTime()}`, {
    companyId: conv.companyId,
    conversationId: conv.id,
    detail: reason,
  });
}

// ---- Conversations screen ----------------------------------------------------

export const CONVERSATIONS_PAGE_SIZE = 50;

export async function listConversations(
  db: DbOrTx,
  f: { mode?: "bot" | "human" | undefined; cursor?: { t: Date; id: string } | undefined },
) {
  const ms = sql`date_trunc('milliseconds', ${conversations.lastMessageAt})`;
  const t = f.cursor?.t.toISOString();
  const rows = await db
    .select({
      conversation: conversations,
      companyName: companies.name,
      stage: companies.stage,
      last: sql<string | null>`(select left(m.text, 120) from ${waMessages} m
        where m.conversation_id = ${conversations.id} order by m.seq desc limit 1)`,
    })
    .from(conversations)
    .innerJoin(companies, eq(companies.id, conversations.companyId))
    .where(
      and(
        f.mode ? eq(conversations.mode, f.mode) : undefined,
        f.cursor
          ? sql`(${ms} < ${t}::timestamptz or (${ms} = ${t}::timestamptz and ${conversations.id} < ${f.cursor.id}))`
          : undefined,
      ),
    )
    .orderBy(sql`${ms} desc`, desc(conversations.id))
    .limit(CONVERSATIONS_PAGE_SIZE + 1);
  return { rows: rows.slice(0, CONVERSATIONS_PAGE_SIZE), hasMore: rows.length > CONVERSATIONS_PAGE_SIZE };
}

/** Threads the bot left to the operator whose last word is the lead's, longest wait first. */
export const waitingForOperator = (db: DbOrTx, limit = 20) =>
  db
    .select({
      id: conversations.id,
      name: companies.name,
      reason: conversations.handoffReason,
      since: conversations.lastInboundAt,
    })
    .from(conversations)
    .innerJoin(companies, eq(companies.id, conversations.companyId))
    .where(
      and(
        eq(conversations.mode, "human"),
        sql`${companies.stage} <> 'opted_out'`,
        or(isNull(conversations.seenAt), sql`${conversations.seenAt} < ${conversations.lastInboundAt}`),
      ),
    )
    .orderBy(asc(conversations.lastInboundAt))
    .limit(limit);

export const TRANSCRIPT_LIMIT = 200;

export async function getConversation(db: DbOrTx, id: string) {
  const [row] = await db
    .select({ conversation: conversations, company: companies })
    .from(conversations)
    .innerJoin(companies, eq(companies.id, conversations.companyId))
    .where(eq(conversations.id, id));
  return row ? { ...row, messages: await transcript(db, id, TRANSCRIPT_LIMIT) } : null;
}

/** The latest messages, oldest first. */
export async function transcript(db: DbOrTx, conversationId: string, limit: number) {
  const rows = await db
    .select()
    .from(waMessages)
    .where(eq(waMessages.conversationId, conversationId))
    .orderBy(desc(waMessages.seq))
    .limit(limit);
  return rows.reverse();
}

export const leadConversations = (db: DbOrTx, companyId: string) =>
  db
    .select()
    .from(conversations)
    .where(eq(conversations.companyId, companyId))
    .orderBy(desc(conversations.lastMessageAt));

export const markSeen = (rt: Pick<Runtime, "db" | "now">, id: string) =>
  rt.db.update(conversations).set({ seenAt: rt.now() }).where(eq(conversations.id, id));

const conflict = (error: string): ActionResult => ({ ok: false, status: 409, error });
const missing: ActionResult = { ok: false, status: 404, error: "Not found" };

/** Take over from the bot, or give the thread back to it. */
export async function setMode(rt: Runtime, id: string, mode: "bot" | "human"): Promise<ActionResult> {
  return rt.db.transaction(async (tx) => {
    const [conv] = await tx.select().from(conversations).where(eq(conversations.id, id)).for("update");
    if (!conv) return missing;
    if (conv.mode === mode) return { ok: true };
    if (mode === "human") {
      await tx
        .update(conversations)
        .set({ mode, handoffReason: "taken over by the operator", handoffAt: rt.now() })
        .where(eq(conversations.id, id));
      await cancelBotQueue(tx, id);
      await logAction(tx, "conversation.take_over", { type: "conversation", id });
      return { ok: true };
    }
    const [company] = await tx.select().from(companies).where(eq(companies.id, conv.companyId));
    if (!company || !BOT_STAGES.includes(company.stage)) {
      return conflict(`The bot does not talk to a lead at "${company?.stage}".`);
    }
    await tx.update(conversations).set({ mode, handoffReason: null, handoffAt: null }).where(eq(conversations.id, id));
    await logAction(tx, "conversation.resume_bot", { type: "conversation", id });
    return { ok: true };
  });
}

/** The operator answers from the dashboard. Writing takes the thread over from the bot. */
export async function operatorReply(rt: Runtime, id: string, text: string): Promise<ActionResult> {
  const [blocker] = whatsappBlockers(rt);
  if (blocker) return conflict(`Not sent: ${blocker}.`);
  const taken = await setMode(rt, id, "human");
  if (!taken.ok) return taken;
  const result = await rt.db.transaction(async (tx): Promise<ActionResult & { jobId?: string | null }> => {
    const [conv] = await tx.select().from(conversations).where(eq(conversations.id, id)).for("update");
    const [company] = conv ? await tx.select().from(companies).where(eq(companies.id, conv.companyId)) : [];
    if (!conv || !company) return missing;
    if (company.stage === "opted_out" || (await isSuppressed(tx, company, rt.settings.env.SUPPRESSION_SECRET))) {
      return conflict("This lead opted out, so nothing can be sent to it.");
    }
    if (!windowOpen(conv.lastInboundAt, rt.now())) {
      return conflict("The 24h window is closed. You can write again after the lead does.");
    }
    const jobId = await queueWaMessage(tx, rt, id, { author: "operator", content: { type: "text", text } });
    await tx.update(conversations).set({ seenAt: rt.now() }).where(eq(conversations.id, id));
    await logAction(tx, "conversation.operator_message", { type: "conversation", id });
    return { ok: true, jobId };
  });
  if (result.ok) await dispatch(rt.queue, [result.jobId ?? null], { urgent: true });
  return result;
}
