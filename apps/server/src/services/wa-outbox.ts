import { type WaContent, windowOpen } from "@wbz/core";
import { conversations, type DbOrTx, type Tx, waMessages } from "@wbz/db";
import { and, asc, eq, inArray, isNull, lt, or } from "drizzle-orm";
import { sendWhatsApp, WhatsAppError } from "../lib/whatsapp.ts";
import { DeferJobError, dispatch, enqueue } from "./jobs.ts";
import { queueNotice } from "./notify.ts";
import { inDemo, type Runtime } from "./runtime.ts";
import { conversationSuppressed } from "./suppression.ts";

/**
 * Everything the app sends on WhatsApp leaves through here. There is no way to
 * write to someone who has not written first: a message needs a conversation,
 * and only a webhook creates one.
 */

export type Conversation = typeof conversations.$inferSelect;
export type WaMessage = typeof waMessages.$inferSelect;

/** Why nothing can go out on WhatsApp, in words for the dashboard. Empty = on. */
export function whatsappBlockers(rt: Pick<Runtime, "settings">): string[] {
  if (inDemo(rt)) return [];
  const { env, config } = rt.settings;
  return [
    ...(env.WHATSAPP_ACCESS_TOKEN ? [] : ["The WHATSAPP_* variables are not set"]),
    ...(env.OUTBOUND_ENABLED ? [] : ["OUTBOUND_ENABLED is off (kill switch)"]),
    ...(config.brand.whatsappNumber ? [] : ["brand.whatsappNumber is not set in APP_CONFIG"]),
  ];
}

/** And why the bot does not answer. */
export const botBlockers = (rt: Pick<Runtime, "settings">): string[] => [
  ...whatsappBlockers(rt),
  ...(rt.settings.env.ANTHROPIC_API_KEY || inDemo(rt) ? [] : ["ANTHROPIC_API_KEY is not set"]),
];

/** Add a message to the thread and queue its send. Dispatch the returned job after commit. */
export async function queueWaMessage(
  tx: DbOrTx,
  rt: Pick<Runtime, "settings" | "now">,
  conversationId: string,
  m: {
    author: "bot" | "operator" | "system";
    content: WaContent;
    replyTo?: string;
    farewell?: boolean;
    /** What goes instead when the 24h window is closed. Null = it is not sent. */
    outsideWindow?: WaContent | null;
  },
): Promise<string | null> {
  const now = rt.now();
  const [conv] = await tx.select().from(conversations).where(eq(conversations.id, conversationId));
  if (!conv) return null;
  const open = windowOpen(conv.lastInboundAt, now);
  const content = !open && m.outsideWindow ? m.outsideWindow : m.content;
  const [row] = await tx
    .insert(waMessages)
    .values({
      conversationId,
      author: m.author,
      status: "queued",
      text: content.text,
      content,
      replyTo: m.replyTo ?? null,
      farewell: m.farewell ?? false,
      createdAt: now,
    })
    .returning({ id: waMessages.id });
  await tx.update(conversations).set({ lastMessageAt: now }).where(eq(conversations.id, conversationId));
  const job = await enqueue(tx, null, {
    kind: "wa_send",
    key: `wa_send:${row?.id}`,
    payload: { conversationId },
    maxAttempts: 4,
  });
  return job.id;
}

const LEASE_MS = 60_000;

/** Take a lease, so one worker at a time does this for the conversation. A dead worker's lease runs out. */
export async function takeLease(
  rt: Runtime,
  id: string,
  column: "agentLease" | "sendLease",
  ms: number,
): Promise<boolean> {
  const now = rt.now();
  const [row] = await rt.db
    .update(conversations)
    .set({ [column]: new Date(now.getTime() + ms) })
    .where(and(eq(conversations.id, id), or(isNull(conversations[column]), lt(conversations[column], now))))
    .returning({ id: conversations.id });
  return Boolean(row);
}

export const releaseLease = (rt: Runtime, id: string, column: "agentLease" | "sendLease") =>
  rt.db
    .update(conversations)
    .set({ [column]: null })
    .where(eq(conversations.id, id));

/**
 * Job: send what is queued in one conversation, in order. The rules are
 * checked again for each message, right before the call: kill switch, opt-out
 * and the 24h window. A message is claimed (`sending`) first, so a crash never
 * sends it twice.
 */
export async function runWaSend(
  rt: Runtime,
  payload: Record<string, unknown>,
  job: { attempts: number; maxAttempts: number },
) {
  const id = String(payload.conversationId);
  const [exists] = await rt.db.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, id));
  if (!exists) return;
  if (!(await takeLease(rt, id, "sendLease", LEASE_MS))) {
    throw new DeferJobError(new Date(rt.now().getTime() + 5000), "another worker is sending in this conversation");
  }
  try {
    // We hold the lease, so a message still in `sending` belongs to a run that died.
    const lost = await rt.db
      .update(waMessages)
      .set({ status: "failed", error: "Interrupted while sending. It may have gone out." })
      .where(and(eq(waMessages.conversationId, id), eq(waMessages.status, "sending")))
      .returning({ id: waMessages.id });
    for (const m of lost) await reportFailure(rt, id, m.id, "Uma mensagem pode não ter saído.");
    while (await sendNext(rt, id, job)) {
      // One message per turn, until the queue is empty.
    }
  } finally {
    await releaseLease(rt, id, "sendLease");
  }
}

