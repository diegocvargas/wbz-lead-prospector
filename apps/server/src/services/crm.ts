import {
  buildCrmPush,
  CRM_ABILITIES,
  CRM_SUPPRESSION_KIND,
  type CrmEvent,
  type CrmLead,
  type CrmOwnedStage,
  type CrmSuppression,
  crmAnonymizationsPageSchema,
  crmConflictSchema,
  crmDealsPageSchema,
  crmInvalidSchema,
  crmLeadSchema,
  crmSuppressionsPageSchema,
  crmTokenSchema,
  hashSuppressionKey,
  type SuppressionKind,
  stageFromCrm,
} from "@wbz/core";
import {
  companies,
  contacts,
  crmLinks,
  crmSync,
  type Db,
  type DbOrTx,
  fieldSources,
  jobs,
  qualifications,
  stageEvents,
  suppressions,
  type Tx,
} from "@wbz/db";
import { and, count, desc, eq, inArray, isNull, lt, ne, or, type SQL, sql } from "drizzle-orm";
import type { z } from "zod";
import { logError } from "../lib/log.ts";
import { latestAudit } from "./audit.ts";
import { logAction } from "./audit-log.ts";
import { type CrmLink, linksOf, optOutKey, queueCrmOptOuts, queueCrmPush } from "./crm-links.ts";
import { ApiError } from "./google.ts";
import { DeferJobError, dispatch } from "./jobs.ts";
import { deleteLead } from "./leads.ts";
import type { Runtime } from "./runtime.ts";
import { latestScore } from "./scoring.ts";
import { isSuppressed, optOutLead, stopOutreach } from "./suppression.ts";

const HOUR = 3_600_000;
const OPT_OUT_REASON = "opted out in the CRM";

export const crmEnabled = (rt: Pick<Runtime, "settings">) =>
  Boolean(rt.settings.env.CRM_BASE_URL && rt.settings.env.CRM_API_TOKEN);

// ---- HTTP --------------------------------------------------------------------

type CrmAnswer = { status: number; body: unknown };

/**
 * One call to the CRM. Answers the caller must handle (2xx, 404, 409, 413 and
 * 422) are returned; anything else throws and is retried. Redirects are never
 * followed, so the token can't be sent to another host.
 */
