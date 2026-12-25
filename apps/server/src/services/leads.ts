import {
  CONTACTABLE_STAGES,
  hashSuppressionKey,
  type MANUAL_SUPPRESSION_KINDS,
  normalizeCnpj,
  normalizeEmail,
  normalizePhone,
  type Platform,
  type Stage,
  type Tier,
} from "@wbz/core";
import {
  apiCache,
  assistantChats,
  assistantMessages,
  audits,
  calls,
  campaignCompanies,
  campaigns,
  companies,
  contacts,
  conversations,
  crmLinks,
  type Db,
  type DbOrTx,
  dedupeCandidates,
  drafts,
  fieldSources,
  findings,
  importRows,
  instagramProfiles,
  messages,
  qualifications,
  scores,
  stageEvents,
  suppressions,
  waMessages,
} from "@wbz/db";
import { and, asc, count, desc, eq, ilike, inArray, isNotNull, isNull, or, type SQL, sql } from "drizzle-orm";
import { sha256Hex } from "../lib/hash.ts";
import { logAction } from "./audit-log.ts";
import { queueCalendarRemoval } from "./calendar.ts";
import { queueCrmOptOuts, queueCrmSuppressions } from "./crm-links.ts";
import { keysOf, optOutLead, stopOutreach } from "./suppression.ts";

export interface LeadFilters {
  q?: string | undefined;
  stage?: Stage | undefined;
  niche?: string | undefined;
  city?: string | undefined;
  source?: (typeof companies.source.enumValues)[number] | undefined;
  platform?: Platform | "none" | undefined;
  website?: "yes" | "no" | undefined;
  campaign?: string | undefined;
  tier?: Tier | undefined;
  /** Newest first, or best leads first. */
  sort?: "added" | "priority" | undefined;
  /** Keyset cursor: the last row of the previous page. `n` is epoch ms, or the priority when sorting by it. */
  cursor?: { n: number; id: string } | undefined;
}

export const PAGE_SIZE = 50;

const msCreated = sql`date_trunc('milliseconds', ${companies.createdAt})`;

/** Escape LIKE wildcards so user search text is matched literally. */
function likeEscape(text: string): string {
  return text.replace(/[\\%_]/g, (m) => `\\${m}`);
}

export async function listLeads(db: DbOrTx, f: LeadFilters) {
  const where: SQL[] = [];
  if (f.q) {
    const q = `%${likeEscape(f.q)}%`;
    const match = or(ilike(companies.name, q), ilike(companies.domain, q), ilike(companies.email, q));
    if (match) where.push(match);
  }
  if (f.stage) where.push(eq(companies.stage, f.stage));
  if (f.niche) where.push(ilike(companies.niche, likeEscape(f.niche)));
  if (f.city) where.push(ilike(companies.city, likeEscape(f.city)));
  if (f.source) where.push(eq(companies.source, f.source));
  if (f.tier) where.push(eq(companies.tier, f.tier));
  if (f.platform === "none") where.push(isNull(companies.platform));
  else if (f.platform) where.push(eq(companies.platform, f.platform));
  if (f.website === "yes") where.push(isNotNull(companies.websiteUrl));
  if (f.website === "no") where.push(isNull(companies.websiteUrl));
  if (f.campaign) {
    where.push(
      sql`exists (select 1 from ${campaignCompanies} cc where cc.company_id = ${companies.id} and cc.campaign_id = ${f.campaign})`,
    );
  }
  const cond = where.length ? and(...where) : undefined;
  const page: SQL[] = [...where];
  // Leads without a score sort last.
  const priority = sql<number>`coalesce(${companies.priority}, -1)`;
  if (f.cursor && f.sort === "priority") {
    page.push(sql`(${priority} < ${f.cursor.n} or (${priority} = ${f.cursor.n} and ${companies.id} > ${f.cursor.id}))`);
  } else if (f.cursor) {
    // Compare at millisecond precision, the same precision the cursor (a JS Date) carries.
    const t = new Date(f.cursor.n).toISOString();
    page.push(
      sql`(${msCreated} < ${t}::timestamptz or (${msCreated} = ${t}::timestamptz and ${companies.id} > ${f.cursor.id}))`,
    );
  }

  const [rows, [total]] = await Promise.all([
    db
      .select({
        id: companies.id,
        name: companies.name,
        city: companies.city,
        state: companies.state,
        niche: companies.niche,
        domain: companies.domain,
        stage: companies.stage,
        source: companies.source,
        platform: companies.platform,
        groupId: companies.groupId,
        tier: companies.tier,
        priority: companies.priority,
        createdAt: companies.createdAt,
      })
      .from(companies)
      .where(page.length ? and(...page) : undefined)
      .orderBy(f.sort === "priority" ? sql`${priority} desc` : sql`${msCreated} desc`, asc(companies.id))
      .limit(PAGE_SIZE + 1),
    db.select({ n: count() }).from(companies).where(cond),
  ]);
  return { rows: rows.slice(0, PAGE_SIZE), hasMore: rows.length > PAGE_SIZE, total: total?.n ?? 0 };
}

