import {
  type AuditFacts,
  type AuditStatus,
  buildFindings,
  extractHtmlChecks,
  type HtmlChecks,
  isFreeMail,
  normalizeText,
  type PageSpeedResult,
  pageEmails,
  pageText,
  pickBusinessEmail,
  soleCnpjIn,
} from "@wbz/core";
import { audits, campaignCompanies, companies, fieldSources, findings, stageEvents } from "@wbz/db";
import { and, desc, eq, isNull } from "drizzle-orm";
import { logError } from "../lib/log.ts";
import { SafeFetchError, safeFetch } from "../lib/safe-fetch.ts";
import { BudgetExhaustedError, pagespeed, placeReviewSignals } from "./google.ts";
import { factsOf, freshProfile, instagramEnabled, queueLookup } from "./instagram.ts";
import type { Runtime } from "./runtime.ts";
import { queueScore } from "./scoring.ts";

const HTML_EXCERPT_BYTES = 100_000;

/**
 * Job: audit one lead's website and store raw results plus findings.
 * Re-running is safe: each run is a new audit row; the lead page shows the latest.
 */
export async function runAudit(rt: Runtime, payload: Record<string, unknown>) {
  const companyId = String(payload.companyId);
  let [company] = await rt.db.select().from(companies).where(eq(companies.id, companyId));
  if (!company || company.stage === "opted_out") return;
  const cfg = rt.settings.config;
  const startedAt = rt.now();
  const notes: string[] = [];

  const campaignId =
    typeof payload.campaignId === "string"
      ? payload.campaignId
      : (
          await rt.db
            .select({ id: campaignCompanies.campaignId })
            .from(campaignCompanies)
            .where(eq(campaignCompanies.companyId, companyId))
            .orderBy(desc(campaignCompanies.createdAt))
            .limit(1)
        )[0]?.id;

  let reviews: AuditFacts["reviews"] = null;
  const canReadReviews = cfg.places.reviewSignals && company.placeId && campaignId && rt.settings.env.GOOGLE_API_KEY;
  // Each lookup is a paid Place Details request: only worth it when there are enough reviews to read.
  const enoughReviews = (company.googleReviewCount ?? 0) >= cfg.places.reviewSignalsMinReviews;
  if (canReadReviews && !enoughReviews) {
    notes.push(`reviews skipped: fewer than ${cfg.places.reviewSignalsMinReviews} Google reviews`);
  } else if (canReadReviews && company.placeId && campaignId) {
    try {
      reviews = await placeReviewSignals(rt, company.placeId, campaignId, companyId);
    } catch (err) {
      if (!(err instanceof BudgetExhaustedError)) logError(err, { step: "reviews", company: companyId });
      notes.push(err instanceof BudgetExhaustedError ? "reviews skipped: campaign cap reached" : "reviews failed");
    }
  }

  let status: AuditStatus = "no_website";
  let error: string | null = null;
  let html: HtmlChecks | null = null;
  let httpStatus: number | null = null;
  let excerpt: string | null = null;
  let ps: PageSpeedResult | null = null;
  let brokenLinks: AuditFacts["brokenLinks"] = null;
  let confirmName = false;
  let confirmPhone = false;
  let siteEmail: string | null = null;

  const fetchOpts = {
    resolve: rt.resolve,
    fetch: rt.http,
    timeoutMs: cfg.audit.timeoutMs,
    maxBytes: cfg.audit.maxBytes,
    maxRedirects: cfg.audit.maxRedirects,
    userAgent: cfg.audit.userAgent,
  };
  if (!company.websiteUrl && company.source === "cnpj") company = await siteFromEmail(rt.db, company, fetchOpts);
  if (company.websiteUrl) {
    try {
      const res = await safeFetch(company.websiteUrl, fetchOpts);
      httpStatus = res.status;
      if (res.status >= 400) {
        status = "unreachable";
        error = `HTTP ${res.status}`;
      } else {
        status = "ok";
        html = extractHtmlChecks(res.body, res.finalUrl, { headers: res.headers, now: rt.now() });
        excerpt = res.body.slice(0, HTML_EXCERPT_BYTES);
        if (res.truncated) notes.push("page larger than the size cap; checks ran on the first part");
        const text = normalizeText(pageText(res.body));
        confirmName = company.matchName.length >= 3 && text.includes(company.matchName);
        const phoneDigits = company.phoneE164?.replace(/\D/g, "").slice(-8);
        confirmPhone = Boolean(
          phoneDigits &&
            (html.phoneDigits.some((d) => d.endsWith(phoneDigits)) ||
              res.body.replace(/\D/g, "").includes(phoneDigits)),
        );
        // The published business address: on the homepage, or else on the contact page.
        siteEmail = pickBusinessEmail(html.emails, company.domain);
        if (!siteEmail && !company.email) {
          const contactPage = html.internalLinks.find((l) => /contato|contact|fale-?conosco/i.test(l));
          const page = contactPage ? await safeFetch(contactPage, fetchOpts).catch(() => null) : null;
          if (page && page.status < 400) siteEmail = pickBusinessEmail(pageEmails(page.body), company.domain);
        }
        brokenLinks = await checkLinks(html.internalLinks.slice(0, cfg.audit.linkSample), fetchOpts);
      }
    } catch (err) {
      if (!(err instanceof SafeFetchError)) throw err;
      status = err.kind === "blocked" ? "blocked" : "unreachable";
      error =
        err.kind === "tls" ? "certificado SSL inválido" : err.kind === "timeout" ? "não respondeu em 10s" : err.message;
    }

    if (status === "ok" && rt.settings.env.GOOGLE_API_KEY && html) {
      try {
        ps = await pagespeed(rt, html.finalUrl);
      } catch (err) {
        logError(err, { step: "pagespeed", company: companyId });
        notes.push("PageSpeed failed");
      }
    }
  }

  const profile = company.instagramHandle ? await freshProfile(rt, company) : null;
  const facts: AuditFacts = {
    status,
    url: company.websiteUrl,
    niche: company.niche,
    error,
    html,
    pagespeed: ps,
    brokenLinks,
    reviews,
    place: company.placeId ? { rating: company.googleRating, reviewCount: company.googleReviewCount } : null,
    instagram: factsOf(profile),
    // Receita Federal lists no website, so a company known only from there may well have one.
    siteUnknown: company.source === "cnpj" && !company.placeId && !profile,
  };
  const found = buildFindings(facts, cfg, rt.now());
  const now = rt.now();
  const handle = html?.instagramHandles.length === 1 ? html.instagramHandles[0] : undefined;

  await rt.db.transaction(async (tx) => {
    const [audit] = await tx
      .insert(audits)
      .values({
        companyId,
        status,
        url: company.websiteUrl,
        finalUrl: html?.finalUrl ?? null,
        error,
        platform: html?.platform ?? null,
        httpStatus,
        pagespeed: ps ? { ...ps } : null,
        htmlChecks: html ? { ...html } : null,
        brokenLinks,
        reviewSignals: reviews ? { ...reviews } : null,
        raw: { htmlExcerpt: excerpt, notes },
        startedAt,
        finishedAt: now,
      })
      .returning({ id: audits.id });
    if (!audit) throw new Error("insert into audits returned nothing");
    if (found.length) {
      await tx.insert(findings).values(found.map((f) => ({ ...f, auditId: audit.id, companyId })));
    }

    // Confirmations from the business's own site: these values no longer depend on Places (no expiry).
    const confirmed: { field: string; value: string }[] = [];
    if (status === "ok" && company.websiteUrl) confirmed.push({ field: "websiteUrl", value: company.websiteUrl });
    if (confirmName) confirmed.push({ field: "name", value: company.name });
    if (confirmPhone && company.phoneE164) confirmed.push({ field: "phoneE164", value: company.phoneE164 });
    if (handle && !company.instagramHandle) {
      await tx
        .update(companies)
        .set({ instagramHandle: handle })
        .where(and(eq(companies.id, companyId), isNull(companies.instagramHandle)));
      confirmed.push({ field: "instagramHandle", value: handle });
    }
    if (siteEmail && !company.email) {
      await tx
        .update(companies)
        .set({ email: siteEmail })
        .where(and(eq(companies.id, companyId), isNull(companies.email)));
      confirmed.push({ field: "email", value: siteEmail });
    }
    if (html?.cnpj && !company.cnpj) {
      const [holder] = await tx.select({ id: companies.id }).from(companies).where(eq(companies.cnpj, html.cnpj));
      if (!holder) {
        await tx.update(companies).set({ cnpj: html.cnpj }).where(eq(companies.id, companyId));
        confirmed.push({ field: "cnpj", value: html.cnpj });
      }
    }
    if (confirmed.length) {
      await tx.insert(fieldSources).values(
        confirmed.map((c) => ({
          companyId,
          entityType: "company" as const,
          entityId: companyId,
          field: c.field,
          value: c.value,
          source: "website_audit" as const,
          sourceRef: `audit:${audit.id}`,
          collectedAt: now,
        })),
      );
    }

    const [current] = await tx
      .select({ stage: companies.stage })
      .from(companies)
      .where(eq(companies.id, companyId))
      .for("update");
    await tx
      .update(companies)
      .set({
        platform: html?.platform ?? null,
        lastAuditedAt: now,
        ...(current?.stage === "discovered" ? { stage: "audited" as const } : {}),
      })
      .where(eq(companies.id, companyId));
    if (current?.stage === "discovered") {
      await tx.insert(stageEvents).values({
        companyId,
        fromStage: "discovered",
        toStage: "audited",
        actor: "system",
        note: `audit ${status}, ${found.length} finding(s)`,
      });
    }
  });
  // A known profile that was not read yet: the lookup adds its findings and then scores.
  const known = company.instagramHandle ?? handle;
  if (known && !profile && instagramEnabled(rt)) {
    await queueLookup(rt, companyId, `instagram:${companyId}:${now.getTime()}`);
    return;
  }
  // Keyed by time: a re-run of the audit scores again.
  await queueScore(rt, companyId, `score:${companyId}:${now.getTime()}`);
}

