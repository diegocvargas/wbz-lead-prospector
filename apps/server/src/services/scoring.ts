import {
  finalScore,
  type HtmlChecks,
  type InstagramFacts,
  type RuleScores,
  type ScoreAdjustment,
  scoreAdjustmentSchema,
  scoreByRules,
  yearsSince,
} from "@wbz/core";
import { type audits, companies, type DbOrTx, type findings, scores, stageEvents } from "@wbz/db";
import { and, desc, eq, isNotNull, isNull, ne } from "drizzle-orm";
import { latestAudit } from "./audit.ts";
import { queueDrafts } from "./drafts.ts";
import { factsOf, freshProfile } from "./instagram.ts";
import { dispatch, enqueue } from "./jobs.ts";
import { asData, askStructured, campaignOf, LlmBudgetError, LlmOffError, LlmOutputError, sellerBlock } from "./llm.ts";
import type { Runtime } from "./runtime.ts";
import { groupMembers } from "./suppression.ts";

type Company = typeof companies.$inferSelect;
type Audit = typeof audits.$inferSelect;
type Finding = typeof findings.$inferSelect;

export async function latestScore(db: DbOrTx, companyId: string) {
  const [row] = await db
    .select()
    .from(scores)
    .where(eq(scores.companyId, companyId))
    .orderBy(desc(scores.createdAt))
    .limit(1);
  return row ?? null;
}

/** Job: score one audited lead. Rules decide; Haiku adjusts within ±maxAdjust when it is available. */
export async function runScore(rt: Runtime, payload: Record<string, unknown>) {
  const companyId = String(payload.companyId);
  const [company] = await rt.db.select().from(companies).where(eq(companies.id, companyId));
  if (!company || company.stage === "opted_out") return;
  const audit = await latestAudit(rt.db, companyId);
  if (!audit) return;

  const members = await groupMembers(rt.db, company);
  const html = audit.audit.htmlChecks as HtmlChecks | null;
  const cfg = rt.settings.config.scoring;
  const instagram = factsOf(await freshProfile(rt, company));
  const rules = scoreByRules(
    {
      niche: company.niche,
      findings: audit.findings,
      platform: company.platform,
      hasSite: audit.audit.status === "ok",
      hasInstagram: Boolean(company.instagramHandle),
      hasOnlineBooking: Boolean(html?.booking.length),
      hasChatWidget: Boolean(html?.chatWidgets.length),
      rating: company.googleRating,
      reviewCount: company.googleReviewCount,
      locations: members.length || 1,
      domain: company.domain,
      email: company.email,
      instagramFollowers: instagram?.followers ?? null,
      companySize: company.companySize,
      companyYears: yearsSince(company.openedOn, rt.now()),
    },
    cfg,
  );

  const { adjustment, llmStatus } = await adjust(
    rt,
    company,
    audit.audit,
    audit.findings,
    rules,
    members.length,
    instagram,
  );
  const final = finalScore(rules, adjustment, cfg);
  const now = rt.now();

  const alive = await rt.db.transaction(async (tx) => {
    const [current] = await tx
      .select({ stage: companies.stage })
      .from(companies)
      .where(eq(companies.id, companyId))
      .for("update");
    if (!current || current.stage === "opted_out") return false;
    await tx.insert(scores).values({
      companyId,
      auditId: audit.audit.id,
      fitRules: rules.fit,
      payRules: rules.pay,
      breakdown: rules.breakdown,
      ...final,
      llmStatus,
      llmTier: adjustment?.tier ?? null,
      reason: adjustment?.one_line_reason ?? null,
      model: adjustment ? rt.settings.config.models.bulk : null,
      createdAt: now,
    });
    const advance = current.stage === "audited" || current.stage === "discovered";
    await tx
      .update(companies)
      .set({
        tier: final.tier,
        priority: final.priority,
        scoredAt: now,
        ...(advance ? { stage: "scored" as const } : {}),
      })
      .where(eq(companies.id, companyId));
    if (advance) {
      await tx.insert(stageEvents).values({
        companyId,
        fromStage: current.stage,
        toStage: "scored",
        actor: "system",
        note: `tier ${final.tier}, priority ${final.priority}`,
      });
    }
    return true;
  });
  if (!alive) return;

  // Drafts already written stay as they are: a new score only starts drafting for leads that have none.
  if (rt.settings.config.outreach.autoDraftTiers.includes(final.tier)) {
    await queueDrafts(rt, companyId, { onlyIfNone: true });
  }
}

