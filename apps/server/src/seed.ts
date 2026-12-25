/**
 * Seeds 20 obviously fake leads (".test" domains, no phone numbers, so no real
 * business is ever touched) for local development, with audits, rule scores
 * and, when brand.whatsappNumber is set, sample drafts for the approval queue.
 * Two leads get a fake WhatsApp conversation, one of them with a booked call.
 * Calls no API. Refuses to run in production.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { newRefCode, whatsappLink } from "@wbz/core";
import {
  audits,
  calls,
  companies,
  conversations,
  type Db,
  drafts,
  findings,
  qualifications,
  waMessages,
} from "@wbz/db";
import { createNodeDb } from "@wbz/db/node";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { loadSettings } from "./lib/env.ts";
import { loadPrompts } from "./lib/prompts-node.ts";
import { seedDemo } from "./services/demo-seed.ts";
import { runImport } from "./services/import.ts";
import { changeStage } from "./services/leads.ts";
import { ManualQueue, placesLimiter, type Runtime } from "./services/runtime.ts";
import { runScore } from "./services/scoring.ts";

const envFile = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);
const settings = loadSettings(process.env);
if (settings.env.ENVIRONMENT === "production") {
  console.error("Refusing to seed a production database.");
  process.exit(1);
}

if (process.argv.includes("--demo")) {
  await seedDemoDatabase();
  process.exit(0);
}

const niches = ["odontologia", "advocacia", "imobiliária", "estética", "academia"];
const cities: [string, string][] = [
  ["Passo Fundo", "RS"],
  ["Erechim", "RS"],
  ["Caxias do Sul", "RS"],
  ["Chapecó", "SC"],
];
const names = ["Sorriso", "Horizonte", "Pampa", "Aurora", "Vale Verde"];

const rows = Array.from({ length: 20 }, (_, i) => {
  const niche = niches[i % niches.length] as string;
  const [city, state] = cities[i % cities.length] as [string, string];
  const base = names[Math.floor(i / 4) % names.length] as string;
  return {
    company: `${base} ${niche[0]?.toUpperCase()}${niche.slice(1)} ${i + 1}`,
    niche,
    city,
    state,
    website: i % 3 === 0 ? "" : `https://exemplo-${i + 1}.test`,
    email: i % 2 === 0 ? `contato@exemplo-${i + 1}.test` : "",
    name: i % 4 === 0 ? `Pessoa Exemplo ${i + 1}` : "",
    role: i % 4 === 0 ? "Sócio(a)" : "",
    notes: "seed data",
  };
});

function offline(db: Db): Runtime {
  return {
    db,
    // Without a key scoring uses rules only and nothing is drafted by a model.
    settings: { ...settings, env: { ...settings.env, ANTHROPIC_API_KEY: undefined } },
    queue: new ManualQueue(),
    http: async () => {
      throw new Error("the seed makes no network calls");
    },
    resolve: async () => [],
    now: () => new Date(),
    placesLimiter: placesLimiter(1),
    prompts: loadPrompts(),
    email: null,
  };
}

/** `pnpm db:seed --demo`: fills the demo's own database (ENVIRONMENT=demo). The demo also does it by itself every day. */
async function seedDemoDatabase() {
  const demo = createNodeDb(settings.env.DATABASE_URL, 1);
  try {
    await seedDemo(offline(demo.db));
    console.log("demo data written");
  } finally {
    await demo.close();
  }
}

/** Audits, scores and drafts for the leads that have none yet. */
async function seedOutreach() {
  const rt = offline(db);
  const fresh = await db
    .select()
    .from(companies)
    .where(
      and(
        inArray(
          companies.name,
          rows.map((r) => r.company),
        ),
        isNull(companies.lastAuditedAt),
      ),
    )
    .orderBy(companies.name);
  for (const [i, c] of fresh.entries()) {
    const now = new Date();
    const found = c.websiteUrl ? SITE_FINDINGS.slice(0, (i % 3) + 1) : [NO_SITE];
    await db.transaction(async (tx) => {
      const [a] = await tx
        .insert(audits)
        .values({ companyId: c.id, status: c.websiteUrl ? "ok" : "no_website", startedAt: now, finishedAt: now })
        .returning({ id: audits.id });
      if (!a) throw new Error("insert into audits returned nothing");
      await tx.insert(findings).values(found.map((f) => ({ ...f, companyId: c.id, auditId: a.id })));
      await tx
        .update(companies)
        .set({ lastAuditedAt: now, stage: "audited", googleRating: 4.2 + (i % 4) * 0.2, googleReviewCount: i * 25 })
        .where(eq(companies.id, c.id));
    });
    await runScore(rt, { companyId: c.id });
    if (c.email && i % 3 !== 2) await seedDrafts(c.id, c.name, c.niche ?? "", found[0] ?? NO_SITE);
  }
  if (!settings.config.brand.whatsappNumber) console.log("no sample drafts: set brand.whatsappNumber in APP_CONFIG");
}

