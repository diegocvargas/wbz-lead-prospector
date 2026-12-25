import { z } from "zod";
import type { Offer, Severity } from "./findings.ts";
import { normalizeText } from "./normalize.ts";
import type { ScoringConfig } from "./scoring-config.ts";
import { type CompanySize, ECOMMERCE_PLATFORMS, type Platform, TIERS, type Tier } from "./stages.ts";

export interface ScoreFacts {
  niche: string | null;
  findings: { code: string; severity: Severity; offer: Offer; text: string }[];
  platform: Platform | null;
  hasSite: boolean;
  hasInstagram: boolean;
  hasOnlineBooking: boolean;
  hasChatWidget: boolean;
  rating: number | null;
  reviewCount: number | null;
  /** Units in the lead's group, 1 when it has none. */
  locations: number;
  domain: string | null;
  email: string | null;
  instagramFollowers?: number | null;
  companySize?: CompanySize | null;
  /** Whole years since the company opened. */
  companyYears?: number | null;
}

export interface ScorePoint {
  score: "fit" | "pay";
  code: string;
  label: string;
  points: number;
}

export interface RuleScores {
  fit: number;
  pay: number;
  breakdown: ScorePoint[];
  bestOffer: Offer;
}

export const SIZE_LABEL: Record<CompanySize, string> = {
  micro: "Microempresa (up to R$ 360k a year)",
  small: "Empresa de pequeno porte (up to R$ 4.8M a year)",
  other: "Larger than EPP",
};

const clamp = (n: number) => Math.max(0, Math.min(100, Math.round(n)));

/** Deterministic points. The LLM only adjusts this result afterwards. */
export function scoreByRules(f: ScoreFacts, cfg: ScoringConfig): RuleScores {
  const breakdown: ScorePoint[] = [];
  const add = (score: ScorePoint["score"], code: string, label: string, points: number) => {
    if (points !== 0) breakdown.push({ score, code, label, points });
  };
  const niche = normalizeText(f.niche);
  const nicheRule = <T extends { match: string }>(rules: T[]) =>
    niche ? rules.find((r) => niche.includes(r.match)) : undefined;

  add("fit", "base", "Base", cfg.fit.base);
  const byOffer: Record<Offer, number> = { website: 0, ecommerce: 0, automation: 0 };
  for (const x of f.findings) {
    const pts = cfg.fit.findings[x.code] ?? cfg.fit.severity[x.severity];
    add("fit", x.code, x.text, pts);
    byOffer[x.offer] += Math.max(0, pts);
  }
  // With the profile read, "active and no site" is a finding of its own; this is the weaker version of it.
  if (f.hasInstagram && !f.hasSite && !f.findings.some((x) => x.code === "instagram_active_no_site")) {
    add("fit", "instagram_without_site", "Has Instagram but no website", cfg.fit.instagramWithoutSite);
  }
  if (f.hasOnlineBooking && f.hasChatWidget) {
    add("fit", "already_automated", "Already has online booking and a chat widget", cfg.fit.alreadyAutomated);
  }
  const fitNiche = nicheRule(cfg.fit.niches);
  if (fitNiche) add("fit", "niche", `Niche: ${f.niche}`, fitNiche.points);

  add("pay", "base", "Base", cfg.pay.base);
  const band = (
    code: string,
    label: (min: number) => string,
    bands: { min: number; points: number }[],
    value: number | null,
  ) => {
    if (value == null) return;
    const hit = bands.filter((b) => value >= b.min).sort((a, b) => b.min - a.min)[0];
    if (hit) add("pay", code, label(hit.min), hit.points);
  };
  band("review_count", (m) => `${m}+ Google reviews`, cfg.pay.reviewCount, f.reviewCount);
  band("rating", (m) => `Google rating ${m} or higher`, cfg.pay.rating, f.reviewCount ? f.rating : null);
  band("locations", (m) => `${m}+ locations`, cfg.pay.locations, f.locations);
  band(
    "instagram_followers",
    (m) => `${m}+ Instagram followers`,
    cfg.pay.instagramFollowers,
    f.instagramFollowers ?? null,
  );
  band("company_years", (m) => `Open for ${m}+ years`, cfg.pay.companyYears, f.companyYears ?? null);
  if (f.companySize) add("pay", "company_size", SIZE_LABEL[f.companySize], cfg.pay.companySize[f.companySize]);
  if (f.platform && ECOMMERCE_PLATFORMS.includes(f.platform) && f.platform !== "woocommerce") {
    add("pay", "paid_store", "Pays for a store platform", cfg.pay.paidStorePlatform);
  }
  if (f.domain) add("pay", "own_domain", "Has its own domain", cfg.pay.ownDomain);
  if (f.domain && f.email?.endsWith(`@${f.domain}`)) {
    add("pay", "own_domain_email", "Email on its own domain", cfg.pay.ownDomainEmail);
  }
  const payNiche = nicheRule(cfg.pay.niches);
  if (payNiche) add("pay", "niche", `Niche: ${f.niche}`, payNiche.points);

  const sum = (s: ScorePoint["score"]) => breakdown.filter((b) => b.score === s).reduce((n, b) => n + b.points, 0);
  const bestOffer = (Object.entries(byOffer) as [Offer, number][]).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "website";
  return { fit: clamp(sum("fit")), pay: clamp(sum("pay")), breakdown, bestOffer };
}

/** What Haiku returns (prompts/scoring.md). Out-of-range adjustments are clamped in `finalScore`, not rejected. */
export const scoreAdjustmentSchema = z.object({
  fit_adjust: z.number(),
  pay_adjust: z.number(),
  tier: z.enum(TIERS),
  best_offer: z.enum(["website", "ecommerce", "automation"]),
  one_line_reason: z.string().min(1).max(600),
});
export type ScoreAdjustment = z.infer<typeof scoreAdjustmentSchema>;

export interface FinalScore {
  fitAdjust: number;
  payAdjust: number;
  fit: number;
  pay: number;
  priority: number;
  tier: Tier;
  bestOffer: Offer;
}

/** The tier always comes from the thresholds; the model's own tier is stored as an opinion only. */
export function finalScore(rules: RuleScores, adj: ScoreAdjustment | null, cfg: ScoringConfig): FinalScore {
  const limit = (n: number) => Math.round(Math.max(-cfg.maxAdjust, Math.min(cfg.maxAdjust, n))) || 0;
  const fitAdjust = adj ? limit(adj.fit_adjust) : 0;
  const payAdjust = adj ? limit(adj.pay_adjust) : 0;
  const fit = clamp(rules.fit + fitAdjust);
  const pay = clamp(rules.pay + payAdjust);
  const { weights: w, tiers } = cfg;
  const priority = clamp((fit * w.fit + pay * w.pay) / (w.fit + w.pay));
  return {
    fitAdjust,
    payAdjust,
    fit,
    pay,
    priority,
    tier: priority >= tiers.a ? "A" : priority >= tiers.b ? "B" : "C",
    bestOffer: adj?.best_offer ?? rules.bestOffer,
  };
}