async function call(rt: Runtime, method: "GET" | "PUT" | "POST", path: string, payload?: unknown): Promise<CrmAnswer> {
  const { env, config } = rt.settings;
  if (!crmEnabled(rt)) throw new DeferJobError(new Date(rt.now().getTime() + HOUR), "the CRM is not configured");
  const res = await rt.http(`${env.CRM_BASE_URL}/api/v1${path}`, {
    method,
    redirect: "manual",
    signal: AbortSignal.timeout(config.crm.timeoutMs),
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${env.CRM_API_TOKEN}`,
      ...(payload === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
  if (res.ok || [404, 409, 413, 422].includes(res.status)) {
    return { status: res.status, body: await res.json().catch(() => null) };
  }
  await res.body?.cancel();
  if (res.status === 429) {
    const seconds = Number(res.headers.get("Retry-After")) || 60;
    throw new DeferJobError(new Date(rt.now().getTime() + Math.min(seconds, 3600) * 1000), "the CRM's rate limit");
  }
  const hint = res.status === 401 || res.status === 403 ? " (check CRM_API_TOKEN and its permissions)" : "";
  throw new ApiError("crm", res.status, `The CRM answered HTTP ${res.status}${hint}`);
}

function parse<T extends z.ZodType>(schema: T, answer: CrmAnswer): z.infer<T> {
  const parsed = schema.safeParse(answer.body);
  if (parsed.success) return parsed.data;
  // Paths only: the values may be personal data.
  const fields = parsed.error.issues.map((i) => i.path.join(".") || "body").join(", ");
  throw new ApiError("crm", answer.status, `Unexpected answer from the CRM (${fields})`.slice(0, 300));
}

/** Reads the token's permissions, for the "Test connection" button. */
export async function testCrm(rt: Runtime): Promise<{ ok: boolean; text: string }> {
  try {
    const answer = await call(rt, "GET", "/token");
    if (answer.status !== 200) return { ok: false, text: `The CRM answered HTTP ${answer.status}.` };
    const token = parse(crmTokenSchema, answer);
    const missing = CRM_ABILITIES.filter((a) => !token.abilities.includes(a));
    if (missing.length) return { ok: false, text: `The token works but lacks: ${missing.join(", ")}.` };
    const until = token.expires_at ? ` The token expires on ${token.expires_at.slice(0, 10)}.` : "";
    return { ok: true, text: `Connected to ${token.company.name}.${until}` };
  } catch (err) {
    return { ok: false, text: `Could not connect: ${err instanceof Error ? err.message : "unknown error"}` };
  }
}

// ---- Sending leads -------------------------------------------------------------

/**
 * When the lead last changed in a way the CRM should see, at the precision of
 * a JS Date. `companies.id` is written out because Drizzle drops the table
 * name in single-table queries, and `id` would then mean the contact's.
 */
const VERSION = sql<Date>`date_trunc('milliseconds', greatest(${companies.updatedAt},
  (select max(ct.updated_at) from contacts ct where ct.company_id = companies.id)))`.mapWith(companies.updatedAt);

/**
 * Queue what the CRM does not know yet: leads that reached a stage it cares
 * about, linked leads that changed, and opt-outs. Comparing versions here
 * means no other service has to remember to tell the CRM.
 */
export async function sweepCrm(rt: Runtime, limit = 50): Promise<number> {
  const { autoPushStages } = rt.settings.config.crm;
  const links = sql`(select max(l.queued_version) from crm_links l where l.company_id = companies.id)`;
  const linked = sql`exists (select 1 from crm_links l where l.company_id = companies.id)`;
  const auto = autoPushStages.length
    ? // Branches are reached through the group's main lead (ADR-0006).
      and(isNull(companies.groupId), inArray(companies.stage, autoPushStages))
    : sql`false`;
  const due = await rt.db
    .select({ id: companies.id, version: VERSION })
    .from(companies)
    .where(
      and(
        ne(companies.stage, "opted_out"),
        sql`case when ${linked} then ${VERSION} > coalesce(${links}, '-infinity'::timestamptz) else ${auto} end`,
      ),
    )
    .orderBy(companies.updatedAt)
    .limit(limit);
  const jobIds: (string | null)[] = [];
  for (const lead of due) {
    jobIds.push(await rt.db.transaction((tx) => queueCrmPush(tx, lead, lead.version)));
  }

  const optOuts = await rt.db
    .select({ externalRef: crmLinks.externalRef })
    .from(crmLinks)
    .innerJoin(companies, eq(companies.id, crmLinks.companyId))
    .where(and(eq(companies.stage, "opted_out"), isNull(crmLinks.optOutQueuedAt), isNull(crmLinks.optedOutAt)))
    .limit(limit);
  if (optOuts.length) {
    const refs = optOuts.map((o) => o.externalRef);
    jobIds.push(
      ...(await rt.db.transaction(async (tx) => {
        await tx.update(crmLinks).set({ optOutQueuedAt: rt.now() }).where(inArray(crmLinks.externalRef, refs));
        return queueCrmOptOuts(tx, refs);
      })),
    );
  }
  await dispatch(rt.queue, jobIds);
  return jobIds.length;
}

export type SendResult = { ok: true } | { ok: false; status: 404 | 409; error: string };

/** The "Send to the CRM" button. After it, the lead stays in sync by itself. */
export async function sendToCrm(rt: Runtime, companyId: string): Promise<SendResult> {
  const conflict = (error: string): SendResult => ({ ok: false, status: 409, error });
  if (!crmEnabled(rt)) return conflict("Set CRM_BASE_URL and CRM_API_TOKEN first.");
  const [row] = await rt.db
    .select({ company: companies, version: VERSION })
    .from(companies)
    .where(eq(companies.id, companyId));
  if (!row) return { ok: false, status: 404, error: "Not found" };
  const { company, version } = row;
  if (company.stage === "opted_out" || (await isSuppressed(rt.db, company, rt.settings.env.SUPPRESSION_SECRET))) {
    return conflict("This lead opted out; it is not sent to the CRM.");
  }
  if (company.groupId) return conflict("This lead is a branch. Send the group's main lead instead.");
  const jobId = await rt.db.transaction(async (tx) => {
    const id = await queueCrmPush(tx, company, version, String(Math.floor(rt.now().getTime() / 60_000)));
    if (id) await logAction(tx, "crm.send_by_hand", { type: "lead", id: companyId });
    return id;
  });
  await dispatch(rt.queue, [jobId]);
  return { ok: true };
}

/** Job: send the lead as it is now. Safe to repeat: the CRM upserts on the reference. */
export async function runCrmPush(rt: Runtime, payload: Record<string, unknown>) {
  const externalRef = String(payload.externalRef);
  const { env } = rt.settings;
  const [row] = await rt.db
    .select({ company: companies, version: VERSION })
    .from(crmLinks)
    .innerJoin(companies, eq(companies.id, crmLinks.companyId))
    .where(eq(crmLinks.externalRef, externalRef));
  // Opted out or deleted since. An earlier attempt may have created the client after the opt-out job looked for it.
  if (!row || row.company.stage === "opted_out") {
    if (row || (await optOutWanted(rt.db, externalRef))) await runCrmOptOut(rt, { externalRef });
    return;
  }
  const { company, version } = row;
  const update = (set: Partial<typeof crmLinks.$inferInsert>) =>
    rt.db.update(crmLinks).set(set).where(eq(crmLinks.externalRef, externalRef));

  if (await isSuppressed(rt.db, company, env.SUPPRESSION_SECRET)) {
    await update({ status: "rejected", lastError: "Not sent: it is on the opt-out list." });
    return;
  }

  let answer: CrmAnswer;
  try {
    answer = await call(rt, "PUT", `/leads/${externalRef}`, await pushPayload(rt, company, version));
  } catch (err) {
    await update({ lastError: (err instanceof Error ? err.message : "Unknown error").slice(0, 300) });
    throw err;
  }

  if (answer.status === 409) {
    const { candidates } = parse(crmConflictSchema, answer);
    await update({
      status: "conflict",
      lastError: "The CRM already has a client that may be the same business.",
      conflictClientIds: candidates.slice(0, 10).map((c) => c.client_id),
    });
    return;
  }
  if (answer.status !== 200 && answer.status !== 201) {
    const { errors } = crmInvalidSchema.catch({ errors: {} }).parse(answer.body);
    const fields = Object.keys(errors).join(", ");
    await update({
      status: "rejected",
      lastError: `The CRM refused it: HTTP ${answer.status}${fields ? ` (${fields})` : ""}`.slice(0, 300),
    });
    return;
  }

  const lead = parse(crmLeadSchema, answer);
  const changedMeanwhile = await rt.db.transaction(async (tx) => {
    const [current] = await tx.select().from(companies).where(eq(companies.id, company.id)).for("update");
    const [link] = await tx.select().from(crmLinks).where(eq(crmLinks.externalRef, externalRef)).for("update");
    if (!current || !link) return "gone" as const;
    await saveLead(tx, rt, link, lead);
    if (!link.pushedAt) await logAction(tx, "crm.sent", { type: "lead", id: current.id }, {}, "system");
    if (lead.opted_out || lead.ignored) {
      await optOutFromCrm(tx, rt, link);
      return null;
    }
    if (current.stage === "opted_out") return "opted_out" as const;
    // Linked to a client that already had a deal: the lead starts from where the CRM is.
    if (lead.linked_existing) await moveLead(tx, current, lead.prospector_stage);
    return null;
  });
  // The opt-out job may have run before the CRM had the lead, and found nothing to block.
  if (changedMeanwhile === "opted_out" || (changedMeanwhile === "gone" && (await optOutWanted(rt.db, externalRef)))) {
    await runCrmOptOut(rt, { externalRef });
  }
}

async function optOutWanted(db: DbOrTx, externalRef: string): Promise<boolean> {
  const [job] = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(eq(jobs.idempotencyKey, optOutKey(externalRef)));
  return Boolean(job);
}

async function pushPayload(rt: Runtime, company: typeof companies.$inferSelect, version: Date) {
  const [people, sources, score, audit, [qualification]] = await Promise.all([
    rt.db.select().from(contacts).where(eq(contacts.companyId, company.id)).orderBy(contacts.createdAt),
    rt.db
      .select()
      .from(fieldSources)
      .where(and(eq(fieldSources.companyId, company.id), eq(fieldSources.entityType, "company")))
      .orderBy(desc(fieldSources.collectedAt)),
    latestScore(rt.db, company.id),
    latestAudit(rt.db, company.id),
    rt.db.select().from(qualifications).where(eq(qualifications.companyId, company.id)),
  ]);
  const base = rt.settings.env.PUBLIC_BASE_URL;
  return buildCrmPush({
    company,
    contacts: people,
    sources,
    score,
    findings: audit?.findings ?? [],
    qualification: qualification ?? null,
    prospectorUrl: base ? `${base}/leads/${company.id}` : null,
    occurredAt: version,
  });
}

async function saveLead(tx: Tx, rt: Runtime, link: CrmLink, lead: CrmLead) {
  const base = rt.settings.env.CRM_BASE_URL;
  await tx
    .update(crmLinks)
    .set({
      status: "synced",
      lastError: null,
      conflictClientIds: [],
      pushedAt: rt.now(),
      clientId: lead.client_id,
      dealId: lead.deal_id,
      crmStage: lead.stage,
      valueCents: lead.value_cents,
      currency: lead.currency,
      // Shown as a link, so only an address of the CRM itself.
      url: base && lead.url && URL.canParse(lead.url) && new URL(lead.url).origin === base ? lead.url : null,
    })
    .where(eq(crmLinks.externalRef, link.externalRef));
}

/** Job: block the clients that hold any of these hashes, including those added by hand in the CRM. */
async function sendSuppressions(rt: Runtime, payload: Record<string, unknown>, jobId: string) {
  // Without a CRM there is nobody to tell, and the hashes must not wait here for one.
  if (crmEnabled(rt)) {
    const answer = await call(rt, "POST", "/suppressions", {
      opted_out_at: payload.optedOutAt,
      identifiers: payload.identifiers,
    });
    if (answer.status !== 200) {
      throw new ApiError("crm", answer.status, `The CRM answered HTTP ${answer.status} to a list of opt-outs`);
    }
  }
  // A plain SHA-256 of a phone can be reversed by trying them all, so it is not kept.
  await rt.db.update(jobs).set({ payload: {} }).where(eq(jobs.id, jobId));
}

/** Job: record the opt-out in the CRM. The lead may already be gone here. */
export async function runCrmOptOut(rt: Runtime, payload: Record<string, unknown>, job?: { id: string }) {
  // Sent already, but the worker stopped before the job was marked as done.
  if (!payload.externalRef && !payload.identifiers) return;
  if (payload.identifiers && job) return sendSuppressions(rt, payload, job.id);
  const externalRef = String(payload.externalRef);
  const answer = await call(rt, "POST", `/leads/${externalRef}/opt-out`);
  // 404: the CRM never got this lead, so there is nothing to block there.
  if (answer.status !== 200 && answer.status !== 404) {
    throw new ApiError("crm", answer.status, `The CRM answered HTTP ${answer.status} to an opt-out`);
  }
  const [link] = await rt.db.select().from(crmLinks).where(eq(crmLinks.externalRef, externalRef));
  if (!link) return;
  // Never linked because of a possible duplicate: that client is still open to contact there.
  const byHand = answer.status === 404 && link.conflictClientIds.length > 0;
  await rt.db
    .update(crmLinks)
    .set(
      byHand
        ? {
            lastError:
              "This lead opted out. If one of these CRM clients is the same business and is still open to contact, record it there.",
          }
        : { optedOutAt: rt.now(), lastError: null },
    )
    .where(eq(crmLinks.externalRef, externalRef));
}

// ---- What the CRM tells us -------------------------------------------------------

/** Move the lead to where the CRM's deal is. Going back is allowed: from the proposal on, the CRM decides. */
async function moveLead(tx: Tx, company: typeof companies.$inferSelect, target: CrmOwnedStage | null) {
  const to = stageFromCrm(company.stage, target);
  if (!to) return;
  await stopOutreach(tx, [company.id], `the lead moved to "${to}" in the CRM`);
  await tx.update(companies).set({ stage: to }).where(eq(companies.id, company.id));
  await tx.insert(stageEvents).values({
    companyId: company.id,
    fromStage: company.stage,
    toStage: to,
    actor: "system",
    note: "deal moved in the CRM",
  });
}

async function optOutFromCrm(tx: Tx, rt: Pick<Runtime, "settings" | "now">, link: CrmLink) {
  await optOutLead(tx, link.companyId, {
    secret: rt.settings.env.SUPPRESSION_SECRET,
    reason: OPT_OUT_REASON,
    actor: "system",
    fromCrm: true,
  });
  await tx.update(crmLinks).set({ optedOutAt: rt.now() }).where(eq(crmLinks.externalRef, link.externalRef));
}

/** Lock the lead, then its link: the same order everywhere. */
async function lockLink(tx: Tx, externalRef: string) {
  const [ref] = await tx
    .select({ companyId: crmLinks.companyId })
    .from(crmLinks)
    .where(eq(crmLinks.externalRef, externalRef));
  if (!ref) return null;
  const [company] = await tx.select().from(companies).where(eq(companies.id, ref.companyId)).for("update");
  const [link] = await tx.select().from(crmLinks).where(eq(crmLinks.externalRef, externalRef)).for("update");
  return company && link ? { company, link } : null;
}

interface DealChange {
  externalRef: string;
  dealId: number;
  crmStage: string;
  target: CrmOwnedStage | null;
  valueCents: number;
  currency: string;
  changedAt: Date;
}

/**
 * Apply a deal's stage once. A repeated or late report is ignored by its
 * time, so a webhook retry or the regular reading never undoes a newer move.
 */
async function applyDeal(tx: Tx, change: DealChange): Promise<boolean> {
  const found = await lockLink(tx, change.externalRef);
  if (!found) return false;
  const { company, link } = found;
  const last = link.crmStageChangedAt?.getTime() ?? Number.NEGATIVE_INFINITY;
  const at = change.changedAt.getTime();
  // The CRM's times are in whole seconds, so two moves can share one.
  if (at < last || (at === last && change.crmStage === link.crmStage)) return false;
  await tx
    .update(crmLinks)
    .set({
      dealId: change.dealId,
      crmStage: change.crmStage,
      crmStageChangedAt: change.changedAt,
      valueCents: change.valueCents,
      currency: change.currency,
    })
    .where(eq(crmLinks.externalRef, link.externalRef));
  await moveLead(tx, company, change.target);
  return true;
}

/**
 * A verified webhook. Applying one twice changes nothing, so deliveries need
 * no log of their own. Returns false for a lead this app does not have.
 */
export async function applyCrmEvent(rt: Pick<Runtime, "db" | "settings" | "now">, event: CrmEvent): Promise<boolean> {
  return rt.db.transaction(async (tx) => {
    if (event.type === "deal.stage_changed") {
      const d = event.data;
      return applyDeal(tx, {
        externalRef: d.external_ref,
        dealId: d.deal_id,
        crmStage: d.stage_to,
        target: d.prospector_stage,
        valueCents: d.value_cents,
        currency: d.currency,
        changedAt: d.changed_at,
      });
    }
    const found = await lockLink(tx, event.data.external_ref);
    if (!found) return false;
    await optOutFromCrm(tx, rt, found.link);
    if (event.type === "client.anonymized") {
      // The person asked for erasure (LGPD, art. 18): this copy goes too, and only the block stays.
      await deleteLead(tx, found.company.id, {
        suppress: true,
        secret: rt.settings.env.SUPPRESSION_SECRET,
        actor: "system",
        fromCrm: true,
      });
    }
    return true;
  });
}

// ---- Reading the CRM on a schedule -------------------------------------------------

const SYNC_ID = "crm";
const MAX_PAGES = 20;
/** Each lost deal costs one more call, and a page must fit in the CRM's 60 requests a minute. */
const DEALS_PER_PAGE = 40;
/** Read a little before the last row seen, for rows committed out of order. Repeats are no-ops. */
const OVERLAP_MS = 5 * 60_000;
/** Erasures are read from a day before the last complete reading, which allows for clocks that differ. */
const ERASURE_OVERLAP_MS = 24 * HOUR;

/**
 * Safety net for webhooks (stages, opt-outs and erasures), and the only source
 * of opt-outs from clients the Prospector never sent. Runs from the cron at most every `crm.pullMinutes`.
 */
export async function pullCrm(rt: Runtime, opts: { now?: boolean } = {}): Promise<"skipped" | "ok" | "failed"> {
  const startedBefore = new Date(rt.now().getTime() - rt.settings.config.crm.pullMinutes * 60_000);
  await rt.db.insert(crmSync).values({ id: SYNC_ID }).onConflictDoNothing();
  const [state] = await rt.db
    .update(crmSync)
    .set({ startedAt: rt.now() })
    .where(
      and(
        eq(crmSync.id, SYNC_ID),
        opts.now ? undefined : or(isNull(crmSync.startedAt), lt(crmSync.startedAt, startedBefore)),
      ),
    )
    .returning();
  if (!state) return "skipped";
  const save = (set: Partial<typeof crmSync.$inferInsert>) =>
    rt.db.update(crmSync).set(set).where(eq(crmSync.id, SYNC_ID));
  try {
    await eachPage(rt, "/suppressions", "since", 500, state.suppressionsSince, crmSuppressionsPageSchema, async (p) => {
      await rt.db.transaction((tx) => addCrmSuppressions(tx, rt, p.data));
      const last = p.data.at(-1);
      if (last) await save({ suppressionsSince: last.created_at });
    });
    await eachPage(rt, "/deals", "updated_since", DEALS_PER_PAGE, state.dealsSince, crmDealsPageSchema, async (p) => {
      for (const d of p.data) {
        if (!d.external_ref) continue;
        const externalRef = d.external_ref;
        await rt.db.transaction((tx) =>
          applyDeal(tx, {
            externalRef,
            dealId: d.deal_id,
            crmStage: d.stage,
            target: d.prospector_stage,
            valueCents: d.value_cents,
            currency: d.currency,
            changedAt: d.stage_changed_at,
          }),
        );
        // An opt-out closes the deal as lost, and may match none of our values. Ask, even if the move was known.
        if (d.prospector_stage === "lost") await checkOptOut(rt, externalRef);
      }
      const last = p.data.at(-1);
      if (last) await save({ dealsSince: last.updated_at });
    });
    const erasedSince = state.succeededAt && new Date(state.succeededAt.getTime() - ERASURE_OVERLAP_MS);
    await eachPage(rt, "/anonymizations", "since", 500, erasedSince, crmAnonymizationsPageSchema, async (p) => {
      for (const { external_ref } of p.data) {
        await applyCrmEvent(rt, { type: "client.anonymized", data: { external_ref } });
      }
    });
    await save({ succeededAt: rt.now(), lastError: null });
    return "ok";
  } catch (err) {
    logError(err, { step: "crm_pull" });
    await save({ lastError: (err instanceof Error ? err.message : "Unknown error").slice(0, 300) });
    return "failed";
  }
}

async function eachPage<T extends { data: unknown[]; next_cursor: string | null }>(
  rt: Runtime,
  path: string,
  sinceParam: string,
  limit: number,
  since: Date | null,
  schema: z.ZodType<T>,
  use: (page: T) => Promise<void>,
) {
  let cursor: string | null = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const query = new URLSearchParams({ limit: String(limit) });
    if (since) query.set(sinceParam, new Date(since.getTime() - OVERLAP_MS).toISOString());
    if (cursor) query.set("cursor", cursor);
    const answer = await call(rt, "GET", `${path}?${query}`);
    if (answer.status !== 200) throw new ApiError("crm", answer.status, `The CRM answered HTTP ${answer.status}`);
    const page = parse(schema, answer) as T;
    await use(page);
    cursor = page.next_cursor;
    if (!cursor) return;
  }
}

async function checkOptOut(rt: Runtime, externalRef: string) {
  const [link] = await rt.db.select().from(crmLinks).where(eq(crmLinks.externalRef, externalRef));
  if (!link || link.optedOutAt) return;
  const answer = await call(rt, "GET", `/leads/${externalRef}`);
  if (answer.status !== 200 || !parse(crmLeadSchema, answer).opted_out) return;
  await rt.db.transaction(async (tx) => {
    const found = await lockLink(tx, externalRef);
    if (found) await optOutFromCrm(tx, rt, found.link);
  });
}

/** Add the CRM's opt-outs to the list, and opt out the leads that hold one of the values. */
async function addCrmSuppressions(tx: Tx, rt: Runtime, items: CrmSuppression[]) {
  const secret = rt.settings.env.SUPPRESSION_SECRET;
  const fresh: Record<SuppressionKind, string[]> = { email: [], phone: [], domain: [], cnpj: [], whatsapp: [] };
  for (const item of items) {
    const kind = CRM_SUPPRESSION_KIND[item.type];
    if (!kind) continue;
    // Keyed again before it is stored: a plain SHA-256 of a phone can be reversed by trying them all.
    const valueHash = await hashSuppressionKey({ kind, value: item.hash }, secret);
    const [added] = await tx
      .insert(suppressions)
      .values({ kind, valueHash, reason: OPT_OUT_REASON })
      .onConflictDoNothing()
      .returning({ id: suppressions.id });
    if (added) fresh[kind].push(item.hash);
  }

  const sha = (column: SQL) => sql`encode(sha256(convert_to(lower(${column}), 'UTF8')), 'hex')`;
  const byCompany: SQL[] = [];
  const byContact: SQL[] = [];
  if (fresh.email.length) {
    byCompany.push(inArray(sha(sql`${companies.email}`), fresh.email));
    byContact.push(inArray(sha(sql`${contacts.email}`), fresh.email));
  }
  if (fresh.phone.length) {
    byCompany.push(inArray(sha(sql`${companies.phoneE164}`), fresh.phone));
    byContact.push(inArray(sha(sql`${contacts.phoneE164}`), fresh.phone));
  }
  if (fresh.domain.length) byCompany.push(inArray(sha(sql`${companies.domain}`), fresh.domain));
  if (fresh.cnpj.length) byCompany.push(inArray(sha(sql`${companies.cnpj}`), fresh.cnpj));

  const ids = new Set<string>();
  if (byCompany.length) {
    const rows = await tx
      .select({ id: companies.id })
      .from(companies)
      .where(and(ne(companies.stage, "opted_out"), or(...byCompany)));
    for (const r of rows) ids.add(r.id);
  }
  if (byContact.length) {
    const rows = await tx
      .select({ id: contacts.companyId })
      .from(contacts)
      .where(or(...byContact));
    for (const r of rows) ids.add(r.id);
  }
  for (const id of ids) await optOutLead(tx, id, { secret, reason: OPT_OUT_REASON, actor: "system", fromCrm: true });
}

/** Every minute, from the cron. Never throws, so a CRM outage does not stop the other scheduled work. */
export async function crmTick(rt: Runtime) {
  if (!crmEnabled(rt)) return;
  try {
    await sweepCrm(rt);
    await pullCrm(rt);
  } catch (err) {
    logError(err, { step: "crm_tick" });
  }
}

// ---- CRM screen ----------------------------------------------------------------

export async function crmOverview(db: Db) {
  const [counts, problems, [sync]] = await Promise.all([
    db.select({ status: crmLinks.status, n: count() }).from(crmLinks).groupBy(crmLinks.status),
    db
      .select({ link: crmLinks, companyName: companies.name })
      .from(crmLinks)
      .innerJoin(companies, eq(companies.id, crmLinks.companyId))
      .where(sql`${crmLinks.lastError} is not null`)
      .orderBy(desc(crmLinks.updatedAt))
      .limit(100),
    db.select().from(crmSync).where(eq(crmSync.id, SYNC_ID)),
  ]);
  return {
    counts: Object.fromEntries(counts.map((c) => [c.status, c.n])) as Partial<Record<CrmLink["status"], number>>,
    problems,
    sync: sync ?? null,
  };
}

export { type CrmLink, linksOf };