async function seedDrafts(companyId: string, name: string, niche: string, finding: typeof NO_SITE) {
  const { brand, models } = settings.config;
  if (!brand.whatsappNumber) return;
  const generationId = crypto.randomUUID();
  const texts = [
    [
      "Site no celular",
      `Oi, equipe ${name}!\n\nTestei a presença de vocês no Google e notei uma coisa: ${finding.text}\n\nPosso mandar um vídeo de 2 minutos mostrando os 3 ajustes que mais trariam contatos, sem compromisso. Quer ver?`,
    ],
    [
      "Mais contatos pelo Google",
      `Oi! Pesquisei ${niche} na região e cheguei até vocês. Um detalhe pode estar custando clientes: ${finding.text}\n\nFaço uma lista curta com 3 correções, sem compromisso. Mando por aqui?`,
    ],
  ] as const;
  await db.insert(drafts).values(
    texts.map(([subject, text], i) => {
      const refCode = newRefCode();
      const body = `${text}\n\n${whatsappLink(brand, "email", refCode)}`;
      return {
        companyId,
        generationId,
        channel: "email" as const,
        variant: i === 0 ? ("A" as const) : ("B" as const),
        subject,
        body,
        originalSubject: subject,
        originalBody: body,
        angle: i === 0 ? "evidência do site" : "clientes perdidos",
        rationale: "Texto de exemplo criado pelo seed.",
        findingsUsed: [{ code: finding.code, text: finding.text }],
        refCode,
        model: models.drafting,
      };
    }),
  );
  await changeStage(db, companyId, "draft_ready", "seed", settings.env.SUPPRESSION_SECRET);
}

const NO_SITE = {
  code: "no_website",
  severity: "high" as "high" | "medium" | "low",
  offer: "website" as "website" | "automation",
  text: "A empresa não tem site próprio.",
};
const SITE_FINDINGS: (typeof NO_SITE)[] = [
  {
    code: "slow_mobile",
    severity: "high",
    offer: "website",
    text: "Site leva 9,2s para carregar no celular (PageSpeed 23/100).",
  },
  { code: "no_whatsapp", severity: "medium", offer: "automation", text: "O site não tem botão ou link de WhatsApp." },
  { code: "no_viewport", severity: "high", offer: "website", text: "O site não é adaptado para celular." },
];

/** Fake people: a user id that no one has, and no phone. */
async function seedConversations() {
  const leads = await db
    .select()
    .from(companies)
    .where(eq(companies.notes, "seed data"))
    .orderBy(companies.name)
    .limit(2);
  const [booked, waiting] = leads;
  if (!booked || !waiting || (await db.$count(conversations))) return;
  const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
  const start = new Date(Date.now() + 5 * 86_400_000);
  start.setUTCHours(17, 30, 0, 0);

  async function thread(
    company: typeof companies.$inferSelect,
    n: number,
    over: Partial<typeof conversations.$inferInsert>,
    lines: ["lead" | "bot", string][],
  ) {
    const at = (i: number) => minutesAgo(n * 60 + (lines.length - i) * 2);
    const [conv] = await db
      .insert(conversations)
      .values({
        companyId: company.id,
        waUserId: `BR.seed${n}`,
        profileName: `Pessoa Exemplo ${n}`,
        lastInboundAt: at(lines.findLastIndex(([who]) => who === "lead")),
        lastMessageAt: at(lines.length - 1),
        ...over,
      })
      .returning();
    if (!conv) throw new Error("insert into conversations returned nothing");
    await db.insert(waMessages).values(
      lines.map(([author, text], i) => ({
        conversationId: conv.id,
        author,
        status: author === "lead" ? ("received" as const) : ("read" as const),
        text,
        createdAt: at(i),
      })),
    );
    await changeStage(db, company.id, "replied", "seed", settings.env.SUPPRESSION_SECRET);
    return conv;
  }

  const conv = await thread(booked, 1, {}, [
    ["lead", "Oi! Vim pelo e-mail de vocês. O site aqui demora mesmo pra abrir"],
    ["bot", "Oi! Vi aqui que ele demora bastante no celular. Isso tem atrapalhado os agendamentos?"],
    ["lead", "Sim, muita gente desiste e liga. Eu que decido por aqui, queria resolver logo"],
    ["bot", "Entendi. Posso marcar uma conversa de 20 minutos, sem custo. Prefere manhã ou tarde?"],
    ["lead", "Tarde"],
    ["bot", "Agendado! Você recebe um lembrete por aqui antes da conversa."],
  ]);
  await db.insert(qualifications).values({
    companyId: booked.id,
    mainPain: "O site demora para abrir e os clientes desistem de agendar",
    serviceInterest: "website",
    timeline: "urgent",
    decisionMaker: true,
  });
  await db.insert(calls).values({
    companyId: booked.id,
    conversationId: conv.id,
    provider: "google",
    status: "booked",
    startsAt: start,
    endsAt: new Date(start.getTime() + 20 * 60_000),
  });
  await changeStage(db, booked.id, "call_booked", "seed", settings.env.SUPPRESSION_SECRET);
  const reason = "Quer negociar o preço de uma loja virtual";
  await thread(waiting, 2, { mode: "human", handoffReason: reason, handoffAt: minutesAgo(118) }, [
    ["lead", "Vocês fazem loja virtual? Quanto custa?"],
    ["bot", "Fazemos sim! O valor depende do que a loja precisa. Hoje vocês já vendem on-line?"],
    ["lead", "Já, mas quero um desconto se fechar com o site junto"],
    ["bot", "Vou passar para uma pessoa da equipe, que te responde ainda hoje."],
  ]);
}

const { db, close } = createNodeDb(settings.env.DATABASE_URL, 1);
try {
  const report = await runImport(
    db,
    { config: settings.config, suppressionSecret: settings.env.SUPPRESSION_SECRET },
    { source: "manual_csv", filename: "seed.csv", content: JSON.stringify(rows), rows },
    { dryRun: false },
  );
  console.log("seeded:", report.counts);
  await seedOutreach();
  await seedConversations();
} finally {
  await close();
}
