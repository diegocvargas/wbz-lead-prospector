import { CONTACTABLE_STAGES, hashSuppressionKey, type SuppressionKey, suppressionHashes } from "@wbz/core";
import {
  calls,
  companies,
  contacts,
  conversations,
  type Db,
  type DbOrTx,
  drafts,
  jobs,
  messages,
  stageEvents,
  suppressions,
  type Tx,
  waMessages,
} from "@wbz/db";
import { and, eq, gt, inArray, or, sql } from "drizzle-orm";
import type { OptOutToken } from "../lib/optout-token.ts";
import { logAction } from "./audit-log.ts";
import { queueCalendarRemoval } from "./calendar.ts";
import { queueCrmOptOuts, queueCrmSuppressions } from "./crm-links.ts";

type Company = typeof companies.$inferSelect;

/** The lead plus every unit of its group: an opt-out from one covers them all (ADR-0006). */
export async function groupMembers(db: DbOrTx, company: { id: string; groupId: string | null }): Promise<Company[]> {
  const head = company.groupId ?? company.id;
  return db
    .select()
    .from(companies)
    .where(or(eq(companies.id, head), eq(companies.groupId, head)));
}

/** Every value that identifies these leads, their contacts and the people who wrote for them on WhatsApp. */
export async function keysOf(db: DbOrTx, members: Company[]): Promise<SuppressionKey[]> {
  const ids = members.map((m) => m.id);
  const people = ids.length ? await db.select().from(contacts).where(inArray(contacts.companyId, ids)) : [];
  const threads = ids.length ? await db.select().from(conversations).where(inArray(conversations.companyId, ids)) : [];
  const raw = [
    ...threads.flatMap(threadKeys),
    ...members.flatMap((m) => [
      { kind: "email" as const, value: m.email },
      { kind: "phone" as const, value: m.phoneE164 },
      { kind: "domain" as const, value: m.domain },
      { kind: "cnpj" as const, value: m.cnpj },
    ]),
    ...people.flatMap((p) => [
      { kind: "email" as const, value: p.email },
      { kind: "phone" as const, value: p.phoneE164 },
    ]),
  ];
  return raw.filter((k): k is SuppressionKey => Boolean(k.value));
}

const threadKeys = (c: { phoneE164: string | null; waUserId: string | null }) => [
  { kind: "phone" as const, value: c.phoneE164 },
  { kind: "whatsapp" as const, value: c.waUserId },
];

/** Did this person opt out, or the lead they write for? Checked before every WhatsApp message. */
export async function conversationSuppressed(
  db: DbOrTx,
  conv: { companyId: string; phoneE164: string | null; waUserId: string | null },
  secret: string,
): Promise<boolean> {
  const [company] = await db.select().from(companies).where(eq(companies.id, conv.companyId));
  if (!company || company.stage === "opted_out") return true;
  return isSuppressed(db, company, secret);
}

/** Is any of these values on the opt-out list, whether it was added here or read from the CRM? */
export async function onSuppressionList(db: DbOrTx, keys: SuppressionKey[], secret: string): Promise<boolean> {
  const hashes = (await Promise.all(keys.map((k) => suppressionHashes(k, secret)))).flat();
  if (!hashes.length) return false;
  const [hit] = await db
    .select({ id: suppressions.id })
    .from(suppressions)
    .where(inArray(suppressions.valueHash, hashes))
    .limit(1);
  return Boolean(hit);
}

/** The same check for a lead with its contacts and branches, whatever its stage. */
export async function isSuppressed(db: DbOrTx, company: Company, secret: string): Promise<boolean> {
  return onSuppressionList(db, await keysOf(db, await groupMembers(db, company)), secret);
}

export type Contactable = { ok: true } | { ok: false; reason: string };

/**
 * May we write to this lead? Checked before every draft and again right
 * before every send: suppression list and group opt-outs, by every key we
 * hold for the lead, its contacts and its branches.
 */
export async function checkContactable(db: DbOrTx, company: Company, secret: string): Promise<Contactable> {
  const members = await groupMembers(db, company);
  if (members.some((m) => m.stage === "opted_out")) return { ok: false, reason: "the lead opted out" };
  if (await onSuppressionList(db, await keysOf(db, members), secret)) {
    return { ok: false, reason: "on the opt-out list" };
  }
  if (!CONTACTABLE_STAGES.includes(company.stage))
    return { ok: false, reason: `the lead is already "${company.stage}"` };
  return { ok: true };
}

/**
 * Opt a lead out for good: its keys and its branches' go on the suppression
 * list, every unit moves to `opted_out`, pending drafts are dropped and
 * queued messages cancelled. Safe to call twice.
 */