/**
 * Receita Federal gives an email but no website. An address on the company's
 * own domain hints at one; it counts only if the page there shows the
 * company's name, phone or CNPJ (the domain may be its accountant's).
 */
async function siteFromEmail<T extends typeof companies.$inferSelect>(
  db: Runtime["db"],
  company: T,
  opts: Parameters<typeof safeFetch>[1],
): Promise<T> {
  const domain = company.email?.split("@")[1];
  if (!domain || isFreeMail(company.email ?? "")) return company;
  const websiteUrl = `https://${domain}`;
  const page = await safeFetch(websiteUrl, opts).catch(() => null);
  if (!page || page.status >= 400) return company;
  const text = normalizeText(pageText(page.body));
  const digits = page.body.replace(/\D/g, "");
  const phone = company.phoneE164?.slice(-8);
  const isTheirs =
    (company.matchName.length >= 4 && text.includes(company.matchName)) ||
    (phone && digits.includes(phone)) ||
    (company.cnpj && soleCnpjIn(pageText(page.body)) === company.cnpj);
  if (!isTheirs) return company;
  await db.transaction(async (tx) => {
    await tx.update(companies).set({ websiteUrl, domain }).where(eq(companies.id, company.id));
    await tx.insert(fieldSources).values({
      companyId: company.id,
      entityType: "company",
      entityId: company.id,
      field: "websiteUrl",
      value: websiteUrl,
      source: "website_audit",
      sourceRef: "email domain",
    });
  });
  return { ...company, websiteUrl, domain };
}

