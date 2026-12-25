import {
  checkDraft,
  emailFooter,
  hasErrors,
  hashSuppressionKey,
  type MessageStatus,
  nextSendTime,
  startOfDaySP,
  whatsappLink,
} from "@wbz/core";
import { companies, type Db, type DbOrTx, drafts, messages, stageEvents, type Tx } from "@wbz/db";
import { and, asc, desc, eq, gte, inArray, max, ne, sql } from "drizzle-orm";
import { EmailError } from "../lib/email.ts";
import { signOptOutToken } from "../lib/optout-token.ts";
import { logAction } from "./audit-log.ts";
import type { ActionResult } from "./drafts.ts";
import { DeferJobError, enqueue } from "./jobs.ts";
import { inDemo, type Runtime } from "./runtime.ts";
import { checkContactable, optOutLead, stopOutreach } from "./suppression.ts";

type Message = typeof messages.$inferSelect;
const SEND_LOCK = 7_302_026;

/** Why no email can leave right now, in words for the dashboard. Empty = sending is on. */
export function sendingBlockers(rt: Pick<Runtime, "settings" | "email">): string[] {
  if (inDemo(rt)) return [];
  const { env, config } = rt.settings;
  const out: string[] = [];
  if (!env.OUTBOUND_ENABLED) out.push("OUTBOUND_ENABLED is off (kill switch)");
  if (!rt.email) out.push("SMTP_URL is not set");
  if (!config.brand.senderEmail) out.push("brand.senderEmail is not set in APP_CONFIG");
  if (!env.PUBLIC_BASE_URL) out.push("PUBLIC_BASE_URL is not set (needed for the opt-out link)");
  return out;
}

export async function sendState(db: DbOrTx, now: Date) {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int`, last: max(messages.claimedAt) })
    .from(messages)
    // claimed_at is set when the email left, or may have. It is cleared when it certainly did not.
    .where(and(eq(messages.channel, "email"), gte(messages.claimedAt, startOfDaySP(now))));
  return { sentToday: row?.n ?? 0, lastSentAt: row?.last ?? null };
}

const RECHECK_MS = 15 * 60_000;

/**
 * Job: send one approved email. Every rule is checked again here, right
 * before the SMTP call: kill switch, opt-outs, content, window, gap and the
 * daily cap. The message is claimed (`sending`) in the same transaction that
 * counts the cap, so two workers can't pass it, and a crash after the claim
 * leaves it for the operator instead of sending twice.
 */
export async function runSendEmail(
  rt: Runtime,
  payload: Record<string, unknown>,
  job: { attempts: number; maxAttempts: number },
) {
  const id = String(payload.messageId);
  const { env, config } = rt.settings;
  const now = rt.now();
  const wait = async (until: Date, reason: string): Promise<never> => {
    await rt.db
      .update(messages)
      .set({ statusReason: reason })
      .where(and(eq(messages.id, id), eq(messages.status, "queued")));
    throw new DeferJobError(until, reason);
  };

  const [exists] = await rt.db.select({ status: messages.status }).from(messages).where(eq(messages.id, id));
  if (!exists) return;
  if (exists.status === "sending") {
    // A previous run died between the claim and the answer.
    await rt.db
      .update(messages)
      .set({ status: "failed", statusReason: "Interrupted while sending. Check the mailbox before retrying." })
      .where(and(eq(messages.id, id), eq(messages.status, "sending")));
    return;
  }
  if (exists.status !== "queued") return;

  const [blocker] = sendingBlockers(rt);
  if (blocker) await wait(new Date(now.getTime() + RECHECK_MS), blocker);
  const sender = config.brand.senderEmail as string;

  const claim = await rt.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${SEND_LOCK})`);
    const [msg] = await tx.select().from(messages).where(eq(messages.id, id)).for("update");
    if (msg?.status !== "queued") return null;
    const [company] = await tx.select().from(companies).where(eq(companies.id, msg.companyId));
    const [draft] = await tx.select().from(drafts).where(eq(drafts.id, msg.draftId));
    const block = async (reason: string) => {
      await tx.update(messages).set({ status: "blocked", statusReason: reason }).where(eq(messages.id, id));
      return null;
    };
    if (!company || draft?.status !== "approved") return block("The draft is not approved.");
    const contactable = await checkContactable(tx, company, env.SUPPRESSION_SECRET);
    if (!contactable.ok) return block(`Not sent: ${contactable.reason}.`);
    const issues = checkDraft({
      channel: "email",
      subject: msg.subject,
      body: msg.body,
      link: whatsappLink(config.brand, "email", draft.refCode),
      brand: config.brand,
      limits: config.outreach,
    });
    if (hasErrors(issues)) return block("The text no longer passes the checks (did the WhatsApp number change?).");

    const at = nextSendTime(now, await sendState(tx, now), config.email);
    if (at.getTime() > now.getTime()) return { waitUntil: at, msg };
    await tx.update(messages).set({ status: "sending", statusReason: null, claimedAt: now }).where(eq(messages.id, id));
    return { waitUntil: null, msg };
  });
  if (!claim) return;
  if (claim.waitUntil) return wait(claim.waitUntil, "outside the sending window, gap or daily cap");

  const { msg } = claim;
  try {
    const mail = await buildEmail(rt, msg, sender);
    if (!rt.email) throw new EmailError("transient", "SMTP_URL is not set");
    const { providerId } = await rt.email.send(mail);
    await markSent(rt.db, msg, providerId, rt.now());
  } catch (err) {
    const e = err instanceof EmailError ? err : new EmailError("unknown", "Unexpected error while sending");
    if (e.kind === "rejected") {
      await rt.db.transaction((tx) => markBounced(tx, msg, e.message));
      return;
    }
    if (e.kind === "transient") {
      const last = job.attempts >= job.maxAttempts;
      await rt.db
        .update(messages)
        .set({ status: last ? "failed" : "queued", statusReason: e.message, claimedAt: null })
        .where(eq(messages.id, msg.id));
      if (last) return;
      throw e; // retried with backoff
    }
    await rt.db
      .update(messages)
      .set({ status: "failed", statusReason: `${e.message}. It may have gone out: check the mailbox before retrying.` })
      .where(eq(messages.id, msg.id));
  }
}