export async function optOutLead(
  tx: Tx,
  companyId: string,
  opts: { secret: string; reason: string; actor: "user" | "system"; fromCrm?: boolean },
): Promise<number> {
  const [company] = await tx.select().from(companies).where(eq(companies.id, companyId));
  if (!company) return 0;
  const members = await groupMembers(tx, company);
  const keys = await keysOf(tx, members);
  let added = 0;
  for (const key of keys) {
    const rows = await tx
      .insert(suppressions)
      .values({ kind: key.kind, valueHash: await hashSuppressionKey(key, opts.secret), reason: opts.reason })
      .onConflictDoNothing()
      .returning({ id: suppressions.id });
    added += rows.length;
  }
  const ids = members.map((m) => m.id);
  // Leads are locked before their drafts and messages, in the same order as an approval.
  const locked = await tx
    .select({ id: companies.id, stage: companies.stage })
    .from(companies)
    .where(inArray(companies.id, ids))
    .orderBy(companies.id)
    .for("update");
  const moved = locked.filter((m) => m.stage !== "opted_out");
  await stopOutreach(tx, ids, "the lead opted out");
  await closeConversations(tx, ids);
  if (!opts.fromCrm && (added || moved.length)) await queueCrmSuppressions(tx, keys);
  for (const m of moved) {
    await tx.update(companies).set({ stage: "opted_out" }).where(eq(companies.id, m.id));
    await tx.insert(stageEvents).values({
      companyId: m.id,
      fromStage: m.stage,
      toStage: "opted_out",
      actor: opts.actor,
      note: opts.reason,
    });
  }
  if (moved.length) {
    await logAction(tx, "lead.opt_out", { type: "lead", id: companyId }, { units: moved.length }, opts.actor);
  }
  return moved.length;
}

/** Drop pending drafts and cancel messages that have not started to go out. */
export async function stopOutreach(tx: DbOrTx, companyIds: string[], reason: string) {
  if (!companyIds.length) return;
  await tx
    .update(drafts)
    .set({ status: "superseded", decidedAt: new Date() })
    .where(and(inArray(drafts.companyId, companyIds), eq(drafts.status, "pending")));
  await tx
    .update(messages)
    .set({ status: "cancelled", statusReason: reason })
    .where(and(inArray(messages.companyId, companyIds), eq(messages.status, "queued")));
}

/** After an opt-out: the bot stops, nothing queued leaves, and upcoming calls come off the calendar. */
async function closeConversations(tx: Tx, companyIds: string[]) {
  const threads = await tx
    .update(conversations)
    .set({ mode: "human", handoffReason: "opted out" })
    .where(inArray(conversations.companyId, companyIds))
    .returning({ id: conversations.id });
  if (threads.length) {
    await tx
      .update(waMessages)
      .set({ status: "cancelled", error: "the lead opted out" })
      .where(
        and(
          inArray(
            waMessages.conversationId,
            threads.map((t) => t.id),
          ),
          eq(waMessages.status, "queued"),
          eq(waMessages.farewell, false),
        ),
      );
  }
  const upcoming = await tx
    .update(calls)
    .set({ status: "cancelled", note: "The lead opted out" })
    .where(
      and(
        inArray(calls.companyId, companyIds),
        inArray(calls.status, ["pending", "booked"]),
        gt(calls.startsAt, new Date()),
      ),
    )
    .returning();
  for (const c of upcoming) if (c.externalId) await queueCalendarRemoval(tx, c.provider, c.externalId);
}

/** The person clicked the link in an email. Works even if the lead was deleted or merged since. */
export async function optOutByToken(db: Db, token: OptOutToken, secret: string) {
  const reason = `clicked the opt-out link (${token.channel})`;
  await db.transaction(async (tx) => {
    await tx.insert(suppressions).values({ kind: "email", valueHash: token.emailHash, reason }).onConflictDoNothing();
    const opts = { secret, reason, actor: "system" as const };
    const [company] = await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, token.companyId));
    if (company) {
      await optOutLead(tx, company.id, opts);
      return;
    }
    // Merged since: the lead that was kept has the messages, so it is found by who received them.
    const sent = await tx
      .selectDistinct({ companyId: messages.companyId, recipient: messages.recipient })
      .from(messages)
      .where(eq(messages.channel, "email"));
    for (const m of sent) {
      const hash = await hashSuppressionKey({ kind: "email", value: m.recipient }, secret);
      if (hash === token.emailHash) await optOutLead(tx, m.companyId, opts);
    }
    // Deleted since: the CRM may still have it.
    const [pushed] = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.kind, "crm_push"), sql`${jobs.payload}->>'externalRef' = ${token.companyId}`))
      .limit(1);
    if (pushed) await queueCrmOptOuts(tx, [token.companyId]);
  });
}