async function adjust(
  rt: Runtime,
  company: Company,
  audit: Audit,
  found: Finding[],
  rules: RuleScores,
  units: number,
  instagram: InstagramFacts | null,
): Promise<{ adjustment: ScoreAdjustment | null; llmStatus: "ok" | "off" | "budget" | "failed" }> {
  const { config } = rt.settings;
  const input = {
    business: company.name,
    niche: company.niche,
    city: company.city,
    platform: company.platform,
    site_status: audit.status,
    has_instagram: Boolean(company.instagramHandle),
    instagram: instagram && { followers: instagram.followers, posts_last_30_days: instagram.posts30d },
    company_size: company.companySize,
    opened_on: company.openedOn,
    google_rating: company.googleRating,
    google_reviews: company.googleReviewCount,
    units,
    review_signals: audit.reviewSignals,
    findings: found.map((f) => ({ code: f.code, severity: f.severity, text: f.text })),
  };
  try {
    const { value } = await askStructured(
      rt,
      {
        purpose: "score",
        model: config.models.bulk,
        companyId: company.id,
        campaignId: await campaignOf(rt.db, company.id),
      },
      {
        system: `${rt.prompts.scoring}\n\n${sellerBlock(rt)}`,
        user: [
          asData("lead", input),
          `Rule scores: fit ${rules.fit}, pay ${rules.pay}, suggested offer ${rules.bestOffer}.`,
          asData("points", rules.breakdown),
        ].join("\n\n"),
        schema: scoreAdjustmentSchema,
        maxTokens: 4000,
        effort: "low",
      },
    );
    return { adjustment: value, llmStatus: "ok" };
  } catch (err) {
    // The rule score is good enough to go on; the lead page shows why there was no adjustment.
    if (err instanceof LlmOffError) return { adjustment: null, llmStatus: "off" };
    if (err instanceof LlmBudgetError) return { adjustment: null, llmStatus: "budget" };
    if (err instanceof LlmOutputError) return { adjustment: null, llmStatus: "failed" };
    throw err; // network or API errors: the job retries
  }
}

/** Queue scoring for one lead (after an audit, or from the lead page). */
export async function queueScore(rt: Runtime, companyId: string, key: string) {
  await enqueue(rt.db, rt.queue, {
    kind: "score_lead",
    key,
    payload: { companyId },
    maxAttempts: rt.settings.config.jobs.maxAttempts,
  });
}

const unscored = and(isNull(companies.scoredAt), isNotNull(companies.lastAuditedAt), ne(companies.stage, "opted_out"));

export async function countUnscored(db: DbOrTx): Promise<number> {
  return db.$count(companies, unscored);
}

/** Leads audited before scoring existed (or whose scoring job died). */
export async function scoreBacklog(rt: Runtime, limit = 500): Promise<number> {
  const rows = await rt.db.select({ id: companies.id }).from(companies).where(unscored).limit(limit);
  const stamp = rt.now().getTime();
  const ids: (string | null)[] = [];
  for (const r of rows) {
    const job = await enqueue(rt.db, null, {
      kind: "score_lead",
      key: `score:backlog:${r.id}:${stamp}`,
      payload: { companyId: r.id },
      maxAttempts: rt.settings.config.jobs.maxAttempts,
    });
    ids.push(job.id);
  }
  await dispatch(rt.queue, ids);
  return rows.length;
}
