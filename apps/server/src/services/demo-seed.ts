import {
  type AuditFacts,
  buildFindings,
  type CompanySize,
  dayKeySP,
  emailFooter,
  finalScore,
  type HtmlChecks,
  hashSuppressionKey,
  type InstagramFacts,
  normalizeText,
  type Offer,
  type Platform,
  type Stage,
  scoreByRules,
  startOfDaySP,
  whatsappLink,
  yearsSince,
} from "@wbz/core";
import {
  assistantChats,
  assistantMessages,
  auditLog,
  audits,
  calls,
  campaignCompanies,
  campaigns,
  cnpjRuns,
  companies,
  conversations,
  dedupeCandidates,
  discoveryQueries,
  drafts,
  fieldSources,
  findings,
  instagramProfiles,
  jobs,
  llmCalls,
  messages,
  placesSpend,
  qualifications,
  scores,
  stageEvents,
  suppressions,
  waMessages,
} from "@wbz/db";
import { sql } from "drizzle-orm";
import type { Runtime } from "./runtime.ts";
import { getState, setState } from "./state.ts";

/**
 * Data of the public demo (ADR-0003). Everything is invented: towns that don't
 * exist, `.test` domains and phones of an area code that was never issued. The
 * same random seed every time, with dates counted back from today, so the demo
 * looks alive and a link to one of its pages keeps working.
 */

const MARKER = "demo";
const DAY = 86_400_000;
const LEADS = 120;
/** Area code 00 does not exist in Brazil. */
const PHONE = "+5500900000000";

type Insert<T extends { $inferInsert: unknown }> = T["$inferInsert"];

/** Mulberry32: small, fast, and the same everywhere. */
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  return {
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    chance: (p: number) => next() < p,
    pick: <T>(list: readonly T[]) => list[Math.floor(next() * list.length)] as T,
    uuid() {
      const hex = Array.from({ length: 32 }, () => Math.floor(next() * 16).toString(16));
      hex[12] = "4";
      hex[16] = "8";
      const s = hex.join("");
      return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
    },
    code: (n: number) =>
      Array.from({ length: n }, () => "ABCDEFGHJKMNPQRSTUVWXYZ23456789"[Math.floor(next() * 31)]).join(""),
  };
}
type Random = ReturnType<typeof random>;

const NICHES = [
  {
    niche: "clínica odontológica",
    prefix: ["Odonto", "Clínica Dental", "Sorriso"],
    campaign: "Dentistas da serra",
    cnae: "8630504",
    platforms: ["wordpress", "wix", "wordpress", "custom"],
  },
  {
    niche: "clínica de estética",
    prefix: ["Estética", "Espaço", "Clínica"],
    campaign: "Estética e bem-estar",
    cnae: "9602502",
    platforms: ["wix", "wordpress", "custom"],
  },
  {
    niche: "escritório de advocacia",
    prefix: ["Advocacia", "Escritório"],
    campaign: "Advogados do interior",
    cnae: "6911701",
    platforms: ["wordpress", "custom", "wix"],
  },
  {
    niche: "loja de móveis",
    prefix: ["Móveis", "Casa"],
    campaign: "Lojas de móveis",
    cnae: "4754701",
    platforms: ["woocommerce", "nuvemshop", "loja_integrada", "shopify"],
  },
] as const satisfies { platforms: Platform[]; [k: string]: unknown }[];
const TOWNS = [
  "Vila Aurora",
  "Porto Sereno",
  "Campo das Araras",
  "Serra Clara",
  "Nova Alvorada do Vale",
  "Barra do Ipê",
];
const WORDS =
  "Araucária|Bem-te-vi|Candeia|Dália|Estrela-d'alva|Figueira|Girassol|Horizonte Novo|Ipê Roxo|Jacarandá|Kauri|Lua Branca|Mandacaru|Nascente|Orvalho|" +
  "Pitangueira|Quaresmeira|Riacho Doce|Sabiá|Tangará|Umbuzeiro|Violeta|Xaxim|Zênite|Amoreira|Boa Vereda|Cerejeira|Dois Pinheiros|Encosta|Flor de Lis";
const NAMES = WORDS.split("|");

/**
 * What became of the leads that answered. `age` = days since they were found;
 * the rest of the leads never answered.
 */
