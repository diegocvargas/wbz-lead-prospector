import { z } from "zod";

/**
 * Scoring rules as data (docs/productization.md): another instance changes
 * points here through APP_CONFIG, never in code.
 */
const points = z.number().int().min(-100).max(100);
const band = z.object({ min: z.number().nonnegative(), points });

export const scoringConfigSchema = z.object({
  weights: z.object({ fit: z.number().positive(), pay: z.number().positive() }).default({ fit: 0.6, pay: 0.4 }),
  /** Priority at or above `a` is tier A, at or above `b` tier B, the rest C. */
  tiers: z
    .object({ a: z.number().min(0).max(100), b: z.number().min(0).max(100) })
    .refine((t) => t.a > t.b, "tier A must start above tier B")
    .default({ a: 60, b: 35 }),
  /** The LLM may move each score by at most this much. */
  maxAdjust: z.number().int().min(0).max(15).default(15),
  fit: z
    .object({
      base: points.default(5),
      /** Points per finding code. A code not listed scores by severity. */
      findings: z.record(z.string(), points).default({
        no_website: 50,
        site_unreachable: 40,
        slow_mobile: 20,
        no_https: 20,
        no_viewport: 25,
        reviews_slow_reply: 25,
        reviews_whatsapp: 25,
        reviews_booking: 25,
        reviews_phone: 15,
        no_online_booking: 15,
        no_whatsapp: 12,
        no_contact_channel: 12,
        ecommerce_platform: 10,
        site_not_found: 10,
        instagram_active_no_site: 15,
        instagram_link_page: 12,
        instagram_no_link: 5,
      }),
      severity: z.object({ high: points, medium: points, low: points }).default({ high: 20, medium: 10, low: 4 }),
      /** Active Instagram and no working site: the business markets itself but has nowhere to send people. */
      instagramWithoutSite: points.default(15),
      /** Accent-free substrings of the niche; the first match counts. */
      niches: z.array(z.object({ match: z.string(), points })).default([
        { match: "odonto", points: 10 },
        { match: "clinica", points: 10 },
        { match: "estetica", points: 10 },
        { match: "fisio", points: 10 },
        { match: "advoc", points: 8 },
        { match: "contab", points: 8 },
        { match: "loja", points: 8 },
      ]),
      /** Site already has online booking and a chat widget: little left to automate. */
      alreadyAutomated: points.default(-15),
    })
    .prefault({}),
  pay: z
    .object({
      base: points.default(15),
      /** Highest band reached counts. */
      reviewCount: z.array(band).default([
        { min: 10, points: 8 },
        { min: 50, points: 20 },
        { min: 150, points: 30 },
        { min: 400, points: 35 },
      ]),
      rating: z.array(band).default([
        { min: 4, points: 5 },
        { min: 4.5, points: 10 },
      ]),
      locations: z.array(band).default([
        { min: 2, points: 10 },
        { min: 4, points: 20 },
      ]),
      /** Already pays for a store platform. */
      paidStorePlatform: points.default(10),
      instagramFollowers: z.array(band).default([
        { min: 1000, points: 4 },
        { min: 5000, points: 8 },
        { min: 20000, points: 12 },
      ]),
      /** Receita Federal data: size ("porte") and years since it opened. */
      companySize: z
        .object({ micro: points, small: points, other: points })
        .default({ micro: 0, small: 10, other: 15 }),
      companyYears: z.array(band).default([
        { min: 3, points: 4 },
        { min: 10, points: 8 },
      ]),
      ownDomain: points.default(8),
      ownDomainEmail: points.default(5),
      niches: z.array(z.object({ match: z.string(), points })).default([
        { match: "odonto", points: 20 },
        { match: "estetica", points: 20 },
        { match: "clinica", points: 18 },
        { match: "advoc", points: 18 },
        { match: "imobili", points: 18 },
        { match: "contab", points: 15 },
        { match: "fisio", points: 12 },
        { match: "escola", points: 12 },
        { match: "academia", points: 10 },
        { match: "loja", points: 10 },
      ]),
    })
    .prefault({}),
});

export type ScoringConfig = z.infer<typeof scoringConfigSchema>;