export async function filterOptions(db: DbOrTx) {
  const [niches, cities] = await Promise.all([
    db.selectDistinct({ v: companies.niche }).from(companies).orderBy(companies.niche).limit(200),
    db.selectDistinct({ v: companies.city }).from(companies).orderBy(companies.city).limit(200),
  ]);
  return {
    niches: niches.map((r) => r.v).filter((v): v is string => Boolean(v)),
    cities: cities.map((r) => r.v).filter((v): v is string => Boolean(v)),
  };
}

export async function getLead(db: DbOrTx, id: string) {
  const [company] = await db.select().from(companies).where(eq(companies.id, id));
  if (!company) return null;
  const [people, sources, events, rows] = await Promise.all([
    db.select().from(contacts).where(eq(contacts.companyId, id)).orderBy(asc(contacts.createdAt)),
    db.select().from(fieldSources).where(eq(fieldSources.companyId, id)).orderBy(desc(fieldSources.collectedAt)),
    db.select().from(stageEvents).where(eq(stageEvents.companyId, id)).orderBy(desc(stageEvents.createdAt)),
    db.select().from(importRows).where(eq(importRows.companyId, id)).orderBy(desc(importRows.id)),
  ]);
  const leadCampaigns = await db
    .select({ id: campaigns.id, name: campaigns.name })
    .from(campaignCompanies)
    .innerJoin(campaigns, eq(campaigns.id, campaignCompanies.campaignId))
    .where(eq(campaignCompanies.companyId, id));
  return { company, contacts: people, sources, events, importRows: rows, campaigns: leadCampaigns };
}

export async function changeStage(db: Db, id: string, to: Stage, note: string | null, secret: string) {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({ stage: companies.stage })
      .from(companies)
      .where(eq(companies.id, id))
      .for("update");
    if (!current) return false;
    if (current.stage === to) return true;
    // Opt-outs are permanent, and moving a lead there by hand is a real opt-out.
    if (current.stage === "opted_out") return "opted_out" as const;
    if (to === "opted_out") {
      await optOutLead(tx, id, { secret, reason: note || "marked as opted out", actor: "user" });
      return true;
    }
    if (!CONTACTABLE_STAGES.includes(to)) await stopOutreach(tx, [id], `the lead moved to "${to}"`);
    await tx.update(companies).set({ stage: to }).where(eq(companies.id, id));
    await tx.insert(stageEvents).values({ companyId: id, fromStage: current.stage, toStage: to, actor: "user", note });
    return true;
  });
}

/** A line on the lead's timeline. */
export async function addNote(db: Db, id: string, note: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [c] = await tx.select({ stage: companies.stage }).from(companies).where(eq(companies.id, id)).for("update");
    if (!c) return false;
    await tx.insert(stageEvents).values({ companyId: id, fromStage: c.stage, toStage: c.stage, actor: "user", note });
    return true;
  });
}