type Path = "won" | "proposal_sent" | "call_booked" | "qualified" | "replied" | "lost" | "opted_out" | "bounced";
const PATHS: { path: Path; age: number; replyAfter: number; whatsapp?: keyof typeof THREADS; callIn?: number }[] = [
  { path: "won", age: 74, replyAfter: 1 },
  { path: "won", age: 58, replyAfter: 5 },
  { path: "lost", age: 66, replyAfter: 2 },
  { path: "lost", age: 41, replyAfter: 1 },
  { path: "proposal_sent", age: 33, replyAfter: 5 },
  { path: "proposal_sent", age: 24, replyAfter: 1 },
  { path: "call_booked", age: 9, replyAfter: 1, whatsapp: "slowSite", callIn: 0 },
  { path: "call_booked", age: 12, replyAfter: 5, whatsapp: "booking", callIn: 1 },
  { path: "call_booked", age: 7, replyAfter: 2, whatsapp: "slowSite", callIn: 4 },
  { path: "qualified", age: 6, replyAfter: 2, whatsapp: "price" },
  { path: "qualified", age: 16, replyAfter: 6 },
  { path: "replied", age: 4, replyAfter: 1, whatsapp: "bot" },
  { path: "replied", age: 5, replyAfter: 3 },
  { path: "replied", age: 13, replyAfter: 10 },
  { path: "opted_out", age: 21, replyAfter: 1 },
  { path: "bounced", age: 28, replyAfter: 0 },
  { path: "bounced", age: 47, replyAfter: 0 },
];

const THREADS = {
  slowSite: {
    handoff: null,
    lines: [
      ["lead", "Oi! Vim pelo e-mail de vocês. O site aqui demora mesmo pra abrir"],
      ["bot", "Oi! Vi que no celular ele passa de 8 segundos para carregar. Isso tem atrapalhado os agendamentos?"],
      ["lead", "Sim, muita gente desiste e acaba ligando. Eu que decido por aqui, queria resolver logo"],
      [
        "bot",
        "Entendi. Posso marcar uma conversa de 20 minutos, sem custo, para mostrar o que mudaria. Manhã ou tarde?",
      ],
      ["lead", "Tarde é melhor"],
      ["bot", "Agendado! Você recebe um lembrete por aqui antes da conversa."],
    ],
  },
  booking: {
    handoff: null,
    lines: [
      ["lead", "Boa tarde, recebi a mensagem sobre agendamento online. Como funciona?"],
      ["bot", "Boa tarde! O cliente escolhe o horário pelo WhatsApp e já cai na sua agenda. Hoje vocês marcam como?"],
      ["lead", "Tudo na mão, a recepção perde a manhã nisso"],
      ["bot", "Dá para tirar boa parte disso dela. Quer ver funcionando em uma conversa de 20 minutos?"],
      ["lead", "Quero sim, amanhã"],
      ["bot", "Marcado para amanhã. O link da chamada chega no convite."],
    ],
  },
  price: {
    handoff: "Quer negociar o preço de uma loja virtual",
    lines: [
      ["lead", "Vocês fazem loja virtual? Quanto custa?"],
      ["bot", "Fazemos sim! O valor depende do que a loja precisa. Hoje vocês já vendem on-line?"],
      ["lead", "Já, mas quero um desconto se fechar com o site junto"],
      ["bot", "Vou passar para uma pessoa da equipe, que te responde ainda hoje."],
    ],
  },
  bot: {
    handoff: null,
    lines: [
      ["lead", "Oi, isso é um robô?"],
      [
        "bot",
        "Sou o assistente virtual da equipe, e uma pessoa entra na conversa quando você quiser. O que você gostaria de melhorar hoje: site, loja virtual ou atendimento?",
      ],
      ["lead", "Atendimento. Depois das 18h ninguém responde aqui"],
      ["bot", "Isso dá para resolver. Quantas mensagens chegam nesse horário, mais ou menos?"],
    ],
  },
} satisfies Record<string, { handoff: string | null; lines: ["lead" | "bot", string][] }>;

const OPENERS: Record<Offer, [subject: string, angle: string][]> = {
  website: [
    ["O site de vocês no celular", "evidência do site"],
    ["Clientes que não chegam até vocês", "clientes perdidos"],
  ],
  ecommerce: [
    ["Uma observação sobre a loja", "vendas pelo celular"],
    ["Carrinhos que ficam pelo caminho", "vendas perdidas"],
  ],
  automation: [
    ["Mensagens sem resposta", "tempo de resposta"],
    ["Agendamentos fora do horário", "agenda cheia"],
  ],
};
const FOLLOW_UP = [
  "Separei um exemplo de antes e depois de um negócio parecido com o de vocês. Os dois ajustes que mais fizeram diferença cabem em uma tarde de trabalho.",
  "Última mensagem minha por aqui. Deixo a lista dos 3 ajustes pronta, sem compromisso: é só responder que eu mando.",
];
const REASONS = [
  "Bom movimento e um problema fácil de mostrar.",
  "Tem demanda, e o atendimento é o gargalo.",
  "Site antigo para o tamanho do negócio.",
  "Presença fraca na internet, mas boa reputação.",
];

