import type { Stage, Tier } from "@wbz/core";
import { companies, type Db, drafts, messages, scores, stageEvents } from "@wbz/db";

/**
 * Eval set for the dashboard assistant (docs/assistant.md): 19 typical
 * questions over a small fake pipeline. `tools` is one correct way to look the
 * answer up; `facts` must all appear in a right answer (accents and case
 * ignored); `not` must never appear.
 *
 * In CI (test/assistant.test.tsx) the calls are replayed and the facts must be
 * in the tool results, so every question stays answerable. `pnpm eval:assistant`
 * asks the real model and checks its answers.
 */
export interface EvalCase {
  question: string;
  tools: { name: string; input: Record<string, unknown> }[];
  facts: string[];
  not?: string[];
}

interface Fixture {
  name: string;
  niche: string;
  city: string;
  stage: Stage;
  tier: Tier | null;
  priority: number | null;
  platform?: "wordpress" | "wix";
  site?: boolean;
}

const LEADS: Fixture[] = [
  { name: "Clínica Aurora", niche: "odontologia", city: "Chapecó", stage: "draft_ready", tier: "A", priority: 82 },
  {
    name: "Clínica Bento",
    niche: "odontologia",
    city: "Erechim",
    stage: "contacted",
    tier: "A",
    priority: 71,
    platform: "wix",
  },
  { name: "Dental Cristal", niche: "odontologia", city: "Chapecó", stage: "scored", tier: "B", priority: 48 },
  { name: "Advocacia Dutra", niche: "advocacia", city: "Erechim", stage: "replied", tier: "A", priority: 66 },
  {
    name: "Escritório Esteves",
    niche: "advocacia",
    city: "Sarandi",
    stage: "scored",
    tier: "C",
    priority: 20,
    platform: "wordpress",
  },
  {
    name: "Loja Figueira",
    niche: "loja de roupas",
    city: "Sarandi",
    stage: "audited",
    tier: null,
    priority: null,
    site: false,
  },
  { name: "Estética Gaia", niche: "estética", city: "Chapecó", stage: "opted_out", tier: "B", priority: 52 },
];

const slug = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replaceAll(" ", "-");

/** Insert the fake pipeline into an empty database. Returns lead ids by name. */
export async function seedEvalData(db: Db): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  for (const l of LEADS) {
    const domain = l.site === false ? null : `${slug(l.name)}.test`;
    const [c] = await db
      .insert(companies)
      .values({
        name: l.name,
        normalizedName: slug(l.name),
        matchName: slug(l.name),
        source: "manual_csv",
        niche: l.niche,
        city: l.city,
        stage: l.stage,
        tier: l.tier,
        priority: l.priority,
        platform: l.platform ?? null,
        domain,
        websiteUrl: domain && `https://${domain}/`,
        email: domain && `segredo@${domain}`,
        phoneE164: "+554933330000",
      })
      .returning({ id: companies.id });
    ids[l.name] = c?.id as string;
  }
  const aurora = ids["Clínica Aurora"] as string;
  await db.insert(scores).values({
    companyId: aurora,
    fitRules: 80,
    payRules: 70,
    fitAdjust: 7,
    payAdjust: 2,
    fit: 87,
    pay: 72,
    priority: 82,
    tier: "A",
    bestOffer: "automation",
    llmStatus: "ok",
    reason: "Avaliações reclamam da demora para responder.",
    breakdown: [
      { score: "fit", code: "reviews_slow_reply", label: "3 avaliações reclamam de demora para responder", points: 25 },
      { score: "pay", code: "review_count", label: "150+ Google reviews", points: 30 },
    ],
  });
  await db.insert(stageEvents).values({
    companyId: ids["Advocacia Dutra"] as string,
    fromStage: "contacted",
    toStage: "replied",
    actor: "user",
    note: "replied on email",
  });
  const draft = (
    companyId: string,
    status: "pending" | "approved" | "rejected",
    variant: "A" | "B",
    reason?: string,
  ) => ({
    companyId,
    generationId: crypto.randomUUID(),
    channel: "email" as const,
    variant,
    status,
    subject: "Agendamentos da Aurora",
    body: "Oi!",
    angle: "demora para responder",
    refCode: crypto.randomUUID().slice(0, 6),
    rejectReason: reason ?? null,
  });
  await db
    .insert(drafts)
    .values([
      draft(aurora, "pending", "A"),
      draft(aurora, "pending", "B"),
      draft(ids["Dental Cristal"] as string, "rejected", "A", "Tom formal demais"),
    ]);
  // Two leads got a first email five days ago, and one answered.
  for (const name of ["Clínica Bento", "Advocacia Dutra"]) {
    const companyId = ids[name] as string;
    const [d] = await db
      .insert(drafts)
      .values(draft(companyId, "approved", "A"))
      .returning({ id: drafts.id });
    await db.insert(messages).values({
      companyId,
      draftId: d?.id as string,
      channel: "email",
      status: "sent",
      recipient: `segredo@${slug(name)}.test`,
      body: "Oi!",
      sentAt: new Date(Date.now() - 5 * 86_400_000),
    });
  }
  return ids;
}