/** Everything stored about one lead, for an LGPD access request. */
export async function exportLead(db: DbOrTx, id: string, { log = true } = {}) {
  const lead = await getLead(db, id);
  if (!lead) return null;
  const [
    auditRows,
    findingRows,
    scoreRows,
    draftRows,
    messageRows,
    crmRows,
    threads,
    qualification,
    callRows,
    profile,
  ] = await Promise.all([
    db.select().from(audits).where(eq(audits.companyId, id)).orderBy(desc(audits.finishedAt)),
    db.select().from(findings).where(eq(findings.companyId, id)),
    db.select().from(scores).where(eq(scores.companyId, id)).orderBy(desc(scores.createdAt)),
    db.select().from(drafts).where(eq(drafts.companyId, id)).orderBy(desc(drafts.createdAt)),
    db.select().from(messages).where(eq(messages.companyId, id)).orderBy(desc(messages.createdAt)),
    db.select().from(crmLinks).where(eq(crmLinks.companyId, id)),
    db.select().from(conversations).where(eq(conversations.companyId, id)),
    db.select().from(qualifications).where(eq(qualifications.companyId, id)),
    db.select().from(calls).where(eq(calls.companyId, id)).orderBy(desc(calls.startsAt)),
    db.select().from(instagramProfiles).where(eq(instagramProfiles.companyId, id)),
  ]);
  const chat = threads.length
    ? await db
        .select()
        .from(waMessages)
        .where(
          inArray(
            waMessages.conversationId,
            threads.map((t) => t.id),
          ),
        )
        .orderBy(asc(waMessages.seq))
    : [];
  if (log) await logAction(db, "lead.export", { type: "lead", id });
  return {
    exportedAt: new Date().toISOString(),
    ...lead,
    audits: auditRows,
    findings: findingRows,
    scores: scoreRows,
    drafts: draftRows,
    messages: messageRows,
    crm: crmRows,
    conversations: threads.map((t) => ({ ...t, messages: chat.filter((m) => m.conversationId === t.id) })),
    qualification: qualification[0] ?? null,
    calls: callRows,
    instagram: profile[0] ?? null,
  };
}

/**
 * LGPD deletion: removes the company, its contacts, provenance, timeline and
 * the raw import rows that carried its data. With `suppress`, its email,
 * phone, domain and CNPJ are added to the suppression list (as keyed hashes)
 * so it is never imported again, and the CRM is told that it opted out.
 */
export async function deleteLead(
  db: DbOrTx,
  id: string,
  opts: { suppress: boolean; secret: string; actor?: "user" | "system"; fromCrm?: boolean },
) {
  return db.transaction(async (tx) => {
    const [company] = await tx.select().from(companies).where(eq(companies.id, id)).for("update");
    if (!company) return false;
    if (opts.suppress) {
      const keys = await keysOf(tx, [company]);
      for (const key of keys) {
        await tx
          .insert(suppressions)
          .values({
            kind: key.kind,
            valueHash: await hashSuppressionKey(key, opts.secret),
            reason: "lead deleted (LGPD)",
          })
          .onConflictDoNothing();
      }
      if (!opts.fromCrm) await queueCrmSuppressions(tx, keys);
    }
    if (opts.suppress || company.stage === "opted_out") {
      const links = await tx.select().from(crmLinks).where(eq(crmLinks.companyId, id));
      await queueCrmOptOuts(
        tx,
        links.filter((l) => !l.optedOutAt).map((l) => l.externalRef),
      );
    }
    // The calendar's events carry the lead's name, past ones too.
    for (const c of await tx.select().from(calls).where(eq(calls.companyId, id))) {
      if (c.externalId) await queueCalendarRemoval(tx, c.provider, c.externalId);
    }
    await tx.delete(importRows).where(eq(importRows.companyId, id));
    // Cached Places data for this business (audits, findings, sources and campaign links cascade).
    if (company.placeId) {
      await tx.delete(apiCache).where(
        or(
          and(eq(apiCache.provider, "places_details"), eq(apiCache.keyHash, await sha256Hex(company.placeId))),
          // Text Search pages that listed this business (a re-run simply refetches them).
          and(
            eq(apiCache.provider, "places_text_search"),
            sql`${apiCache.response}::text like ${`%${likeEscape(company.placeId)}%`}`,
          ),
        ),
      );
    }
    // Stored assistant chats that used this lead's data, or name it.
    const chats = await tx
      .selectDistinct({ id: assistantMessages.chatId })
      .from(assistantMessages)
      .where(
        or(sql`${assistantMessages.leadIds} ? ${id}`, ilike(assistantMessages.text, `%${likeEscape(company.name)}%`)),
      );
    if (chats.length) {
      await tx.delete(assistantChats).where(
        inArray(
          assistantChats.id,
          chats.map((c) => c.id),
        ),
      );
    }
    await tx.delete(companies).where(eq(companies.id, id));
    await logAction(tx, "lead.delete", { type: "lead", id }, { suppressed: opts.suppress }, opts.actor);
    return true;
  });
}