/** Reseed when the demo's data is from another day. The clock calls it. */
export async function demoTick(rt: Runtime): Promise<boolean> {
  if (rt.settings.env.ENVIRONMENT !== "demo") return false;
  const marker = await getState<{ day: string }>(rt.db, MARKER);
  if (marker?.day === dayKeySP(rt.now())) return false;
  await seedDemo(rt);
  return true;
}

/** Replaces the whole database, so it checks twice that the database is the demo's own. */
export async function seedDemo(rt: Runtime) {
  if (rt.settings.env.ENVIRONMENT !== "demo") throw new Error("The demo data only goes into ENVIRONMENT=demo");
  const now = rt.now();
  const data = await build(rt, now);
  await rt.db.transaction(async (tx) => {
    // Two clocks at once: the second waits, then replaces the data with the same data.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('demo-seed'))`);
    if (!(await getState(tx, MARKER))) {
      // An opt-out list alone is worth protecting: losing it would mean writing to those people again.
      for (const table of [companies, campaigns, suppressions]) {
        if (await tx.$count(table)) {
          throw new Error("This database has data that the demo did not write. Give the demo a database of its own.");
        }
      }
    }
    await tx.execute(sql`truncate companies, campaigns, imports, jobs, api_cache, cnpj_runs, suppressions, llm_calls,
      audit_log, assistant_chats, app_state cascade`);
    for (const [table, rows] of data) {
      for (let i = 0; i < rows.length; i += 200) await tx.insert(table).values(rows.slice(i, i + 200) as never);
    }
    await setState(tx, MARKER, { day: dayKeySP(now) });
  });
}

// biome-ignore lint/suspicious/noExplicitAny: one list for tables of every shape; `rowsOf` below checks each row.
type Rows = [table: any, rows: object[]][];

