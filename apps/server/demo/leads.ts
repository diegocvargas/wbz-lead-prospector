import { type AppConfig, type AuditFacts, buildFindings, normalizeText, type Platform } from "@wbz/core";
import { audits, companies, contacts, type Db, fieldSources, findings, qualifications, stageEvents } from "@wbz/db";

/**
 * Five invented businesses with recorded audits, so nothing is looked up on
 * the internet: towns that don't exist, `.test` domains and phones of area
 * code 00, which was never issued. The ids are fixed because the CRM knows a
 * lead by its id.
 */

export const STAR = {
  id: "d3300000-0000-4000-8000-000000000001",
  name: "Odonto Girassol",
  person: "Ana Prado",
  waId: "5500900000001",
};
/** Qualified before the demo starts. Asks not to be contacted at the end. */
export const LEAVER = { id: "d3300000-0000-4000-8000-000000000002", name: "Estética Lua Branca" };

interface Site {
  platform: Platform;
  score: number;
  lcpMs: number;
  whatsapp: boolean;
  year: number;
}
interface Seed {
  id: string;
  name: string;
  niche: string;
  city: string;
  person: string;
  role: string;
  site: Site | null;
  rating: number;
  reviews: number;
  slowReplies: number;
}

const LEADS: Seed[] = [
  {
    ...STAR,
    niche: "clínica odontológica",
    city: "Vila Aurora",
    role: "Sócia",
    site: { platform: "wordpress", score: 23, lcpMs: 9200, whatsapp: false, year: 2019 },
    rating: 4.8,
    reviews: 312,
    slowReplies: 3,
  },
  {
    ...LEAVER,
    niche: "clínica de estética",
    city: "Serra Clara",
    person: "Bia Rocha",
    role: "Proprietária",
    site: { platform: "wix", score: 38, lcpMs: 7100, whatsapp: false, year: 2020 },
    rating: 4.6,
    reviews: 184,
    slowReplies: 2,
  },
  {
    id: "d3300000-0000-4000-8000-000000000003",
    name: "Advocacia Pitangueira",
    niche: "escritório de advocacia",
    city: "Porto Sereno",
    person: "Caio Lemos",
    role: "Sócio",
    site: { platform: "wordpress", score: 41, lcpMs: 6400, whatsapp: false, year: 2018 },
    rating: 4.7,
    reviews: 96,
    slowReplies: 0,
  },
  {
    id: "d3300000-0000-4000-8000-000000000004",
    name: "Móveis Jacarandá",
    niche: "loja de móveis",
    city: "Barra do Ipê",
    person: "Duda Farias",
    role: "Gerente",
    site: { platform: "woocommerce", score: 34, lcpMs: 7800, whatsapp: true, year: 2021 },
    rating: 4.4,
    reviews: 141,
    slowReplies: 2,
  },
  {
    id: "d3300000-0000-4000-8000-000000000005",
    name: "Fisio Riacho Doce",
    niche: "clínica de fisioterapia",
    city: "Campo das Araras",
    person: "Edu Nunes",
    role: "Fisioterapeuta",
    site: null,
    rating: 4.9,
    reviews: 38,
    slowReplies: 0,
  },
];

function factsOf(l: Seed, domain: string | null): AuditFacts {
  const url = domain ? `https://${domain}/` : null;
  return {
    status: url ? "ok" : "no_website",
    url,
    niche: l.niche,
    html:
      url && l.site
        ? {
            finalUrl: url,
            https: true,
            viewport: true,
            title: l.name,
            metaDescription: null,
            h1Count: 1,
            whatsapp: l.site.whatsapp,
            booking: [],
            contactForm: true,
            copyrightYear: l.site.year,
            platform: l.site.platform,
            platformEvidence: [],
            chatWidgets: [],
            internalLinks: [],
            phoneDigits: [],
            instagramHandles: [],
            emails: [`contato@${domain}`],
          }
        : null,
    pagespeed: l.site && { score: l.site.score, lcpMs: l.site.lcpMs, cls: 0.08, inpMs: null },
    brokenLinks: l.site && { checked: 20, broken: [] },
    reviews: { reviewed: 5, counts: { slow_reply: l.slowReplies, whatsapp: 0, phone: 0, booking: 0 } },
    place: { rating: l.rating, reviewCount: l.reviews },
  };
}

/** Writes the leads as they are right after the audit. Returns their ids, to be scored. */
export async function seedLeads(db: Db, config: AppConfig): Promise<string[]> {
  const now = new Date();
  for (const [i, l] of LEADS.entries()) {
    const slug = normalizeText(l.name).replace(/[^a-z0-9]+/g, "-");
    const domain = l.site ? `${slug}.test` : null;
    const facts = factsOf(l, domain);
    await db.transaction(async (tx) => {
      const company = {
        name: l.name,
        city: l.city,
        state: "RS",
        niche: l.niche,
        email: `contato@${slug}.test`,
        phoneE164: `+550090000000${i + 1}`,
        websiteUrl: facts.url,
      };
      const stage = l.id === LEAVER.id ? ("qualified" as const) : ("audited" as const);
      await tx.insert(companies).values({
        id: l.id,
        ...company,
        normalizedName: normalizeText(l.name),
        matchName: normalizeText(l.name.split(" ").slice(1).join(" ")),
        cityNormalized: normalizeText(l.city),
        domain,
        platform: l.site?.platform ?? null,
        googleRating: l.rating,
        googleReviewCount: l.reviews,
        source: "manual_csv",
        stage,
        lastAuditedAt: now,
      });
      await tx.insert(fieldSources).values(
        Object.entries(company).flatMap(([field, value]) =>
          value
            ? [
                {
                  companyId: l.id,
                  entityType: "company" as const,
                  entityId: l.id,
                  field,
                  value,
                  source: "manual_csv" as const,
                  collectedAt: now,
                },
              ]
            : [],
        ),
      );
      await tx.insert(contacts).values({ companyId: l.id, name: l.person, role: l.role, email: `${slug}@pessoa.test` });
      const [audit] = await tx
        .insert(audits)
        .values({
          companyId: l.id,
          status: facts.status,
          url: facts.url,
          finalUrl: facts.url,
          platform: l.site?.platform ?? null,
          httpStatus: facts.url ? 200 : null,
          pagespeed: facts.pagespeed as Record<string, unknown> | null,
          htmlChecks: facts.html as Record<string, unknown> | null,
          brokenLinks: facts.brokenLinks,
          reviewSignals: facts.reviews && { ...facts.reviews },
          startedAt: now,
          finishedAt: now,
        })
        .returning({ id: audits.id });
      if (!audit) throw new Error("the audit was not saved");
      const found = buildFindings(facts, config, now);
      if (found.length) {
        await tx.insert(findings).values(found.map((f) => ({ ...f, auditId: audit.id, companyId: l.id })));
      }
      await tx
        .insert(stageEvents)
        .values({ companyId: l.id, fromStage: "discovered", toStage: "audited", actor: "system" });
      if (stage === "qualified") {
        await tx.insert(stageEvents).values([
          { companyId: l.id, fromStage: "audited", toStage: "replied", actor: "system", note: "wrote on WhatsApp" },
          {
            companyId: l.id,
            fromStage: "replied",
            toStage: "qualified",
            actor: "system",
            note: "qualified on WhatsApp",
          },
        ]);
        await tx.insert(qualifications).values({
          companyId: l.id,
          mainPain: "A recepção não dá conta de responder o WhatsApp",
          serviceInterest: "automation",
          timeline: "one_to_three_months",
          decisionMaker: true,
        });
      }
    });
  }
  return LEADS.map((l) => l.id);
}