export async function listSuppressions(db: DbOrTx) {
  return db.select().from(suppressions).orderBy(desc(suppressions.createdAt)).limit(500);
}

export type AddSuppressionResult = { ok: true; optedOut: number } | { ok: false; error: string };

/**
 * Add an opt-out by hand. Existing leads holding that value move to
 * `opted_out` immediately, so nothing downstream can contact them.
 */
export async function addSuppression(
  db: Db,
  input: { kind: (typeof MANUAL_SUPPRESSION_KINDS)[number]; value: string; reason: string },
  secret: string,
): Promise<AddSuppressionResult> {
  const value =
    input.kind === "email"
      ? normalizeEmail(input.value)
      : input.kind === "phone"
        ? normalizePhone(input.value)
        : input.kind === "cnpj"
          ? normalizeCnpj(input.value)
          : input.value
              .trim()
              .toLowerCase()
              .replace(/^www\./, "") || null;
  if (!value) return { ok: false, error: `not a valid ${input.kind}` };

  const valueHash = await hashSuppressionKey({ kind: input.kind, value }, secret);
  return db.transaction(async (tx) => {
    await tx.insert(suppressions).values({ kind: input.kind, valueHash, reason: input.reason }).onConflictDoNothing();
    await queueCrmSuppressions(tx, [{ kind: input.kind, value }]);
    const column = {
      email: companies.email,
      phone: companies.phoneE164,
      domain: companies.domain,
      cnpj: companies.cnpj,
    }[input.kind];
    const contactColumn = input.kind === "email" ? contacts.email : input.kind === "phone" ? contacts.phoneE164 : null;
    const viaContacts = contactColumn
      ? (await tx.select({ id: contacts.companyId }).from(contacts).where(eq(contactColumn, value))).map((r) => r.id)
      : [];
    if (input.kind === "phone") {
      const threads = await tx
        .select({ id: conversations.companyId })
        .from(conversations)
        .where(eq(conversations.phoneE164, value));
      viaContacts.push(...threads.map((t) => t.id));
    }
    const hits = await tx
      .select({ id: companies.id })
      .from(companies)
      .where(
        and(
          sql`${companies.stage} <> 'opted_out'`,
          viaContacts.length ? or(eq(column, value), inArray(companies.id, viaContacts)) : eq(column, value),
        ),
      )
      .for("update");
    // The whole group goes with it (ADR-0006), and anything drafted or queued stops.
    let optedOut = 0;
    for (const hit of hits) {
      optedOut += await optOutLead(tx, hit.id, { secret, reason: `suppression added: ${input.reason}`, actor: "user" });
    }
    await logAction(tx, "suppression.add", { type: "suppression", id: null }, { kind: input.kind, optedOut });
    return { ok: true as const, optedOut };
  });
}

export async function listDedupeQueue(db: DbOrTx) {
  const pending = await db
    .select()
    .from(dedupeCandidates)
    .where(eq(dedupeCandidates.status, "pending"))
    .orderBy(asc(dedupeCandidates.createdAt))
    .limit(100);
  const ids = [...new Set(pending.flatMap((p) => [p.companyA, p.companyB]))];
  const rows = ids.length ? await db.select().from(companies).where(inArray(companies.id, ids)) : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  return pending.flatMap((p) => {
    const a = byId.get(p.companyA);
    const b = byId.get(p.companyB);
    return a && b ? [{ ...p, a, b }] : [];
  });
}

export async function dismissCandidate(db: DbOrTx, id: string) {
  const res = await db
    .update(dedupeCandidates)
    .set({ status: "dismissed", resolvedAt: new Date() })
    .where(and(eq(dedupeCandidates.id, id), eq(dedupeCandidates.status, "pending")))
    .returning({ id: dedupeCandidates.id });
  return res.length > 0;
}

const FILLABLE = [
  "city",
  "cityNormalized",
  "state",
  "cnpj",
  "domain",
  "websiteUrl",
  "phoneE164",
  "email",
  "instagramHandle",
  "niche",
  "notes",
  "legalName",
  "cnae",
  "companySize",
  "openedOn",
] as const;