export async function optOutUrl(rt: Pick<Runtime, "settings">, companyId: string, email: string): Promise<string> {
  const { env } = rt.settings;
  const emailHash = await hashSuppressionKey({ kind: "email", value: email }, env.SUPPRESSION_SECRET);
  const token = await signOptOutToken({ companyId, channel: "email", emailHash }, env.SUPPRESSION_SECRET);
  return `${env.PUBLIC_BASE_URL ?? ""}/o/${token}`;
}

async function buildEmail(rt: Runtime, msg: Message, sender: string) {
  const { brand } = rt.settings.config;
  const url = await optOutUrl(rt, msg.companyId, msg.recipient);
  const replyTo = brand.replyTo ?? sender;
  const idOf = (m: Message) => m.providerId ?? `<${m.id}@${sender.split("@")[1]}>`;
  // A follow-up goes in the same thread as the emails before it.
  const earlier = await rt.db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.companyId, msg.companyId),
        eq(messages.channel, "email"),
        eq(messages.status, "sent"),
        eq(messages.recipient, msg.recipient),
        ne(messages.id, msg.id),
      ),
    )
    .orderBy(asc(messages.sentAt));
  return {
    from: { name: `${brand.operatorName} | ${brand.name}`, address: sender },
    replyTo,
    to: msg.recipient,
    subject: msg.subject ?? "",
    text: `${msg.body}\n\n${emailFooter(brand, url)}\n`,
    // Stable per message, so a mailbox can recognise a repeat.
    messageId: `<${msg.id}@${sender.split("@")[1]}>`,
    references: earlier.map(idOf),
    headers: {
      "List-Unsubscribe": `<${url}>, <mailto:${replyTo}?subject=remover>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  };
}

/** The message went out: log it and move the lead to `contacted`. */
async function markSent(db: Db, msg: Message, providerId: string | null, now: Date, byHand = false) {
  await db.transaction(async (tx) => {
    const [company] = await tx
      .select({ stage: companies.stage })
      .from(companies)
      .where(eq(companies.id, msg.companyId))
      .for("update");
    await tx
      .update(messages)
      .set({ status: "sent", sentAt: now, statusReason: null, providerId })
      .where(eq(messages.id, msg.id));
    await logAction(
      tx,
      byHand ? "message.sent_by_hand" : "message.sent",
      { type: "message", id: msg.id },
      { channel: msg.channel },
      byHand ? "user" : "system",
    );
    if (company && ["discovered", "audited", "scored", "draft_ready"].includes(company.stage)) {
      await tx.update(companies).set({ stage: "contacted" }).where(eq(companies.id, msg.companyId));
      await tx.insert(stageEvents).values({
        companyId: msg.companyId,
        fromStage: company.stage,
        toStage: "contacted",
        actor: byHand ? "user" : "system",
        note: `${msg.channel} sent`,
      });
    }
  });
}

export async function markBounced(tx: Tx, msg: Message, reason: string) {
  await tx.update(messages).set({ status: "bounced", statusReason: reason }).where(eq(messages.id, msg.id));
  await logAction(tx, "message.bounced", { type: "message", id: msg.id }, {}, "system");
}

/** The lead answered an email or DM: nothing more is sent, and it moves on from `contacted`. */
export async function markReplied(
  tx: Tx,
  company: Pick<typeof companies.$inferSelect, "id" | "stage">,
  msg: Pick<Message, "id" | "channel">,
  actor: "user" | "system",
) {
  await stopOutreach(tx, [company.id], "the lead replied");
  if (company.stage === "contacted") {
    await tx.update(companies).set({ stage: "replied" }).where(eq(companies.id, company.id));
    await tx.insert(stageEvents).values({
      companyId: company.id,
      fromStage: company.stage,
      toStage: "replied",
      actor,
      note: `replied on ${msg.channel}`,
    });
  }
  await logAction(tx, "message.replied", { type: "message", id: msg.id }, { channel: msg.channel }, actor);
}

// ---- Outbox screen ---------------------------------------------------------

export const OUTBOX_PAGE_SIZE = 50;

export async function listMessages(
  db: DbOrTx,
  f: {
    status?: MessageStatus | undefined;
    channel?: Message["channel"] | undefined;
    cursor?: { t: Date; id: string } | undefined;
  },
) {
  const ms = sql`date_trunc('milliseconds', ${messages.createdAt})`;
  const t = f.cursor?.t.toISOString();
  const rows = await db
    .select({ message: messages, companyName: companies.name, variant: drafts.variant, step: drafts.step })
    .from(messages)
    .innerJoin(companies, eq(companies.id, messages.companyId))
    .innerJoin(drafts, eq(drafts.id, messages.draftId))
    .where(
      and(
        f.status ? eq(messages.status, f.status) : undefined,
        f.channel ? eq(messages.channel, f.channel) : undefined,
        f.cursor
          ? sql`(${ms} < ${t}::timestamptz or (${ms} = ${t}::timestamptz and ${messages.id} < ${f.cursor.id}))`
          : undefined,
      ),
    )
    .orderBy(sql`${ms} desc`, desc(messages.id))
    .limit(OUTBOX_PAGE_SIZE + 1);
  return { rows: rows.slice(0, OUTBOX_PAGE_SIZE), hasMore: rows.length > OUTBOX_PAGE_SIZE };
}

export const leadMessages = (db: DbOrTx, companyId: string) =>
  db.select().from(messages).where(eq(messages.companyId, companyId)).orderBy(desc(messages.createdAt));

/** Approved DMs and LinkedIn notes the operator still has to send by hand. */
export async function handSendList(db: DbOrTx) {
  return db
    .select({ message: messages, companyName: companies.name })
    .from(messages)
    .innerJoin(companies, eq(companies.id, messages.companyId))
    .where(and(eq(messages.status, "queued"), inArray(messages.channel, ["instagram_dm", "linkedin_note"])))
    .orderBy(messages.createdAt)
    .limit(50);
}

export type MessageAction = "sent" | "cancel" | "retry" | "bounced" | "replied" | "opt_out";

/** Everything the operator can do to a message from the Outbox. */
export async function actOnMessage(rt: Runtime, id: string, action: MessageAction): Promise<ActionResult> {
  const conflict = (error: string): ActionResult => ({ ok: false, status: 409, error });
  const secret = rt.settings.env.SUPPRESSION_SECRET;

  if (action === "sent") {
    const [msg] = await rt.db.select().from(messages).where(eq(messages.id, id));
    if (!msg) return { ok: false, status: 404, error: "Not found" };
    if (msg.channel === "email" || msg.status !== "queued") return conflict("Only a waiting DM or note can be marked.");
    await markSent(rt.db, msg, null, rt.now(), true);
    return { ok: true };
  }

  let jobId: string | null = null;
  const result = await rt.db.transaction(async (tx): Promise<ActionResult> => {
    const [ref] = await tx.select({ companyId: messages.companyId }).from(messages).where(eq(messages.id, id));
    if (!ref) return { ok: false, status: 404, error: "Not found" };
    const [company] = await tx.select().from(companies).where(eq(companies.id, ref.companyId)).for("update");
    const [msg] = await tx.select().from(messages).where(eq(messages.id, id)).for("update");
    if (!company || !msg) return { ok: false, status: 404, error: "Not found" };

    switch (action) {
      case "cancel":
        if (msg.status !== "queued") return conflict("Only a queued message can be cancelled.");
        await tx
          .update(messages)
          .set({ status: "cancelled", statusReason: "Cancelled by the operator" })
          .where(eq(messages.id, id));
        await logAction(tx, "message.cancel", { type: "message", id });
        return { ok: true };
      case "retry": {
        if (msg.status !== "failed") return conflict("Only a failed message can be retried.");
        await tx.update(messages).set({ status: "queued", statusReason: null }).where(eq(messages.id, id));
        const job = await enqueue(tx, null, {
          kind: "send_email",
          key: `send:${id}:retry:${rt.now().getTime()}`,
          payload: { messageId: id },
          maxAttempts: rt.settings.config.jobs.maxAttempts,
        });
        jobId = job.id;
        await logAction(tx, "message.retry", { type: "message", id });
        return { ok: true };
      }
      case "bounced":
        if (msg.status !== "sent") return conflict("Only a sent message can bounce.");
        await markBounced(tx, msg, "Marked as bounced by the operator");
        return { ok: true };
      case "replied":
        if (msg.status !== "sent") return conflict("Only a sent message can get a reply.");
        await markReplied(tx, company, msg, "user");
        return { ok: true };
      case "opt_out":
        await optOutLead(tx, company.id, { secret, reason: `asked to stop (${msg.channel})`, actor: "user" });
        return { ok: true };
    }
  });
  if (result.ok && jobId) await rt.queue.send(jobId);
  return result;
}
