import {
  discoverySchema,
  discoveryUrl,
  graphErrorSchema,
  INSTAGRAM_FINDINGS,
  type InstagramFacts,
  type InstagramProfile,
  instagramFindings,
  normalizeDomain,
  normalizeInstagramHandle,
  readProfile,
  siteFromProfile,
} from "@wbz/core";
import { companies, type Db, type DbOrTx, fieldSources, findings, instagramProfiles } from "@wbz/db";
import { and, eq, gte, inArray, isNull } from "drizzle-orm";
import { latestAudit } from "./audit.ts";
import { ApiError } from "./google.ts";
import { DeferJobError, enqueue } from "./jobs.ts";
import type { Runtime } from "./runtime.ts";
import { queueScore } from "./scoring.ts";

/**
 * Instagram, only through Meta's Business Discovery endpoint (CLAUDE.md: no
 * scraping). ADR-0012.
 */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** Too many calls: for the app, the user, or this kind of request. */
const LIMIT_CODES = [4, 17, 32, 613, 80002];
/** Meta's answers for "no such professional account", which it also gives for personal and age-gated ones. */
const isNotFound = (code?: number, subcode?: number | null) => code === 110 || subcode === 2207013;

export const instagramEnabled = (rt: Pick<Runtime, "settings">) => Boolean(rt.settings.env.INSTAGRAM_ACCESS_TOKEN);

export async function getProfile(db: DbOrTx, companyId: string) {
  const [row] = await db.select().from(instagramProfiles).where(eq(instagramProfiles.companyId, companyId));
  return row ?? null;
}
export type ProfileRow = NonNullable<Awaited<ReturnType<typeof getProfile>>>;

/** The stored profile when it is of this handle and recent enough to use, else null. */
export async function freshProfile(rt: Runtime, company: { id: string; instagramHandle: string | null }) {
  const row = await getProfile(rt.db, company.id);
  const oldest = rt.now().getTime() - rt.settings.config.instagram.refreshDays * DAY_MS;
  return row && row.handle === company.instagramHandle && row.fetchedAt.getTime() >= oldest ? row : null;
}

export const factsOf = (row: ProfileRow | null): InstagramFacts | null => (row?.status === "ok" ? row : null);

export async function queueLookup(rt: Runtime, companyId: string, key: string, force = false) {
  return enqueue(rt.db, rt.queue, {
    kind: "instagram_lookup",
    key,
    payload: { companyId, force },
    maxAttempts: rt.settings.config.jobs.maxAttempts,
  });
}

/** Null = Meta knows no public business or creator profile by that name. */
async function fetchProfile(rt: Runtime, handle: string): Promise<InstagramProfile | null> {
  const { env, config } = rt.settings;
  const res = await rt.http(discoveryUrl(config.instagram.graphVersion, env.INSTAGRAM_USER_ID as string, handle), {
    redirect: "manual",
    signal: AbortSignal.timeout(config.instagram.timeoutMs),
    headers: { Authorization: `Bearer ${env.INSTAGRAM_ACCESS_TOKEN}` },
  });
  const body: unknown = await res.json().catch(() => null);
  if (res.ok) return readProfile(discoverySchema.parse(body), rt.now());
  // Only the numbers: Meta's message can repeat the request.
  const error = graphErrorSchema.safeParse(body).data?.error;
  if (isNotFound(error?.code, error?.error_subcode)) return null;
  if (res.status === 429 || (error && LIMIT_CODES.includes(error.code))) {
    throw new DeferJobError(new Date(rt.now().getTime() + HOUR_MS), "Instagram's hourly limit was reached");
  }
  const detail = `HTTP ${res.status}${error ? `, code ${error.code}` : ""}`;
  if (error?.code === 190)
    throw new ApiError("instagram", res.status, `Instagram refused the access token (${detail})`);
  throw new ApiError("instagram", res.status, `Instagram refused the request (${detail})`);
}

/**
 * Job: read one profile and turn it into findings on the latest audit. It
 * always ends with the lead scored, with or without the profile. When the
 * bio links to a site we did not know, that site is audited next.
 */