/**
 * Merge B (the newer lead) into A (the existing one): A keeps its values,
 * empty ones are filled from B, and B's contacts, provenance, timeline and
 * import rows move to A. B is then deleted.
 */
export async function mergeCandidate(db: Db, candidateId: string, secret: string) {
  return db.transaction(async (tx) => {
    const [cand] = await tx
      .select()
      .from(dedupeCandidates)
      .where(and(eq(dedupeCandidates.id, candidateId), eq(dedupeCandidates.status, "pending")))
      .for("update");
    if (!cand) return null;
    const keepId = cand.companyA;
    const dropId = cand.companyB;
    const rows = await tx
      .select()
      .from(companies)
      .where(inArray(companies.id, [keepId, dropId]))
      .for("update");
    const keep = rows.find((r) => r.id === keepId);
    const drop = rows.find((r) => r.id === dropId);
    if (!keep || !drop) return null;

    // The two can hold different contact details, so an opt-out of one goes to both before the data is joined.
    const optedOut = keep.stage === "opted_out" || drop.stage === "opted_out";
    if (optedOut) {
      for (const id of [keepId, dropId]) {
        await optOutLead(tx, id, { secret, reason: "a merged duplicate had opted out", actor: "user" });
      }
    }

    const fill: Partial<Record<(typeof FILLABLE)[number], string>> = {};
    for (const key of FILLABLE) {
      if (keep[key] == null && drop[key] != null) fill[key] = drop[key] as string;
    }

    // Repoint B's other pending pairs to A before B (and its pairs) cascade away.
    const others = await tx
      .select()
      .from(dedupeCandidates)
      .where(
        and(
          eq(dedupeCandidates.status, "pending"),
          or(eq(dedupeCandidates.companyA, dropId), eq(dedupeCandidates.companyB, dropId)),
        ),
      );

    await tx.update(contacts).set({ companyId: keepId }).where(eq(contacts.companyId, dropId));
    await tx
      .update(fieldSources)
      .set({ companyId: keepId, entityId: keepId })
      .where(and(eq(fieldSources.companyId, dropId), eq(fieldSources.entityType, "company")));
    await tx.update(fieldSources).set({ companyId: keepId }).where(eq(fieldSources.companyId, dropId));
    await tx.update(stageEvents).set({ companyId: keepId }).where(eq(stageEvents.companyId, dropId));
    await tx.update(importRows).set({ companyId: keepId }).where(eq(importRows.companyId, dropId));
    // Its scores go with it, but what was written or sent to it is history the kept lead needs.
    await tx.update(drafts).set({ companyId: keepId }).where(eq(drafts.companyId, dropId));
    await tx.update(messages).set({ companyId: keepId }).where(eq(messages.companyId, dropId));
    await tx.update(conversations).set({ companyId: keepId }).where(eq(conversations.companyId, dropId));
    await tx.update(calls).set({ companyId: keepId }).where(eq(calls.companyId, dropId));
    const [known] = await tx.select().from(qualifications).where(eq(qualifications.companyId, keepId));
    if (!known) {
      await tx.update(qualifications).set({ companyId: keepId }).where(eq(qualifications.companyId, dropId));
    }
    if (!(await tx.$count(instagramProfiles, eq(instagramProfiles.companyId, keepId)))) {
      await tx.update(instagramProfiles).set({ companyId: keepId }).where(eq(instagramProfiles.companyId, dropId));
    }
    // The CRM keeps knowing the dropped lead by its old id, so its updates and opt-outs still find the kept one.
    await tx.update(crmLinks).set({ companyId: keepId }).where(eq(crmLinks.companyId, dropId));
    // Branches of the dropped lead now belong to the kept one (and the kept one cannot point at itself).
    await tx
      .update(companies)
      .set({ groupId: sql`case when ${companies.id} = ${keepId} then null else ${keepId}::uuid end` })
      .where(eq(companies.groupId, dropId));
    await tx.delete(companies).where(eq(companies.id, dropId));
    if (Object.keys(fill).length)
      await tx
        .update(companies)
        .set(fill as Partial<typeof companies.$inferInsert>)
        .where(eq(companies.id, keepId));

    for (const o of others) {
      if (o.id === cand.id) continue;
      const a = o.companyA === dropId ? keepId : o.companyA;
      const b = o.companyB === dropId ? keepId : o.companyB;
      if (a === b) continue;
      await tx
        .insert(dedupeCandidates)
        .values({ companyA: a, companyB: b, rule: o.rule, similarity: o.similarity })
        .onConflictDoNothing();
    }

    await tx.insert(stageEvents).values({
      companyId: keepId,
      fromStage: optedOut ? "opted_out" : keep.stage,
      toStage: optedOut ? "opted_out" : keep.stage,
      actor: "user",
      note: `merged duplicate "${drop.name}" (${cand.rule})`,
    });
    // A reply (or any later stage) on the dropped lead carries over, so nobody writes a first message again.
    if (!optedOut && !CONTACTABLE_STAGES.includes(drop.stage) && CONTACTABLE_STAGES.includes(keep.stage)) {
      await stopOutreach(tx, [keepId], `a merged duplicate was already "${drop.stage}"`);
      await tx.update(companies).set({ stage: drop.stage }).where(eq(companies.id, keepId));
      await tx.insert(stageEvents).values({
        companyId: keepId,
        fromStage: keep.stage,
        toStage: drop.stage,
        actor: "user",
        note: `stage of the merged duplicate "${drop.name}"`,
      });
    }
    return keepId;
  });
}