async function sendNext(rt: Runtime, id: string, job: { attempts: number; maxAttempts: number }): Promise<boolean> {
  const now = rt.now();
  const claim = await rt.db.transaction(async (tx) => {
    const [conv] = await tx.select().from(conversations).where(eq(conversations.id, id)).for("update");
    const [msg] = await tx
      .select()
      .from(waMessages)
      .where(and(eq(waMessages.conversationId, id), eq(waMessages.status, "queued")))
      .orderBy(asc(waMessages.seq))
      .limit(1);
    if (!conv || !msg?.content) return null;
    const problem = await whyNot(tx, rt, conv, msg, now);
    if (problem) {
      await tx.update(waMessages).set({ status: "cancelled", error: problem }).where(eq(waMessages.id, msg.id));
      return { conv, msg, problem };
    }
    await tx.update(waMessages).set({ status: "sending", error: null }).where(eq(waMessages.id, msg.id));
    await tx
      .update(conversations)
      .set({ sendLease: new Date(now.getTime() + LEASE_MS) })
      .where(eq(conversations.id, id));
    return { conv, msg, problem: null };
  });
  if (!claim) return false;
  const { conv, msg, problem } = claim;
  if (problem) {
    if (msg.author !== "operator") await reportFailure(rt, id, msg.id, `Mensagem não enviada: ${problem}`);
    return true;
  }
  const save = (set: Partial<typeof waMessages.$inferInsert>) =>
    rt.db.update(waMessages).set(set).where(eq(waMessages.id, msg.id));
  try {
    const waMessageId = await sendWhatsApp(rt, { waId: conv.waId, userId: conv.waUserId }, msg.content as WaContent);
    await save({ status: "sent", waMessageId, sentAt: rt.now() });
  } catch (err) {
    const e = err instanceof WhatsAppError ? err : new WhatsAppError("unknown", "Unexpected error while sending");
    if (e.kind === "transient" && job.attempts < job.maxAttempts) {
      await save({ status: "queued", error: e.message });
      throw e; // retried with backoff
    }
    await save({
      status: "failed",
      error: e.kind === "unknown" ? `${e.message}. It may have gone out.` : e.message,
      ...(e.kind === "unknown" ? { sentAt: rt.now() } : {}),
    });
    await reportFailure(rt, id, msg.id, e.message);
  }
  return true;
}

async function whyNot(tx: Tx, rt: Runtime, conv: Conversation, msg: WaMessage, now: Date): Promise<string | null> {
  const [blocker] = whatsappBlockers(rt);
  if (blocker) return blocker;
  // The one goodbye after an opt-out is the only message an opted-out person gets.
  if (!msg.farewell && (await conversationSuppressed(tx, conv, rt.settings.env.SUPPRESSION_SECRET))) {
    return "the lead opted out";
  }
  const maxAge = rt.settings.config.whatsapp.maxReplyAgeMinutes * 60_000;
  if (now.getTime() - msg.createdAt.getTime() > maxAge) return "it waited too long and would arrive out of place";
  if (msg.content?.type !== "template" && !windowOpen(conv.lastInboundAt, now)) {
    return "the 24h window is closed and there is no approved template for this";
  }
  return null;
}

async function reportFailure(rt: Runtime, conversationId: string, messageId: string, detail: string) {
  const [conv] = await rt.db
    .select({ companyId: conversations.companyId })
    .from(conversations)
    .where(eq(conversations.id, conversationId));
  if (!conv) return;
  const jobId = await queueNotice(rt.db, rt, "problem", `wa:${messageId}`, {
    companyId: conv.companyId,
    conversationId,
    detail,
  });
  await dispatch(rt.queue, [jobId]);
}

/** `failed` can only follow `sent`: what was delivered did not fail. */
const RANK = { sent: 1, failed: 2, delivered: 2, read: 3 } as const;

/** Delivery receipts. They can arrive late or out of order, so a message only moves forward. */
export async function applyStatus(
  rt: Pick<Runtime, "db" | "settings">,
  s: { id: string; status: keyof typeof RANK; errorCode: number | null },
): Promise<string | null> {
  const earlier = (["sent", "delivered", "read"] as const).filter((x) => RANK[x] < RANK[s.status]);
  if (!earlier.length) return null;
  const [row] = await rt.db
    .update(waMessages)
    .set({
      status: s.status,
      ...(s.status === "failed" ? { error: `WhatsApp could not deliver it (code ${s.errorCode ?? "unknown"})` } : {}),
    })
    .where(and(eq(waMessages.waMessageId, s.id), inArray(waMessages.status, earlier)))
    .returning({ id: waMessages.id, conversationId: waMessages.conversationId });
  if (!row || s.status !== "failed") return null;
  const [conv] = await rt.db
    .select({ companyId: conversations.companyId })
    .from(conversations)
    .where(eq(conversations.id, row.conversationId));
  return queueNotice(rt.db, rt, "problem", `wa:${row.id}`, {
    companyId: conv?.companyId as string,
    conversationId: row.conversationId,
    detail: "O WhatsApp não conseguiu entregar uma mensagem.",
  });
}

/** The operator took over: what the bot had not sent yet stays unsent. */
export const cancelBotQueue = (tx: DbOrTx, conversationId: string) =>
  tx
    .update(waMessages)
    .set({ status: "cancelled", error: "the operator took over" })
    .where(
      and(eq(waMessages.conversationId, conversationId), eq(waMessages.status, "queued"), eq(waMessages.author, "bot")),
    );