export async function runInstagramLookup(rt: Runtime, payload: Record<string, unknown>, job: { id: string }) {
  const companyId = String(payload.companyId);
  const [company] = await rt.db.select().from(companies).where(eq(companies.id, companyId));
  if (!company?.instagramHandle || company.stage === "opted_out" || !instagramEnabled(rt)) return;
  const cfg = rt.settings.config.instagram;
  const now = rt.now();
  const handle = company.instagramHandle;

  if (payload.force || !(await freshProfile(rt, company))) {
    let profile: InstagramProfile | null;
    try {
      const lastHour = gte(instagramProfiles.fetchedAt, new Date(now.getTime() - HOUR_MS));
      if ((await rt.db.$count(instagramProfiles, lastHour)) >= cfg.maxPerHour) {
        throw new DeferJobError(new Date(now.getTime() + HOUR_MS / 4), "instagram.maxPerHour was reached");
      }
      profile = await fetchProfile(rt, handle);
    } catch (err) {
      // Nobody waits for Instagram: the lead is scored now, and again when the profile arrives.
      await queueScore(rt, companyId, `score:${companyId}:without:${job.id}`);
      throw err;
    }
    const site = profile && !company.websiteUrl ? siteFromProfile(profile) : null;
    await saveProfile(rt.db, companyId, handle, profile, site, now);
    if (site) {
      await enqueue(rt.db, rt.queue, {
        kind: "audit_lead",
        key: `audit:instagram:${companyId}:${now.getTime()}`,
        payload: { companyId },
        maxAttempts: rt.settings.config.jobs.maxAttempts,
      });
      return; // The audit scores it.
    }
  }

  const audit = await latestAudit(rt.db, companyId);
  if (!audit) return;
  const facts = factsOf(await getProfile(rt.db, companyId));
  const found = facts ? instagramFindings(facts, audit.audit.status, cfg) : [];
  await rt.db.transaction(async (tx) => {
    await tx
      .delete(findings)
      .where(and(eq(findings.auditId, audit.audit.id), inArray(findings.code, [...INSTAGRAM_FINDINGS])));
    if (found.length) {
      await tx.insert(findings).values(found.map((f) => ({ ...f, auditId: audit.audit.id, companyId })));
    }
  });
  await queueScore(rt, companyId, `score:${companyId}:${job.id}`);
}

async function saveProfile(
  db: Db,
  companyId: string,
  handle: string,
  profile: InstagramProfile | null,
  site: string | null,
  now: Date,
) {
  const values = {
    status: profile ? ("ok" as const) : ("not_found" as const),
    handle,
    bio: profile?.bio ?? null,
    website: profile?.website ?? null,
    followers: profile?.followers ?? null,
    mediaCount: profile?.mediaCount ?? null,
    lastPostAt: profile?.lastPostAt ?? null,
    posts30d: profile?.posts30d ?? 0,
    fetchedAt: now,
  };
  await db.transaction(async (tx) => {
    await tx
      .insert(instagramProfiles)
      .values({ companyId, ...values })
      .onConflictDoUpdate({ target: instagramProfiles.companyId, set: values });
    if (!site) return;
    const [set] = await tx
      .update(companies)
      .set({ websiteUrl: site, domain: normalizeDomain(site) })
      .where(and(eq(companies.id, companyId), isNull(companies.websiteUrl)))
      .returning({ id: companies.id });
    if (set) await tx.insert(fieldSources).values(sourceRow(companyId, "websiteUrl", site, "instagram", `@${handle}`));
  });
}

const sourceRow = (
  companyId: string,
  field: string,
  value: string,
  source: "instagram" | "manual_form",
  sourceRef: string | null,
) => ({ companyId, entityType: "company" as const, entityId: companyId, field, value, source, sourceRef });

/** The operator types or corrects the handle on the lead page. */
export async function setInstagramHandle(rt: Runtime, companyId: string, input: string) {
  const handle = normalizeInstagramHandle(input);
  if (!handle) return { ok: false as const, error: "That is not an Instagram handle." };
  const ok = await rt.db.transaction(async (tx) => {
    const [c] = await tx.select().from(companies).where(eq(companies.id, companyId)).for("update");
    if (!c || c.stage === "opted_out") return false;
    if (c.instagramHandle !== handle) {
      await tx.update(companies).set({ instagramHandle: handle }).where(eq(companies.id, companyId));
      await tx.insert(fieldSources).values(sourceRow(companyId, "instagramHandle", handle, "manual_form", null));
      await tx.delete(instagramProfiles).where(eq(instagramProfiles.companyId, companyId));
    }
    return true;
  });
  if (!ok) return { ok: false as const, error: "This lead can't be changed." };
  const enabled = instagramEnabled(rt);
  if (enabled) await queueLookup(rt, companyId, `instagram:${companyId}:${rt.now().getTime()}`, true);
  return { ok: true as const, handle, queued: enabled };
}