/**
 * "Same group (branch)" from the Duplicates screen: B becomes a branch of A's
 * group. Groups are one level deep: B (and any branches B had) point at the
 * group's main lead. Logged on B's timeline.
 */
export async function groupCandidate(db: Db, candidateId: string) {
  return db.transaction(async (tx) => {
    const [cand] = await tx
      .select()
      .from(dedupeCandidates)
      .where(and(eq(dedupeCandidates.id, candidateId), eq(dedupeCandidates.status, "pending")))
      .for("update");
    if (!cand) return null;
    const rows = await tx
      .select()
      .from(companies)
      .where(inArray(companies.id, [cand.companyA, cand.companyB]))
      .for("update");
    const a = rows.find((r) => r.id === cand.companyA);
    const b = rows.find((r) => r.id === cand.companyB);
    if (!a || !b) return null;
    const headId = a.groupId ?? a.id;
    const [head] = headId === a.id ? [a] : await tx.select().from(companies).where(eq(companies.id, headId));
    if (!head) return null;

    // When B already is the main lead of A's group there is nothing to link.
    if (headId !== b.id) {
      await tx
        .update(companies)
        .set({ groupId: headId })
        .where(or(eq(companies.id, b.id), eq(companies.groupId, b.id)));
    }
    await tx
      .update(dedupeCandidates)
      .set({ status: "grouped", resolvedAt: new Date() })
      .where(eq(dedupeCandidates.id, cand.id));
    await tx.insert(stageEvents).values({
      companyId: b.id,
      fromStage: b.stage,
      toStage: b.stage,
      actor: "user",
      note: `linked as a branch of "${head.name}"`,
    });
    return headId;
  });
}

/** Take a lead out of its group (or, for a main lead, dissolve the group). */
export async function ungroupLead(db: Db, id: string) {
  return db.transaction(async (tx) => {
    const [c] = await tx.select().from(companies).where(eq(companies.id, id)).for("update");
    if (!c) return false;
    const freed = c.groupId
      ? await tx.update(companies).set({ groupId: null }).where(eq(companies.id, id)).returning({ id: companies.id })
      : await tx
          .update(companies)
          .set({ groupId: null })
          .where(eq(companies.groupId, id))
          .returning({ id: companies.id });
    if (freed.length) {
      await tx.insert(stageEvents).values({
        companyId: id,
        fromStage: c.stage,
        toStage: c.stage,
        actor: "user",
        note: c.groupId ? "removed from its group" : `group dissolved (${freed.length} branch(es) unlinked)`,
      });
    }
    return true;
  });
}

/** The lead's group: its main lead and every branch (empty when it is not in a group). */
export async function getGroup(db: DbOrTx, company: { id: string; groupId: string | null }) {
  const headId = company.groupId ?? company.id;
  const members = await db
    .select({
      id: companies.id,
      name: companies.name,
      city: companies.city,
      groupId: companies.groupId,
      stage: companies.stage,
    })
    .from(companies)
    .where(or(eq(companies.id, headId), eq(companies.groupId, headId)))
    .orderBy(companies.name);
  return members.length > 1 ? members : [];
}