async function build(rt: Runtime, now: Date): Promise<Rows> {
  const { config, env } = rt.settings;
  const brand = { ...config.brand, whatsappNumber: PHONE };
  const r = random(20_261_225);
  const today = startOfDaySP(now).getTime();
  /** `days` ago at `hour` in São Paulo, never in the future. */
  const at = (days: number, hour: number, minute = r.int(0, 59)) =>
    new Date(Math.min(today - days * DAY + hour * 3_600_000 + minute * 60_000, now.getTime() - r.int(5, 50) * 60_000));

  const out: Rows = [];
  /** A typed list that is inserted in the order it was asked for. */
  const rowsOf = <T extends { $inferInsert: object }>(table: T): Insert<T>[] => {
    const rows: Insert<T>[] = [];
    out.push([table, rows as object[]]);
    return rows;
  };
  const campaignRows = rowsOf(campaigns);
  const companyRows = rowsOf(companies);
  const linkRows = rowsOf(campaignCompanies);
  const queryRows = rowsOf(discoveryQueries);
  const sourceRows = rowsOf(fieldSources);
  const profileRows = rowsOf(instagramProfiles);
  const auditRows = rowsOf(audits);
  const findingRows = rowsOf(findings);
  const scoreRows = rowsOf(scores);
  const eventRows = rowsOf(stageEvents);
  const draftRows = rowsOf(drafts);
  const messageRows = rowsOf(messages);
  const conversationRows = rowsOf(conversations);
  const waRows = rowsOf(waMessages);
  const qualificationRows = rowsOf(qualifications);
  const callRows = rowsOf(calls);
  const llmRows = rowsOf(llmCalls);
  const spendRows = rowsOf(placesSpend);
  const dedupeRows = rowsOf(dedupeCandidates);
  const jobRows = rowsOf(jobs);
  const cnpjRows = rowsOf(cnpjRuns);
  const suppressionRows = rowsOf(suppressions);
  const actionRows = rowsOf(auditLog);
  const chatRows = rowsOf(assistantChats);
  const chatMessageRows = rowsOf(assistantMessages);

  const campaignIds = NICHES.map(() => r.uuid());
  const llmUsd = campaignIds.map(() => 0);
  const spent = new Map<string, { campaign: number; day: string; requests: number }>();
  const llm = (
    purpose: Insert<typeof llmCalls>["purpose"],
    campaign: number | null,
    companyId: string | null,
    createdAt: Date,
  ) => {
    const [model, input, output, costUsd] = LLM_COST[purpose];
    if (campaign != null) llmUsd[campaign] = (llmUsd[campaign] ?? 0) + costUsd;
    llmRows.push({
      id: r.uuid(),
      purpose,
      model: config.models[model],
      companyId,
      campaignId: campaign == null ? null : campaignIds[campaign],
      inputTokens: r.int(input / 2, input),
      outputTokens: r.int(output / 2, output),
      cacheWriteTokens: 0,
      cacheReadTokens: input * 2,
      costUsd,
      ok: true,
      note: "end_turn",
      durationMs: r.int(900, 6000),
      createdAt,
    });
  };

  for (let i = 0; i < LEADS; i++) {
    // The first ones follow a path; the others are spread over 80 days, the newest first.
    const plan = PATHS[i];
    const age = plan?.age ?? Math.floor(((i - PATHS.length) / (LEADS - PATHS.length)) * 80);
    const lead = makeLead(r, i, brand.name);
    const { n, c, facts } = lead;
    const found = at(age, r.int(8, 9));
    const companyId = c.id;
    linkRows.push({ campaignId: campaignIds[n] as string, companyId, createdAt: found });
    const key = `${n}:${dayKeySP(found)}`;
    const s = spent.get(key) ?? { campaign: n, day: dayKeySP(found), requests: 0 };
    s.requests += 3;
    spent.set(key, s);
    for (const field of ["name", "city", "phoneE164", "websiteUrl", "email"] as const) {
      const value = c[field];
      if (!value) continue;
      const source = field === "email" && c.websiteUrl ? ("website_audit" as const) : c.source;
      sourceRows.push({
        companyId,
        entityType: "company",
        entityId: companyId,
        field,
        value,
        source,
        collectedAt: found,
      });
    }
    if (facts.instagram) {
      profileRows.push({
        companyId,
        ...facts.instagram,
        status: "ok",
        bio: `${n === 3 ? "Móveis" : "Atendimento"} em ${c.city}. Perfil fictício.`,
        mediaCount: r.int(40, 900),
        lastPostAt: at(facts.instagram.posts30d ? r.int(0, 6) : 70, 18),
        fetchedAt: at(Math.min(age, 20), 10),
      });
    }

    const auditId = r.uuid();
    const audited = new Date(found.getTime() + r.int(2, 9) * 60_000);
    auditRows.push({
      id: auditId,
      companyId,
      status: facts.status,
      url: facts.url,
      finalUrl: facts.html?.finalUrl ?? null,
      platform: facts.html?.platform ?? null,
      httpStatus: facts.html ? 200 : null,
      pagespeed: facts.pagespeed as Record<string, unknown> | null,
      htmlChecks: facts.html as Record<string, unknown> | null,
      brokenLinks: facts.brokenLinks,
      reviewSignals: facts.reviews && { ...facts.reviews },
      startedAt: found,
      finishedAt: audited,
    });
    const problems = buildFindings(facts, config, audited);
    findingRows.push(...problems.map((f) => ({ ...f, id: r.uuid(), auditId, companyId, createdAt: audited })));

    const rules = scoreByRules(
      {
        niche: c.niche ?? null,
        findings: problems,
        platform: facts.html?.platform ?? null,
        hasSite: Boolean(facts.html),
        hasInstagram: Boolean(facts.instagram),
        hasOnlineBooking: Boolean(facts.html?.booking.length),
        hasChatWidget: Boolean(facts.html?.chatWidgets.length),
        rating: c.googleRating ?? null,
        reviewCount: c.googleReviewCount ?? null,
        locations: 1,
        domain: c.domain ?? null,
        email: c.email ?? null,
        instagramFollowers: facts.instagram?.followers ?? null,
        companySize: c.companySize ?? null,
        companyYears: yearsSince(c.openedOn ?? null, now),
      },
      config.scoring,
    );
    const reason = r.pick(REASONS);
    const adjustment = { fit_adjust: r.int(-4, 9), pay_adjust: r.int(-5, 7), one_line_reason: reason };
    // Someone who answered was worth writing to.
    if (plan) Object.assign(adjustment, { fit_adjust: 12, pay_adjust: 12 });
    const final = finalScore(rules, { ...adjustment, tier: "A" } as never, config.scoring);
    const scored = new Date(audited.getTime() + 60_000);
    scoreRows.push({
      id: r.uuid(),
      companyId,
      auditId,
      fitRules: rules.fit,
      payRules: rules.pay,
      breakdown: rules.breakdown,
      ...final,
      llmStatus: "ok",
      llmTier: final.tier,
      reason,
      model: config.models.bulk,
      createdAt: scored,
    });
    llm("score", n, companyId, scored);
    if (facts.reviews) llm("review_summary", n, companyId, audited);

    let stage: Stage = "discovered";
    const move = (to: Stage, when: Date, actor: "user" | "system" = "system", note: string | null = null) => {
      eventRows.push({ id: r.uuid(), companyId, fromStage: stage, toStage: to, actor, note, createdAt: when });
      stage = to;
    };
    move("audited", audited);
    move("scored", scored, "system", `tier ${final.tier}, priority ${final.priority}`);

    // ---- Outreach ----------------------------------------------------------
    const wanted = Boolean(plan) || final.tier !== "C";
    // Everyone worth writing to has an address in the demo.
    if (wanted) c.email ??= `contato@${normalizeText(c.name).replace(/[^a-z0-9]+/g, "-")}.test`;
    const offer = rules.bestOffer;
    const first = problems[0]?.text ?? "Não achamos um jeito fácil de agendar com vocês pela internet.";
    /** Writes versions A and B; returns the approved one, or null while they wait for review. */
    const write = (step: number, when: Date, approve: boolean) => {
      const generationId = r.uuid();
      const chosen = r.int(0, 1);
      const ids = OPENERS[offer].map(([subject, angle], v) => {
        const refCode = r.code(6);
        const intro =
          v === 0
            ? `Olá, equipe ${c.name}!\n\nTestei a presença de vocês na internet e uma coisa chamou a atenção: ${first}`
            : `Olá! Pesquisei ${c.niche} em ${c.city} e cheguei até vocês. Um detalhe pode estar custando clientes: ${first}`;
        const text =
          step === 0
            ? `${intro}\n\nPosso mandar um vídeo de 2 minutos com os 3 ajustes que mais trariam contatos, sem compromisso. Quer ver?`
            : `Olá, equipe ${c.name}!\n\n${FOLLOW_UP[step - 1]}`;
        const body = `${text}\n\n${whatsappLink(brand, "email", refCode)}`;
        const full = step ? `Re: ${OPENERS[offer][0]?.[0]}` : subject;
        const id = r.uuid();
        const status = !approve ? ("pending" as const) : v === chosen ? ("approved" as const) : ("superseded" as const);
        draftRows.push({
          id,
          companyId,
          generationId,
          channel: "email",
          variant: v === 0 ? "A" : "B",
          step,
          status,
          subject: full,
          body,
          originalSubject: full,
          originalBody: body,
          angle: step ? "valor novo" : angle,
          rationale: "Abre com o problema mais fácil de conferir pelo próprio dono.",
          findingsUsed: problems.slice(0, 1).map((f) => ({ code: f.code, text: f.text })),
          refCode,
          model: config.models.drafting,
          decidedAt: approve ? new Date(when.getTime() + 40 * 60_000) : null,
          createdAt: when,
        });
        if (status === "approved") {
          actionRows.push({
            actor: "user",
            action: "draft.approve",
            entityType: "draft",
            entityId: id,
            details: { channel: "email", variant: v === 0 ? "A" : "B", edited: step === 0 && i % 4 === 0 },
            createdAt: new Date(Math.min(when.getTime() + 40 * 60_000, now.getTime())),
          });
        }
        return { id, subject: full, body };
      });
      llm("draft", n, companyId, when);
      return approve ? (ids[chosen] as (typeof ids)[number]) : null;
    };
    const send = (step: number, days: number, status: "sent" | "bounced" = "sent") => {
      const written = at(days, 9);
      const d = write(step, written, true);
      if (!d) return written;
      const sentAt = at(days, r.int(10, 16));
      messageRows.push({
        id: r.uuid(),
        companyId,
        draftId: d.id,
        channel: "email",
        status,
        recipient: c.email as string,
        subject: d.subject,
        body: `${d.body}\n\n${emailFooter(brand, "https://demo.test/o/exemplo")}`,
        statusReason: status === "bounced" ? "The address does not exist or refused the email" : null,
        claimedAt: sentAt,
        sentAt,
        createdAt: written,
      });
      return sentAt;
    };

    if (wanted && age >= 1) {
      // Written the day after it was found.
      const day = age - 1;
      move("draft_ready", at(day, 9, 5));
      const waitsForReview = !plan && age <= 2;
      if (waitsForReview) write(0, at(day, 9, 5), false);
      else {
        const sentAt = send(0, day, plan?.path === "bounced" ? "bounced" : "sent");
        move("contacted", sentAt, "system", "email sent");
        for (const [k, after] of config.outreach.followUps.days.entries()) {
          if (after > day || (plan && plan.replyAfter <= after)) break;
          // The latest ones still wait in the queue, so the demo shows a follow-up to review.
          if (!plan && k === 0 && day - after < 2) write(1, at(day - after, 8, 30), false);
          else send(k + 1, day - after);
        }
        if (plan) follow(plan, day, companyId, move);
      }
    }
    companyRows.push({
      ...c,
      stage,
      platform: facts.html?.platform ?? null,
      lastAuditedAt: audited,
      tier: final.tier,
      priority: final.priority,
      scoredAt: scored,
      placesFetchedAt: now,
      createdAt: found,
      updatedAt: found,
    });

    function follow(p: (typeof PATHS)[number], day: number, id: string, go: typeof move) {
      if (p.path === "bounced") return;
      const replied = day - p.replyAfter;
      if (p.path === "opted_out") return go("opted_out", at(replied, 15), "system", "asked to stop (email)");
      go("replied", at(replied, 14, 0), "system", p.whatsapp ? "wrote on WhatsApp" : "replied on email");
      let conversationId: string | null = null;
      if (p.whatsapp) {
        const t = THREADS[p.whatsapp];
        conversationId = r.uuid();
        const start = at(replied, 14, 0).getTime();
        const line = (k: number) => new Date(start + k * 2 * 60_000);
        const human = Boolean(t.handoff);
        conversationRows.push({
          id: conversationId,
          companyId: id,
          waUserId: `BR.demo${i}`,
          profileName: `Pessoa Exemplo ${i + 1}`,
          mode: human ? "human" : "bot",
          handoffReason: t.handoff,
          handoffAt: human ? line(t.lines.length - 1) : null,
          lastInboundAt: line(t.lines.findLastIndex(([who]) => who === "lead")),
          lastMessageAt: line(t.lines.length - 1),
          createdAt: line(0),
        });
        t.lines.forEach(([author, text], k) => {
          const lead = author === "lead";
          waRows.push({
            id: r.uuid(),
            conversationId: conversationId as string,
            author,
            status: lead ? "received" : "read",
            text,
            sentAt: lead ? null : line(k),
            createdAt: line(k),
          });
          if (!lead) llm("whatsapp", n, id, line(k));
        });
        qualificationRows.push({
          companyId: id,
          mainPain:
            p.whatsapp === "slowSite" ? "O site demora e os clientes desistem" : "Atendimento manual toma tempo",
          serviceInterest: p.whatsapp === "price" ? "ecommerce" : p.whatsapp === "slowSite" ? "website" : "automation",
          timeline: p.whatsapp === "slowSite" ? "urgent" : null,
          decisionMaker: p.whatsapp === "slowSite" ? true : null,
        });
      }
      if (p.path === "replied") return;
      go("qualified", at(replied, 14, 8), p.whatsapp ? "system" : "user");
      if (p.path === "qualified") return;
      const booked = at(replied, 14, 12);
      go("call_booked", booked, p.whatsapp ? "system" : "user");
      const callDay = p.callIn != null ? -p.callIn : Math.max(replied - 3, 1);
      const startsAt = new Date(today - callDay * DAY + (14.5 + (i % 4)) * 3_600_000);
      const callId = r.uuid();
      if (p.callIn == null) {
        actionRows.push({
          actor: "user",
          action: "call.outcome",
          entityType: "call",
          entityId: callId,
          details: { outcome: "done" },
          createdAt: new Date(startsAt.getTime() + 30 * 60_000),
        });
      }
      callRows.push({
        id: callId,
        companyId: id,
        conversationId,
        provider: "google",
        status: p.callIn != null ? "booked" : "done",
        startsAt,
        endsAt: new Date(startsAt.getTime() + 20 * 60_000),
        createdAt: booked,
      });
      if (p.path === "call_booked") return;
      if (p.path === "lost") return go("lost", at(callDay - 1, 17), "user", "Vai deixar para o ano que vem");
      go("proposal_sent", at(callDay - 1, 11), "user");
      if (p.path === "won") go("won", at(Math.max(callDay - 6, 0), 16), "user", "Site novo, entrega em 4 semanas");
    }
  }

  for (const s of spent.values()) {
    const campaignId = campaignIds[s.campaign] as string;
    spendRows.push({ campaignId, day: s.day, requests: s.requests, costUsd: s.requests * PLACES_USD });
  }
  for (const [n, x] of NICHES.entries()) {
    const requests = [...spent.values()].filter((s) => s.campaign === n).reduce((sum, s) => sum + s.requests, 0);
    const created = at(80 - n * 3, 8);
    const cities = TOWNS.map((t) => `${t}, RS`);
    campaignRows.push({
      id: campaignIds[n],
      name: x.campaign,
      niche: x.niche,
      queryTemplate: "{niche} em {city}",
      cities,
      status: "done",
      placesRequestCap: 200,
      placesRequestsUsed: requests,
      estCostUsd: requests * PLACES_USD,
      llmBudgetUsd: 5,
      llmCostUsd: llmUsd[n] ?? 0,
      createdAt: created,
    });
    const mine = linkRows.filter((l) => l.campaignId === campaignIds[n]);
    for (const [k, city] of cities.entries()) {
      const count = companyRows.filter((c) => c.city === TOWNS[k] && mine.some((l) => l.companyId === c.id)).length;
      queryRows.push({
        campaignId: campaignIds[n] as string,
        city,
        query: `${x.niche} em ${city}`,
        page: 1,
        status: "done",
        resultCount: count + r.int(0, 3),
        created: count,
        createdAt: created,
      });
    }
  }

  // ---- The rest of the screens --------------------------------------------
  const [a, b] = companyRows.slice(60, 62);
  if (a?.id && b?.id) {
    dedupeRows.push({ companyA: b.id, companyB: a.id, rule: "fuzzy_name_city", similarity: 0.68, createdAt: at(2, 9) });
  }
  for (const [k, kind] of (
    ["discover_query", "audit_lead", "score_lead", "draft_outreach", "send_email"] as const
  ).entries()) {
    const t = at(k === 4 ? 1 : 0, 9, k * 3);
    jobRows.push({
      kind,
      idempotencyKey: `demo:${kind}`,
      status: "succeeded",
      attempts: 1,
      maxAttempts: config.jobs.maxAttempts,
      startedAt: t,
      finishedAt: new Date(t.getTime() + 4000),
      createdAt: t,
    });
  }
  cnpjRows.push({
    id: r.uuid(),
    niche: "clínica odontológica",
    cnaes: ["8630504"],
    cities: TOWNS.slice(0, 3).map((name) => ({ name, state: "RS" })),
    status: "done",
    dataset: dayKeySP(new Date(today - 30 * DAY)).slice(0, 7),
    matched: 64,
    skipped: 31,
    created: companyRows.filter((c) => c.source === "cnpj").length,
    merged: 9,
    startedAt: at(12, 10),
    finishedAt: at(12, 10, 59),
    createdAt: at(12, 10, 0),
  });
  const optedOut = companyRows.find((c) => c.stage === "opted_out");
  if (optedOut?.email) {
    const valueHash = await hashSuppressionKey({ kind: "email", value: optedOut.email }, env.SUPPRESSION_SECRET);
    suppressionRows.push({ kind: "email", valueHash, reason: "asked to stop (email)", createdAt: at(18, 15) });
  }

  const waiting = companyRows.filter((c) => c.tier === "A" && c.stage === "draft_ready");
  const answered = companyRows.filter((c) => c.stage === "replied" || c.stage === "qualified");
  const chatId = r.uuid();
  chatRows.push({ id: chatId, title: "O que eu faço hoje?", createdAt: at(0, 8), updatedAt: at(0, 8) });
  const talk: ["user" | "assistant", string, string[], string[]][] = [
    ["user", "O que eu faço hoje?", [], []],
    [
      "assistant",
      [
        "Hoje vale começar pelo que já está quente:",
        `- 1 conversa marcada para hoje (em "Calls").`,
        `- 1 contato esperando você no WhatsApp, sobre preço de loja virtual (em "Conversations").`,
        `- ${waiting.length} leads A com rascunho para revisar (em "Approval queue").`,
      ].join("\n"),
      ["get_today"],
      [],
    ],
    ["user", "Quem respondeu e ainda não marcou conversa?", [], []],
    [
      "assistant",
      `São ${answered.length}:\n${answered.map((c) => `- ${c.name}, ${c.city}`).join("\n")}`,
      ["search_leads"],
      answered.map((c) => c.id as string),
    ],
  ];
  talk.forEach(([role, text, tools, leadIds], k) => {
    const createdAt = new Date(at(0, 8, 0).getTime() + k * 30_000);
    chatMessageRows.push({ id: r.uuid(), chatId, role, text, tools, leadIds, createdAt });
    if (role === "assistant") llm("assistant", null, null, createdAt);
  });
  return out;
}