/** HEAD each link (GET if HEAD is refused); 404/410 and 5xx count as broken. Four at a time. */
async function checkLinks(urls: string[], opts: Parameters<typeof safeFetch>[1]) {
  const broken: string[] = [];
  let i = 0;
  const worker = async () => {
    while (i < urls.length) {
      const url = urls[i++] as string;
      try {
        let res = await safeFetch(url, { ...opts, method: "HEAD" });
        if (res.status === 405 || res.status === 501) res = await safeFetch(url, { ...opts, maxBytes: 1024 });
        if (res.status === 404 || res.status === 410 || res.status >= 500) broken.push(url);
      } catch (err) {
        if (err instanceof SafeFetchError && err.kind !== "blocked") broken.push(url);
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return { checked: urls.length, broken: broken.sort() };
}

export async function latestAudit(db: Runtime["db"], companyId: string) {
  const [audit] = await db
    .select()
    .from(audits)
    .where(eq(audits.companyId, companyId))
    .orderBy(desc(audits.finishedAt))
    .limit(1);
  if (!audit) return null;
  const rows = await db.select().from(findings).where(eq(findings.auditId, audit.id));
  const order = { high: 0, medium: 1, low: 2 } as const;
  rows.sort((a, b) => order[a.severity] - order[b.severity]);
  return { audit, findings: rows };
}