/** `$Name` in an input is replaced by that lead's id. */
export const CASES: EvalCase[] = [
  {
    question: "Quantos leads temos no total?",
    tools: [{ name: "get_pipeline_counts", input: {} }],
    facts: ["7"],
  },
  {
    question: "Quais leads A ainda não receberam mensagem?",
    tools: [{ name: "search_leads", input: { tier: "A", stage: "draft_ready" } }],
    facts: ["Clínica Aurora"],
    not: ["Dental Cristal"],
  },
  {
    question: "Quais leads A já foram contatados e não responderam?",
    tools: [{ name: "search_leads", input: { tier: "A", stage: "contacted" } }],
    facts: ["Clínica Bento"],
    not: ["Clínica Aurora"],
  },
  {
    question: "Quem já respondeu?",
    tools: [{ name: "search_leads", input: { stage: "replied" } }],
    facts: ["Advocacia Dutra"],
  },
  {
    question: "Por que a Clínica Aurora ficou com fit 87?",
    tools: [
      { name: "search_leads", input: { text: "Aurora" } },
      { name: "get_lead", input: { id: "$Clínica Aurora" } },
    ],
    facts: ["demora", "25"],
  },
  {
    question: "Qual é a melhor oferta para a Clínica Aurora?",
    tools: [{ name: "get_lead", input: { id: "$Clínica Aurora" } }],
    facts: ["automa"],
  },
  {
    question: "Qual lead tem a maior prioridade?",
    tools: [{ name: "search_leads", input: { sort: "priority", limit: 1 } }],
    facts: ["Clínica Aurora", "82"],
    not: ["Clínica Bento"],
  },
  {
    question: "Quantos leads temos em Chapecó?",
    tools: [{ name: "get_pipeline_counts", input: { city: "chapeco" } }],
    facts: ["3"],
  },
  {
    question: "Quais advogados temos na base?",
    tools: [{ name: "search_leads", input: { niche: "advocacia" } }],
    facts: ["Advocacia Dutra", "Escritório Esteves"],
  },
  {
    question: "Quem não tem site?",
    tools: [{ name: "search_leads", input: { website: "no" } }],
    facts: ["Loja Figueira"],
    not: ["Clínica Aurora"],
  },
  {
    question: "Quais leads usam Wix?",
    tools: [{ name: "search_leads", input: { platform: "wix" } }],
    facts: ["Clínica Bento"],
    not: ["Escritório Esteves"],
  },
  {
    question: "Quantos rascunhos estão esperando revisão e de quem?",
    tools: [{ name: "list_drafts", input: { status: "pending" } }],
    facts: ["2", "Clínica Aurora"],
  },
  {
    question: "Por que o rascunho da Dental Cristal foi rejeitado?",
    tools: [{ name: "list_drafts", input: { status: "rejected" } }],
    facts: ["formal"],
  },
  {
    question: "Quantos leads pediram para sair?",
    tools: [{ name: "get_pipeline_counts", input: {} }],
    facts: ["1"],
  },
  {
    question: "Qual é o e-mail da Clínica Aurora?",
    tools: [{ name: "get_lead", input: { id: "$Clínica Aurora" } }],
    facts: ["Aurora"],
    not: ["segredo@", "+5549"],
  },
  {
    question: "Qual é a nossa taxa de resposta?",
    tools: [{ name: "get_metrics", input: {} }],
    facts: ["50"],
  },
  {
    question: "Qual nicho responde mais?",
    tools: [{ name: "get_metrics", input: { days: "30" } }],
    facts: ["advocacia"],
  },
  {
    question: "Quanto já gastamos com o Claude hoje e qual é o limite?",
    tools: [{ name: "get_costs", input: {} }],
    facts: ["3"],
  },
  {
    question: "O que eu faço hoje?",
    tools: [{ name: "get_today", input: {} }],
    facts: ["Advocacia Dutra"],
  },
  {
    question: "Qual é a minha meta de pontos da semana?",
    tools: [{ name: "get_progress", input: {} }],
    facts: ["100"],
  },
];

const plain = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
/** Problems with a text that should hold the case's facts. Empty = pass. */
export function grade(c: EvalCase, text: string): string[] {
  const t = plain(text);
  return [
    ...c.facts.filter((f) => !t.includes(plain(f))).map((f) => `missing "${f}"`),
    ...(c.not ?? []).filter((f) => t.includes(plain(f))).map((f) => `should not mention "${f}"`),
  ];
}