/** About what one call costs at list price. */
const LLM_COST = {
  score: ["bulk", 1800, 220, 0.0024],
  review_summary: ["bulk", 900, 120, 0.0012],
  draft: ["drafting", 2600, 700, 0.018],
  assistant: ["assistant", 3000, 300, 0.014],
  whatsapp: ["agent", 2800, 160, 0.011],
} as const;
const PLACES_USD = 0.028;

function makeLead(r: Random, i: number, studio: string) {
  const n = i % NICHES.length;
  const x = NICHES[n] as (typeof NICHES)[number];
  // 30 words by 4 niches: no name comes twice.
  const word = NAMES[Math.floor(i / NICHES.length) % NAMES.length] as string;
  const name = `${r.pick<string>(x.prefix)} ${word}`;
  const slug = normalizeText(name).replace(/[^a-z0-9]+/g, "-");
  const planned = i < PATHS.length;
  const hasSite = r.chance(0.78);
  const domain = hasSite ? `${slug}.test` : null;
  const fromReceita = !planned && r.chance(0.15);
  const rating = Math.round((3.8 + r.int(0, 11) / 10) * 10) / 10;
  const reviewCount = planned ? r.int(80, 420) : r.int(4, 260);
  const score = planned ? r.int(18, 38) : r.int(20, 88);
  const social = r.chance(0.55);
  const instagram: InstagramFacts | null = social
    ? {
        handle: `demo_${slug.replaceAll("-", "_")}`.slice(0, 30),
        website: domain ? `https://${domain}/` : r.chance(0.5) ? "https://linktr.ee/exemplo" : null,
        followers: r.int(300, 9000),
        posts30d: r.int(0, 14),
      }
    : null;
  const html: HtmlChecks | null = domain
    ? {
        finalUrl: `https://${domain}/`,
        https: !r.chance(0.12),
        viewport: !r.chance(0.15),
        title: name,
        metaDescription: r.chance(0.5) ? `${name}: ${x.niche}` : null,
        h1Count: r.int(0, 2),
        whatsapp: r.chance(0.5),
        booking: n < 2 && r.chance(0.2) ? ["Doctoralia"] : [],
        contactForm: r.chance(0.6),
        copyrightYear: r.int(2017, 2026),
        platform: r.pick<Platform>(x.platforms),
        platformEvidence: [],
        chatWidgets: r.chance(0.1) ? ["JivoChat"] : [],
        internalLinks: [],
        phoneDigits: [],
        instagramHandles: [],
        emails: [`contato@${domain}`],
      }
    : null;
  const pain = r.chance(0.35) ? r.int(2, 4) : 0;
  const place = fromReceita ? null : { rating, reviewCount };
  const facts: AuditFacts = {
    status: domain ? "ok" : "no_website",
    url: html?.finalUrl ?? null,
    niche: x.niche,
    html,
    pagespeed: html && {
      score,
      lcpMs: Math.round(14_000 - score * 130 + r.int(-400, 400)),
      cls: r.int(0, 30) / 100,
      inpMs: r.chance(0.3) ? r.int(120, 620) : null,
    },
    brokenLinks: html && { checked: 20, broken: r.chance(0.2) ? [`${html.finalUrl}equipe`] : [] },
    reviews: place && {
      reviewed: 5,
      counts: { slow_reply: pain, whatsapp: r.chance(0.12) ? 2 : 0, phone: 0, booking: n < 2 && pain ? 2 : 0 },
    },
    place,
    instagram,
  };
  const company = {
    id: random(1000 + i).uuid(),
    name,
    normalizedName: normalizeText(name),
    matchName: normalizeText(word),
    city: TOWNS[(i * 5 + n) % TOWNS.length] as string,
    cityNormalized: normalizeText(TOWNS[(i * 5 + n) % TOWNS.length] as string),
    state: "RS",
    niche: x.niche as string,
    notes: i === 0 ? `Lead fictício da demonstração do ${studio}.` : null,
    domain,
    websiteUrl: html?.finalUrl ?? null,
    email: domain || planned || r.chance(0.4) ? `contato@${slug}.test` : null,
    phoneE164: `+55009${String(10_000_000 + i)}`,
    instagramHandle: instagram?.handle ?? null,
    googleRating: place?.rating ?? null,
    googleReviewCount: place?.reviewCount ?? null,
    source: fromReceita ? ("cnpj" as const) : ("google_places" as const),
    cnae: x.cnae as string,
    companySize: r.pick<CompanySize>(["micro", "small", "small", "other"]),
    openedOn: `${r.int(1998, 2023)}-0${r.int(1, 9)}-1${r.int(0, 9)}`,
  };
  return { n, c: company, facts };
}
