import { z } from "zod";
import { progressConfigSchema } from "./progress-config.ts";
import { SERVICE_INTERESTS } from "./qualification.ts";
import { scoringConfigSchema } from "./scoring-config.ts";
import { BOOKING_PROVIDERS, NOTIFY_EVENTS, STAGES, TIERS } from "./stages.ts";

/**
 * Tunables that are not secrets. Everything has a sane default so the app
 * boots with no config; override via the APP_CONFIG env var (JSON).
 */
export const appConfigSchema = z.object({
  models: z
    .object({
      bulk: z.string().default("claude-haiku-5-5"),
      drafting: z.string().default("claude-sonnet-5-5"),
      agent: z.string().default("claude-sonnet-5-5"),
      assistant: z.string().default("claude-sonnet-5-5"),
    })
    .prefault({}),
  /** Who is prospecting and what is sold. Injected into prompts and emails, so another instance only changes config. */
  brand: z
    .object({
      name: z.string().min(1).default("Webcraftz"),
      operatorName: z.string().min(1).default("Diego Vargas"),
      about: z.string().default("desenvolvedor de sites e automações, 13+ anos de experiência"),
      websiteUrl: z.url({ protocol: /^https?$/ }).default("https://webcraftz.com.br"),
      /** E.164, e.g. "+5554999990000". Drafting is off until this is set, because every draft carries a wa.me link. */
      whatsappNumber: z
        .string()
        .regex(/^\+\d{10,15}$/)
        .nullable()
        .default(null),
      /** Must be on the sending subdomain (SPF, DKIM, DMARC). Sending is off until this is set. */
      senderEmail: z.email().nullable().default(null),
      /** Where replies go; defaults to senderEmail. */
      replyTo: z.email().nullable().default(null),
      services: z
        .array(z.string())
        .default([
          "Sites e landing pages (WordPress ou Next.js), redesign, velocidade e SEO",
          "Lojas virtuais (WooCommerce, migração de plataforma, correções)",
          "Automação com IA: atendimento no WhatsApp/Instagram, qualificação, agendamento e integrações",
        ]),
    })
    .prefault({}),
  llm: z
    .object({
      /** USD per million tokens. A model missing here cannot be called, so no call goes uncosted. */
      prices: z
        .record(
          z.string(),
          z.object({
            input: z.number().nonnegative(),
            output: z.number().nonnegative(),
            cacheWrite: z.number().nonnegative(),
            cacheRead: z.number().nonnegative(),
          }),
        )
        .default({
          "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
          "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
          "claude-sonnet-5-6": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
        }),
      /** All Claude calls of one São Paulo day except the WhatsApp agent's. Checked before each call. */
      dailyBudgetUsd: z.number().nonnegative().default(3),
      /** The WhatsApp agent has its own cap, so a big campaign never cuts off a live conversation. */
      agentDailyBudgetUsd: z.number().nonnegative().default(2),
      /** The assistant's share of the daily budget. */
      assistantDailyBudgetUsd: z.number().nonnegative().default(1),
      /** Default Claude cap for a new campaign. */
      defaultCampaignBudgetUsd: z.number().positive().default(5),
      timeoutMs: z.number().int().positive().default(120_000),
    })
    .prefault({}),
  scoring: scoringConfigSchema.prefault({}),
  /** Points, levels, weekly goal and badges of the Progress page. */
  gamification: progressConfigSchema.prefault({}),
  outreach: z
    .object({
      /** Leads in these tiers get drafts right after scoring. Others only on request. */
      autoDraftTiers: z.array(z.enum(TIERS)).default(["A", "B"]),
      offers: z
        .array(z.string())
        .default([
          "um vídeo de 2 minutos mostrando os 3 ajustes que mais trariam contatos",
          "um esboço de como a página inicial ficaria no celular",
          "uma lista curta com 3 correções, sem compromisso",
        ]),
      emailMaxWords: z.number().int().positive().default(120),
      subjectMaxWords: z.number().int().positive().default(6),
      dmMaxWords: z.number().int().positive().default(60),
      linkedinMaxChars: z.number().int().positive().max(300).default(300),
      /** Recent reject reasons and regeneration notes shown to the model. */
      feedbackExamples: z.number().int().min(0).max(20).default(5),
      followUps: z
        .object({
          /** Days after the first message. One entry per follow-up; an empty list turns them off. */
          days: z.array(z.number().int().min(1).max(60)).max(2).default([4, 10]),
          /** Never closer than this to the previous message, however late that one was approved. */
          minGapDays: z.number().int().min(1).default(4),
          emailMaxWords: z.number().int().positive().default(80),
        })
        .refine((f) => f.days.every((d, i) => i === 0 || d > (f.days[i - 1] ?? 0)), "days must go up")
        .prefault({}),
    })
    .prefault({}),
  email: z
    .object({
      /** Hard cap per São Paulo day, re-checked at send time. */
      dailyCap: z.number().int().min(0).max(50).default(20),
      /** Emails leave only inside this window (São Paulo time). */
      startHour: z.number().int().min(0).max(23).default(9),
      endHour: z.number().int().min(1).max(24).default(18),
      weekdaysOnly: z.boolean().default(true),
      /** Minimum gap between two emails. */
      minGapMinutes: z.number().int().min(0).default(4),
      timeoutMs: z.number().int().positive().default(30_000),
    })
    .prefault({}),
  /** Reading replies and bounces from the sending mailbox. Off until IMAP_URL is set. */
  mailbox: z
    .object({
      folder: z.string().min(1).default("INBOX"),
      pollMinutes: z.number().int().min(1).default(5),
      /** On the very first read, how far back to look. */
      firstReadDays: z.number().int().min(1).max(30).default(3),
      maxMessagesPerRead: z.number().int().positive().max(500).default(100),
      timeoutMs: z.number().int().positive().default(30_000),
    })
    .prefault({}),
  /** Business Discovery. Off until INSTAGRAM_ACCESS_TOKEN and INSTAGRAM_USER_ID are set. */
  instagram: z
    .object({
      graphVersion: z
        .string()
        .regex(/^v\d+\.\d+$/)
        .default("v26.0"),
      /** A profile is read again only after this. */
      refreshDays: z.number().int().positive().default(30),
      /** Profile data not read again for this long is deleted. */
      retentionDays: z.number().int().positive().default(90),
      /** Active = at least this many posts in the last 30 days. */
      activePosts30d: z.number().int().positive().default(2),
      /** Meta allows about 200 calls an hour for one user of the app. Stay under it. */
      maxPerHour: z.number().int().positive().default(150),
      timeoutMs: z.number().int().positive().default(15_000),
    })
    .prefault({}),
  /** Import of the Receita Federal open data, run on a computer with `pnpm cnpj:import`. */
  cnpj: z
    .object({
      batchSize: z.number().int().min(10).max(2000).default(200),
      /** An email or phone used by more companies than this is the accountant's, not the company's. */
      maxSharedContact: z.number().int().min(1).default(2),
    })
    .prefault({}),
  assistant: z
    .object({
      maxToolRounds: z.number().int().min(1).max(12).default(6),
      retentionDays: z.number().int().positive().default(90),
    })
    .prefault({}),
  whatsapp: z
    .object({
      graphVersion: z
        .string()
        .regex(/^v\d+\.\d+$/)
        .default("v26.0"),
      /** People send several short messages in a row; the bot waits this long and answers them together. */
      replyDelaySeconds: z.number().int().min(0).max(60).default(6),
      /** The bot never answers a message older than this (an outage, a late webhook). The operator is told instead. */
      maxReplyAgeMinutes: z.number().int().positive().default(120),
      /** More bot messages than this to one person in a day hands the conversation to the operator. */
      maxBotMessagesPerDay: z.number().int().positive().default(40),
      maxToolRounds: z.number().int().min(1).max(12).default(6),
      historyMessages: z.number().int().min(2).max(100).default(30),
      /** Conversations with no message for this long are deleted (LGPD). */
      retentionDays: z.number().int().positive().default(180),
      timeoutMs: z.number().int().positive().default(15_000),
      /** Meta's list price per message in USD, for the spend display. Brazil, since 2026-10-01. */
      messageCostUsd: z.number().nonnegative().default(0.0068),
      /** Fixed texts. {operator} is replaced by brand.operatorName. */
      optOutReply: z.string().min(1).default("Tudo bem, obrigado por avisar! Não vou mais te enviar mensagens."),
      handoffReply: z
        .string()
        .min(1)
        .default("Obrigado pela mensagem! {operator} vai te responder pessoalmente, normalmente no mesmo dia útil."),
      /**
       * Approved utility template for call reminders outside the 24h window. Its body has two variables,
       * the time and the meeting link, and its first button is a quick reply ("Remarcar"). Null = no reminder outside the window.
       */
      reminderTemplate: z
        .object({ name: z.string().regex(/^[a-z0-9_]+$/), language: z.string().default("pt_BR") })
        .nullable()
        .default(null),
    })
    .prefault({}),
  booking: z
    .object({
      /** Null = the bot offers no times and hands scheduling to the operator. */
      provider: z.enum(BOOKING_PROVIDERS).nullable().default(null),
      googleCalendarId: z.string().min(1).default("primary"),
      calEventTypeId: z.number().int().positive().nullable().default(null),
      durationMinutes: z.number().int().min(5).max(240).default(20),
      stepMinutes: z.number().int().min(5).max(240).default(30),
      bufferMinutes: z.number().int().min(0).max(120).default(10),
      /** 0 = Sunday. */
      weekdays: z.array(z.number().int().min(0).max(6)).default([1, 2, 3, 4, 5]),
      startHour: z.number().int().min(0).max(23).default(9),
      endHour: z.number().int().min(1).max(24).default(18),
      minNoticeHours: z.number().min(0).default(3),
      horizonDays: z.number().int().min(1).max(60).default(10),
      reminderHours: z.array(z.number().positive()).default([24, 1]),
      /** How often upcoming calls are compared with the calendar, to notice one moved or cancelled there. */
      syncMinutes: z.number().int().positive().default(15),
      timeoutMs: z.number().int().positive().default(15_000),
    })
    .prefault({}),
  /** Real cases only. The bot can send these and nothing else. */
  portfolio: z
    .array(
      z.object({
        service: z.enum(SERVICE_INTERESTS),
        title: z.string().min(1).max(120),
        description: z.string().max(400).default(""),
        url: z.url({ protocol: /^https$/ }),
      }),
    )
    .default([]),
  notifications: z
    .object({
      /** telegram needs TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID; email needs SMTP_URL and `email`. */
      channel: z.enum(["telegram", "email", "none"]).default("none"),
      email: z.email().nullable().default(null),
      events: z.array(z.enum(NOTIFY_EVENTS)).default([...NOTIFY_EVENTS]),
      /** São Paulo hour of the daily digest. */
      digestHour: z.number().int().min(0).max(20).default(8),
      timeoutMs: z.number().int().positive().default(10_000),
    })
    .prefault({}),
  /** Connection to the CRM (wbzcrm). Off until CRM_BASE_URL and CRM_API_TOKEN are set. */
  crm: z
    .object({
      /** Leads in these stages go to the CRM by themselves. Others only when sent by hand. */
      autoPushStages: z
        .array(z.enum(STAGES).exclude(["opted_out"]))
        .default(["replied", "qualified", "call_booked", "proposal_sent", "won"]),
      /** How often to read opt-outs and deal changes from the CRM, in case a webhook was missed. */
      pullMinutes: z.number().int().positive().default(10),
      timeoutMs: z.number().int().positive().default(15_000),
    })
    .prefault({}),
  dedupe: z
    .object({
      /** pg_trgm-style similarity (0..1) on niche-stripped names, same city, to flag a fuzzy duplicate. */
      fuzzyThreshold: z.number().min(0).max(1).default(0.6),
      /** A phone match whose names are less similar than this goes to review instead of merging. */
      phoneNameMinSimilarity: z.number().min(0).max(1).default(0.5),
      /** Words stripped from normalized names before fuzzy matching (accent-free, lowercase). */
      nicheStopwords: z.array(z.string()).default([
        // connectors
        "de",
        "da",
        "do",
        "das",
        "dos",
        "e",
        "em",
        "the",
        "and",
        // health / dental
        "clinica",
        "clinicas",
        "consultorio",
        "odontologia",
        "odontologica",
        "odontologico",
        "odonto",
        "dentista",
        "dentistas",
        "dental",
        "saude",
        "medica",
        "medico",
        "medicina",
        "estetica",
        "fisioterapia",
        "psicologia",
        "nutricao",
        "veterinaria",
        "veterinario",
        // legal / real estate / services
        "advocacia",
        "advogados",
        "advogado",
        "associados",
        "escritorio",
        "imobiliaria",
        "imoveis",
        "corretora",
        "contabilidade",
        "contabil",
        "consultoria",
        "servicos",
        // retail / other common niches
        "academia",
        "escola",
        "colegio",
        "studio",
        "estudio",
        "salao",
        "barbearia",
        "restaurante",
        "pet",
        "shop",
        "loja",
        "comercio",
        "centro",
        "grupo",
      ]),
    })
    .prefault({}),
  places: z
    .object({
      /** Text Search (New) pages per query; each page is one billed request with up to 20 results. */
      maxPagesPerQuery: z.number().int().min(1).max(3).default(3),
      /** Default request cap for a new campaign (Text Search + Place Details calls). */
      defaultRequestCap: z.number().int().positive().default(100),
      /** List-price estimates in USD per request, for the spend display. Free monthly usage is not subtracted. */
      textSearchCostUsd: z.number().nonnegative().default(0.035),
      placeDetailsCostUsd: z.number().nonnegative().default(0.025),
      /** Google's terms: only place_id may be kept indefinitely. Other Places values expire after this. */
      contentTtlDays: z.number().int().positive().max(30).default(30),
      /** Max Places calls per second across the app (token bucket). */
      ratePerSecond: z.number().positive().default(5),
      /** Fetch the 5 most relevant reviews (Place Details) during the audit and count pain phrases. */
      reviewSignals: z.boolean().default(true),
      /** Only look up reviews for places with at least this many Google reviews (fewer rarely say anything useful). */
      reviewSignalsMinReviews: z.number().int().min(0).default(10),
      /** Let Haiku summarize the reviews (kept for contentTtlDays, no names, no quotes). */
      reviewSummary: z.boolean().default(true),
      languageCode: z.string().default("pt-BR"),
      regionCode: z.string().default("BR"),
    })
    .prefault({}),
  audit: z
    .object({
      timeoutMs: z.number().int().positive().max(30_000).default(10_000),
      maxBytes: z
        .number()
        .int()
        .positive()
        .default(2 * 1024 * 1024),
      maxRedirects: z.number().int().min(0).max(10).default(5),
      /** Internal links checked for 404s per audit. */
      linkSample: z.number().int().min(0).max(50).default(20),
      pagespeedTimeoutMs: z.number().int().positive().default(60_000),
      /** PageSpeed results are reused for this long. */
      pagespeedCacheDays: z.number().int().positive().default(7),
      userAgent: z.string().default("WebcraftzProspectorAudit/1.0 (+site audit; contact via site owner)"),
      /** Raw HTML excerpts and raw API responses are deleted after this many days (docs/security.md). */
      rawRetentionDays: z.number().int().positive().default(90),
    })
    .prefault({}),
  findings: z
    .object({
      /** PageSpeed mobile performance below this is a finding. */
      poorPerformanceScore: z.number().int().min(0).max(100).default(50),
      slowLcpMs: z.number().int().positive().default(4000),
      poorCls: z.number().positive().default(0.25),
      slowInpMs: z.number().int().positive().default(500),
      /** Copyright year this many years behind the current year or more is a finding. */
      staleCopyrightYears: z.number().int().positive().default(2),
      brokenLinksMin: z.number().int().positive().default(1),
      /** Reviews mentioning a pain phrase at least this many times make a finding. */
      reviewPainMin: z.number().int().positive().default(1),
      /** Niches (accent-free substrings) where missing online booking is a finding. */
      bookingNicheKeywords: z
        .array(z.string())
        .default([
          "clinica",
          "odonto",
          "dent",
          "estetica",
          "fisio",
          "psico",
          "nutri",
          "salao",
          "barbearia",
          "veterin",
          "medic",
          "pilates",
          "academia",
        ]),
    })
    .prefault({}),
  jobs: z
    .object({
      maxAttempts: z.number().int().min(1).max(20).default(5),
      /** Retry delay = base × 4^(attempt-1), capped at 6h. */
      backoffBaseSeconds: z.number().int().positive().default(30),
      /** A job stuck in `running` longer than this is considered lost and retried. */
      staleRunningMinutes: z.number().int().positive().default(15),
    })
    .prefault({}),
  import: z
    .object({
      maxRows: z.number().int().positive().default(5000),
      maxBytes: z
        .number()
        .int()
        .positive()
        .default(5 * 1024 * 1024),
    })
    .prefault({}),
});

export type AppConfig = z.infer<typeof appConfigSchema>;

export function loadAppConfig(raw?: string | null): AppConfig {
  const parsed = raw ? JSON.parse(raw) : {};
  return appConfigSchema.parse(parsed);
}

export const defaultConfig: AppConfig = appConfigSchema.parse({});
