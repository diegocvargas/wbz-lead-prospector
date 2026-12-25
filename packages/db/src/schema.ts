import {
  type AssistantProposal,
  AUDIT_STATUSES,
  BOOKING_PROVIDERS,
  BUDGET_RANGES,
  CALL_STATUSES,
  CAMPAIGN_STATUSES,
  CHANNELS,
  CNPJ_RUN_STATUSES,
  COMPANY_SIZES,
  DEDUPE_RULES,
  DRAFT_STATUSES,
  type DraftIssue,
  INSTAGRAM_STATUSES,
  JOB_KINDS,
  JOB_STATUSES,
  LEAD_SOURCES,
  MESSAGE_STATUSES,
  PLATFORMS,
  type ScorePoint,
  SERVICE_INTERESTS,
  STAGES,
  SUPPRESSION_KINDS,
  TIERS,
  TIMELINES,
  WA_AUTHORS,
  WA_STATUSES,
  type WaContent,
} from "@wbz/core";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  check,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const stageEnum = pgEnum("stage", STAGES);
export const leadSourceEnum = pgEnum("lead_source", LEAD_SOURCES);
export const suppressionKindEnum = pgEnum("suppression_kind", SUPPRESSION_KINDS);
export const dedupeRuleEnum = pgEnum("dedupe_rule", DEDUPE_RULES);
export const dedupeStatusEnum = pgEnum("dedupe_status", ["pending", "dismissed", "grouped"]);
export const actorEnum = pgEnum("actor", ["system", "user"]);
export const campaignStatusEnum = pgEnum("campaign_status", CAMPAIGN_STATUSES);
export const jobKindEnum = pgEnum("job_kind", JOB_KINDS);
export const jobStatusEnum = pgEnum("job_status", JOB_STATUSES);
export const auditStatusEnum = pgEnum("audit_status", AUDIT_STATUSES);
export const platformEnum = pgEnum("platform", PLATFORMS);
export const tierEnum = pgEnum("tier", TIERS);
export const channelEnum = pgEnum("channel", CHANNELS);
export const draftStatusEnum = pgEnum("draft_status", DRAFT_STATUSES);
export const messageStatusEnum = pgEnum("message_status", MESSAGE_STATUSES);
export const importOutcomeEnum = pgEnum("import_outcome", ["created", "merged", "review", "suppressed", "invalid"]);

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

export const companies = pgTable(
  "companies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    normalizedName: text("normalized_name").notNull(),
    /** normalized_name minus niche words; what fuzzy matching compares. */
    matchName: text("match_name").notNull(),
    city: text("city"),
    cityNormalized: text("city_normalized"),
    state: text("state"),
    cnpj: text("cnpj"),
    domain: text("domain"),
    websiteUrl: text("website_url"),
    phoneE164: text("phone_e164"),
    email: text("email"),
    instagramHandle: text("instagram_handle"),
    niche: text("niche"),
    notes: text("notes"),
    // Receita Federal open data.
    legalName: text("legal_name"),
    /** Main activity code (CNAE), digits only. */
    cnae: text("cnae"),
    companySize: text("company_size", { enum: COMPANY_SIZES }),
    openedOn: date("opened_on"),
    /** Google place id: the only Places value the terms let us keep indefinitely. */
    placeId: text("place_id"),
    // Places content below expires after config.places.contentTtlDays (see prune job).
    address: text("address"),
    mapsUrl: text("maps_url"),
    googleRating: real("google_rating"),
    googleReviewCount: integer("google_review_count"),
    placesFetchedAt: timestamp("places_fetched_at", { withTimezone: true }),
    /**
     * Branch of a chain: points at the group's main lead (one level, never a chain of pointers).
     * The main lead has null here. Outreach (M3) drafts only for the main lead.
     */
    groupId: uuid("group_id").references((): AnyPgColumn => companies.id, { onDelete: "set null" }),
    /** Cache of the latest audit, for list filters. */
    platform: platformEnum("platform"),
    lastAuditedAt: timestamp("last_audited_at", { withTimezone: true }),
    /** Cache of the latest row in `scores`, for list filters and sorting. */
    tier: tierEnum("tier"),
    priority: integer("priority"),
    scoredAt: timestamp("scored_at", { withTimezone: true }),
    stage: stageEnum("stage").notNull().default("discovered"),
    source: leadSourceEnum("source").notNull(),
    ...timestamps,
  },
  (t) => [
    // Not unique: branches of one business can share a domain (see domain_city_mismatch).
    index("companies_domain_idx").on(t.domain),
    uniqueIndex("companies_cnpj_key").on(t.cnpj),
    index("companies_phone_idx").on(t.phoneE164),
    index("companies_city_idx").on(t.cityNormalized),
    index("companies_stage_idx").on(t.stage),
    index("companies_priority_idx").on(t.priority, t.id),
    uniqueIndex("companies_place_id_key").on(t.placeId),
    index("companies_group_idx").on(t.groupId),
    check("companies_group_not_self", sql`${t.groupId} <> ${t.id}`),
    index("companies_created_idx").on(t.createdAt, t.id),
    index("companies_match_name_trgm_idx").using("gin", sql`${t.matchName} gin_trgm_ops`),
    check("companies_cnpj_format", sql`${t.cnpj} ~ '^[0-9A-Z]{12}[0-9]{2}$'`),
    check("companies_state_format", sql`${t.state} ~ '^[A-Z]{2}$'`),
  ],
);

export const contacts = pgTable(
  "contacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    role: text("role"),
    email: text("email"),
    phoneE164: text("phone_e164"),
    linkedinUrl: text("linkedin_url"),
    notes: text("notes"),
    ...timestamps,
  },
  (t) => [index("contacts_company_idx").on(t.companyId)],
);

/** Where and when every stored value came from (LGPD). One row per field per observation. */
export const fieldSources = pgTable(
  "field_sources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    entityType: text("entity_type", { enum: ["company", "contact"] }).notNull(),
    entityId: uuid("entity_id").notNull(),
    field: text("field").notNull(),
    value: text("value").notNull(),
    source: leadSourceEnum("source").notNull(),
    /** e.g. the import id, a Places place_id, a CNPJ dataset date. */
    sourceRef: text("source_ref"),
    collectedAt: timestamp("collected_at", { withTimezone: true }).notNull().defaultNow(),
    /** When a provider's terms limit how long we may keep the value (Google Places: 30 days). Null = no limit. */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (t) => [index("field_sources_company_idx").on(t.companyId), index("field_sources_expires_idx").on(t.expiresAt)],
);

export const imports = pgTable(
  "imports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    source: leadSourceEnum("source").notNull(),
    filename: text("filename"),
    fileHash: text("file_hash").notNull(),
    rowCount: integer("row_count").notNull(),
    created: integer("created").notNull().default(0),
    merged: integer("merged").notNull().default(0),
    review: integer("review").notNull().default(0),
    suppressed: integer("suppressed").notNull().default(0),
    invalid: integer("invalid").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("imports_file_hash_idx").on(t.fileHash)],
);

export const importRows = pgTable(
  "import_rows",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    importId: uuid("import_id")
      .notNull()
      .references(() => imports.id, { onDelete: "cascade" }),
    rowNumber: integer("row_number").notNull(),
    /** The row as received. Null for suppressed rows (we keep no data on opted-out contacts). */
    raw: jsonb("raw").$type<Record<string, string>>(),
    outcome: importOutcomeEnum("outcome").notNull(),
    companyId: uuid("company_id").references(() => companies.id, { onDelete: "set null" }),
    messages: jsonb("messages").$type<string[]>().notNull().default([]),
  },
  (t) => [index("import_rows_import_idx").on(t.importId), index("import_rows_company_idx").on(t.companyId)],
);

/** A pending "is B a duplicate of A?" question. Merging deletes B, and the pair with it; the merge is logged in stage_events. */
export const dedupeCandidates = pgTable(
  "dedupe_candidates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The existing company. */
    companyA: uuid("company_a")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    /** The newly created company that may duplicate it. */
    companyB: uuid("company_b")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    rule: dedupeRuleEnum("rule").notNull(),
    similarity: real("similarity"),
    status: dedupeStatusEnum("status").notNull().default("pending"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("dedupe_candidates_pair_key").on(t.companyA, t.companyB),
    index("dedupe_candidates_status_idx").on(t.status),
    check("dedupe_candidates_distinct", sql`${t.companyA} <> ${t.companyB}`),
  ],
);

export const suppressions = pgTable("suppressions", {
  id: uuid("id").primaryKey().defaultRandom(),
  kind: suppressionKindEnum("kind").notNull(),
  /** HMAC-SHA256 of "kind:normalized value"; the value itself is never stored. */
  valueHash: text("value_hash").notNull().unique(),
  reason: text("reason").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const stageEvents = pgTable(
  "stage_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    fromStage: stageEnum("from_stage"),
    toStage: stageEnum("to_stage").notNull(),
    actor: actorEnum("actor").notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("stage_events_company_idx").on(t.companyId, t.createdAt)],
);

/** A niche × city list. Discovery runs one Text Search query per city (up to N pages each). */
export const campaigns = pgTable(
  "campaigns",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    niche: text("niche").notNull(),
    /** "{niche} em {city}" by default. */
    queryTemplate: text("query_template").notNull(),
    cities: jsonb("cities").$type<string[]>().notNull(),
    status: campaignStatusEnum("status").notNull().default("draft"),
    /** Budget cap: Places requests (Text Search pages + Place Details) this campaign may make. */
    placesRequestCap: integer("places_request_cap").notNull(),
    placesRequestsUsed: integer("places_requests_used").notNull().default(0),
    /** Estimated list-price spend in USD (free monthly usage not subtracted). */
    estCostUsd: real("est_cost_usd").notNull().default(0),
    /** Claude budget of this campaign's leads. Checked before each call. */
    llmBudgetUsd: doublePrecision("llm_budget_usd").notNull().default(5),
    llmCostUsd: doublePrecision("llm_cost_usd").notNull().default(0),
    ...timestamps,
  },
  (t) => [
    check("campaigns_cap_positive", sql`${t.placesRequestCap} > 0`),
    check("campaigns_used_within_cap", sql`${t.placesRequestsUsed} <= ${t.placesRequestCap}`),
  ],
);

/** One Text Search page for one city of a campaign. Unique, so re-running a campaign never double-bills a page. */
export const discoveryQueries = pgTable(
  "discovery_queries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    campaignId: uuid("campaign_id")
      .notNull()
      .references(() => campaigns.id, { onDelete: "cascade" }),
    city: text("city").notNull(),
    query: text("query").notNull(),
    page: integer("page").notNull(),
    /** Token from the previous page's response; null for page 1. */
    pageToken: text("page_token"),
    status: text("status", { enum: ["pending", "done", "skipped_budget", "failed"] })
      .notNull()
      .default("pending"),
    resultCount: integer("result_count"),
    created: integer("created").notNull().default(0),
    merged: integer("merged").notNull().default(0),
    importId: uuid("import_id").references(() => imports.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [uniqueIndex("discovery_queries_page_key").on(t.campaignId, t.city, t.page)],
);

export const campaignCompanies = pgTable(
  "campaign_companies",
  {
    campaignId: uuid("campaign_id")
      .notNull()
      .references(() => campaigns.id, { onDelete: "cascade" }),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("campaign_companies_key").on(t.campaignId, t.companyId),
    index("campaign_companies_company_idx").on(t.companyId),
  ],
);

/**
 * Background work. The table is the source of truth (status, attempts,
 * errors, retries); the queue only carries job ids. `idempotency_key` makes
 * enqueueing the same work twice a no-op.
 */
export const jobs = pgTable(
  "jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: jobKindEnum("kind").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    status: jobStatusEnum("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull(),
    runAfter: timestamp("run_after", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    /** Error class and message only; never request or response bodies. */
    lastError: text("last_error"),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("jobs_idempotency_key").on(t.idempotencyKey),
    index("jobs_status_run_after_idx").on(t.status, t.runAfter),
    index("jobs_created_idx").on(t.createdAt, t.id),
  ],
);

/** Cached external API responses, to save quota. Pruned when expired. */
export const apiCache = pgTable(
  "api_cache",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    provider: text("provider", { enum: ["places_text_search", "places_details", "pagespeed"] }).notNull(),
    keyHash: text("key_hash").notNull(),
    response: jsonb("response").notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex("api_cache_key").on(t.provider, t.keyHash), index("api_cache_expires_idx").on(t.expiresAt)],
);

/** One website audit run. Raw parts (`raw`) are deleted after config.audit.rawRetentionDays. */
export const audits = pgTable(
  "audits",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    status: auditStatusEnum("status").notNull(),
    url: text("url"),
    finalUrl: text("final_url"),
    error: text("error"),
    platform: platformEnum("platform"),
    httpStatus: integer("http_status"),
    pagespeed: jsonb("pagespeed").$type<Record<string, unknown>>(),
    htmlChecks: jsonb("html_checks").$type<Record<string, unknown>>(),
    brokenLinks: jsonb("broken_links").$type<{ checked: number; broken: string[] }>(),
    /** Pain-phrase counts from Google reviews (no review text, no names). */
    reviewSignals: jsonb("review_signals").$type<Record<string, unknown>>(),
    raw: jsonb("raw").$type<Record<string, unknown>>(),
    rawPrunedAt: timestamp("raw_pruned_at", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("audits_company_idx").on(t.companyId, t.finishedAt)],
);

export const findings = pgTable(
  "findings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    auditId: uuid("audit_id")
      .notNull()
      .references(() => audits.id, { onDelete: "cascade" }),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    code: text("code").notNull(),
    severity: text("severity", { enum: ["high", "medium", "low"] }).notNull(),
    offer: text("offer", { enum: ["website", "ecommerce", "automation"] }).notNull(),
    /** Portuguese, human-readable, with the number it is based on. */
    text: text("text").notNull(),
    evidence: jsonb("evidence").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("findings_audit_idx").on(t.auditId), index("findings_company_idx").on(t.companyId)],
);

/** One scoring run. The latest one is cached on `companies` (tier, priority, scored_at). */
export const scores = pgTable(
  "scores",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    auditId: uuid("audit_id").references(() => audits.id, { onDelete: "set null" }),
    fitRules: integer("fit_rules").notNull(),
    payRules: integer("pay_rules").notNull(),
    breakdown: jsonb("breakdown").$type<ScorePoint[]>().notNull(),
    fitAdjust: integer("fit_adjust").notNull().default(0),
    payAdjust: integer("pay_adjust").notNull().default(0),
    fit: integer("fit").notNull(),
    pay: integer("pay").notNull(),
    priority: integer("priority").notNull(),
    tier: tierEnum("tier").notNull(),
    bestOffer: text("best_offer", { enum: ["website", "ecommerce", "automation"] }).notNull(),
    /** Did the LLM adjust it, and if not, why. */
    llmStatus: text("llm_status", { enum: ["ok", "off", "budget", "failed"] }).notNull(),
    llmTier: tierEnum("llm_tier"),
    reason: text("reason"),
    model: text("model"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("scores_company_idx").on(t.companyId, t.createdAt)],
);

/** The company's public Instagram profile, as Meta's Business Discovery gave it. Deleted when not read again in time. */
export const instagramProfiles = pgTable(
  "instagram_profiles",
  {
    companyId: uuid("company_id")
      .primaryKey()
      .references(() => companies.id, { onDelete: "cascade" }),
    handle: text("handle").notNull(),
    status: text("status", { enum: INSTAGRAM_STATUSES }).notNull(),
    bio: text("bio"),
    website: text("website"),
    followers: integer("followers"),
    mediaCount: integer("media_count"),
    lastPostAt: timestamp("last_post_at", { withTimezone: true }),
    /** Posts in the 30 days before `fetchedAt`, counted from the latest 25. */
    posts30d: integer("posts_30d").notNull().default(0),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("instagram_profiles_fetched_idx").on(t.fetchedAt)],
);

/**
 * A selection of the Receita Federal data: activities × cities. Created in
 * the dashboard, carried out by `pnpm cnpj:import` next to the downloaded files.
 */
export const cnpjRuns = pgTable("cnpj_runs", {
  id: uuid("id").primaryKey().defaultRandom(),
  niche: text("niche").notNull(),
  cnaes: jsonb("cnaes").$type<string[]>().notNull(),
  cities: jsonb("cities").$type<{ name: string; state: string }[]>().notNull(),
  /** Only head offices, and only companies with an email or a phone. */
  headOfficeOnly: boolean("head_office_only").notNull().default(true),
  withContactOnly: boolean("with_contact_only").notNull().default(true),
  /** Companies open for less than this many years are left out. */
  minYears: integer("min_years").notNull().default(0),
  maxLeads: integer("max_leads").notNull().default(500),
  status: text("status", { enum: CNPJ_RUN_STATUSES }).notNull().default("pending"),
  /** Month of the files, e.g. "2026-12". */
  dataset: text("dataset"),
  matched: integer("matched").notNull().default(0),
  /** Matched but left out: sole traders, no contact, over the limit. */
  skipped: integer("skipped").notNull().default(0),
  created: integer("created").notNull().default(0),
  merged: integer("merged").notNull().default(0),
  review: integer("review").notNull().default(0),
  suppressed: integer("suppressed").notNull().default(0),
  error: text("error"),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  ...timestamps,
});

/** Google Places spend per campaign and São Paulo day, so a period's cost can be told. */
export const placesSpend = pgTable(
  "places_spend",
  {
    campaignId: uuid("campaign_id")
      .notNull()
      .references(() => campaigns.id, { onDelete: "cascade" }),
    day: date("day").notNull(),
    requests: integer("requests").notNull(),
    costUsd: doublePrecision("cost_usd").notNull(),
  },
  (t) => [primaryKey({ columns: [t.campaignId, t.day] }), index("places_spend_day_idx").on(t.day)],
);

/** Small pieces of state the app keeps for itself, such as how far the mailbox was read. Never contact data. */
export const appState = pgTable("app_state", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<Record<string, unknown>>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

/** A message the model wrote and the operator decides on. Nothing leaves without an approved draft. */
export const drafts = pgTable(
  "drafts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    /** Versions A and B written together. */
    generationId: uuid("generation_id").notNull(),
    channel: channelEnum("channel").notNull(),
    variant: text("variant", { enum: ["A", "B"] }).notNull(),
    /** 0 = first contact. Follow-ups are 1 and 2. */
    step: integer("step").notNull().default(0),
    status: draftStatusEnum("status").notNull().default("pending"),
    subject: text("subject"),
    body: text("body").notNull(),
    /** What the model wrote, kept when the operator edits it. */
    originalSubject: text("original_subject"),
    originalBody: text("original_body"),
    angle: text("angle"),
    rationale: text("rationale"),
    /** Copied, so the evidence survives a new audit. */
    findingsUsed: jsonb("findings_used").$type<{ code: string; text: string }[]>().notNull().default([]),
    issues: jsonb("issues").$type<DraftIssue[]>().notNull().default([]),
    /** Tracking code inside the wa.me link; the WhatsApp agent (M4) finds the lead by it. */
    refCode: text("ref_code").notNull(),
    model: text("model"),
    operatorNote: text("operator_note"),
    rejectReason: text("reject_reason"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("drafts_ref_code_key").on(t.refCode),
    uniqueIndex("drafts_generation_variant_key").on(t.generationId, t.variant),
    index("drafts_status_idx").on(t.status, t.channel),
    index("drafts_company_idx").on(t.companyId, t.createdAt),
  ],
);

/** Outbox: an approved draft on its way out. One per draft, so a draft can never go out twice. */
export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    draftId: uuid("draft_id")
      .notNull()
      .references(() => drafts.id, { onDelete: "cascade" }),
    channel: channelEnum("channel").notNull(),
    status: messageStatusEnum("status").notNull().default("queued"),
    /** Email address, Instagram handle or LinkedIn URL. */
    recipient: text("recipient").notNull(),
    subject: text("subject"),
    body: text("body").notNull(),
    /** Why it is waiting, blocked or failed. */
    statusReason: text("status_reason"),
    providerId: text("provider_id"),
    /** Set right before the SMTP call. Counts against the daily cap. */
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("messages_draft_key").on(t.draftId),
    index("messages_status_idx").on(t.status, t.channel),
    index("messages_company_idx").on(t.companyId),
    index("messages_claimed_idx").on(t.claimedAt),
    index("messages_created_idx").on(t.createdAt, t.id),
  ],
);

/** A lead the CRM knows, or is about to. One row per CRM reference. */
export const crmLinks = pgTable(
  "crm_links",
  {
    /** The id the CRM has for the lead: its own, or that of a duplicate merged into it. */
    externalRef: uuid("external_ref").primaryKey(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["pending", "synced", "conflict", "rejected"] })
      .notNull()
      .default("pending"),
    /** Version of the lead (time of its last change) already queued for the CRM. */
    queuedVersion: timestamp("queued_version", { withTimezone: true }),
    pushedAt: timestamp("pushed_at", { withTimezone: true }),
    /** Error class, status or field names; never response bodies. */
    lastError: text("last_error"),
    /** CRM clients that may be the same business (409), for the operator to sort out there. */
    conflictClientIds: jsonb("conflict_client_ids").$type<number[]>().notNull().default([]),
    clientId: integer("client_id"),
    dealId: integer("deal_id"),
    url: text("url"),
    /** The deal as the CRM last reported it. */
    crmStage: text("crm_stage"),
    crmStageChangedAt: timestamp("crm_stage_changed_at", { withTimezone: true }),
    valueCents: bigint("value_cents", { mode: "number" }),
    currency: text("currency"),
    optOutQueuedAt: timestamp("opt_out_queued_at", { withTimezone: true }),
    /** When both sides knew about the opt-out. */
    optedOutAt: timestamp("opted_out_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [index("crm_links_company_idx").on(t.companyId), index("crm_links_status_idx").on(t.status)],
);

/** How far this app has read the CRM's opt-outs and deals. A single row. */
export const crmSync = pgTable("crm_sync", {
  id: text("id").primaryKey(),
  suppressionsSince: timestamp("suppressions_since", { withTimezone: true }),
  dealsSince: timestamp("deals_since", { withTimezone: true }),
  startedAt: timestamp("started_at", { withTimezone: true }),
  succeededAt: timestamp("succeeded_at", { withTimezone: true }),
  lastError: text("last_error"),
});

/**
 * One WhatsApp thread, always started by the other side. A person is known by
 * phone, by Meta's business-scoped user id, or both.
 */
export const conversations = pgTable(
  "conversations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    /** Digits as Meta sends them. Replies go to exactly this. */
    waId: text("wa_id"),
    waUserId: text("wa_user_id"),
    phoneE164: text("phone_e164"),
    profileName: text("profile_name"),
    /** `human`: the bot is paused and the operator answers. */
    mode: text("mode", { enum: ["bot", "human"] })
      .notNull()
      .default("bot"),
    handoffReason: text("handoff_reason"),
    handoffAt: timestamp("handoff_at", { withTimezone: true }),
    /** The 24h window counts from here. */
    lastInboundAt: timestamp("last_inbound_at", { withTimezone: true }),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }).notNull().defaultNow(),
    /** When the operator last opened it; older inbound messages count as seen. */
    seenAt: timestamp("seen_at", { withTimezone: true }),
    /** One worker at a time writes the reply, and one sends. */
    agentLease: timestamp("agent_lease", { withTimezone: true }),
    sendLease: timestamp("send_lease", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("conversations_wa_id_key").on(t.waId),
    uniqueIndex("conversations_wa_user_key").on(t.waUserId),
    index("conversations_company_idx").on(t.companyId),
    index("conversations_last_idx").on(t.lastMessageAt, t.id),
    check("conversations_identity", sql`${t.waId} is not null or ${t.waUserId} is not null`),
  ],
);

export const waMessages = pgTable(
  "wa_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Order inside the thread, including messages written in the same instant. */
    seq: bigserial("seq", { mode: "number" }).notNull(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    author: text("author", { enum: WA_AUTHORS }).notNull(),
    status: text("status", { enum: WA_STATUSES }).notNull(),
    text: text("text").notNull(),
    /** Outgoing: what is sent. Null for inbound messages. */
    content: jsonb("content").$type<WaContent>(),
    /** Inbound: false for audio and other media the bot can't read. */
    readable: boolean("readable").notNull().default(true),
    /** Inbound: value behind the tapped button. */
    tapped: text("tapped"),
    /** Meta's id. Makes a repeated webhook a no-op. */
    waMessageId: text("wa_message_id"),
    /** The inbound message a bot reply answers. A retried job finds its reply here instead of writing another. */
    replyTo: uuid("reply_to").references((): AnyPgColumn => waMessages.id, { onDelete: "cascade" }),
    /** May still go after an opt-out: the single goodbye. */
    farewell: boolean("farewell").notNull().default(false),
    error: text("error"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("wa_messages_wa_id_key").on(t.waMessageId),
    index("wa_messages_conversation_idx").on(t.conversationId, t.seq),
    index("wa_messages_reply_idx").on(t.replyTo),
    index("wa_messages_sent_idx").on(t.sentAt),
  ],
);

/** What the bot learned. One per lead, overwritten as the lead says more. */
export const qualifications = pgTable("qualifications", {
  companyId: uuid("company_id")
    .primaryKey()
    .references(() => companies.id, { onDelete: "cascade" }),
  mainPain: text("main_pain"),
  serviceInterest: text("service_interest", { enum: SERVICE_INTERESTS }),
  timeline: text("timeline", { enum: TIMELINES }),
  decisionMaker: boolean("decision_maker"),
  budgetRange: text("budget_range", { enum: BUDGET_RANGES }),
  ...timestamps,
});

/** A video call on the operator's calendar. The calendar is the source of truth for its time. */
export const calls = pgTable(
  "calls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id").references(() => conversations.id, { onDelete: "set null" }),
    provider: text("provider", { enum: BOOKING_PROVIDERS }).notNull(),
    /** The calendar's id for it. */
    externalId: text("external_id"),
    status: text("status", { enum: CALL_STATUSES }).notNull(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    meetingUrl: text("meeting_url"),
    /** Where the operator opens or moves it. */
    manageUrl: text("manage_url"),
    note: text("note"),
    syncedAt: timestamp("synced_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("calls_company_idx").on(t.companyId),
    index("calls_starts_idx").on(t.startsAt),
    // Two leads can't get the same time, even if both ask in the same second.
    uniqueIndex("calls_slot_key").on(t.startsAt).where(sql`${t.status} in ('pending', 'booked')`),
  ],
);

/** Every Claude call: tokens and cost. No prompt or answer text. */
export const llmCalls = pgTable(
  "llm_calls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    purpose: text("purpose", { enum: ["score", "draft", "review_summary", "assistant", "whatsapp"] }).notNull(),
    model: text("model").notNull(),
    companyId: uuid("company_id").references(() => companies.id, { onDelete: "set null" }),
    campaignId: uuid("campaign_id").references(() => campaigns.id, { onDelete: "set null" }),
    inputTokens: integer("input_tokens").notNull(),
    outputTokens: integer("output_tokens").notNull(),
    cacheWriteTokens: integer("cache_write_tokens").notNull(),
    cacheReadTokens: integer("cache_read_tokens").notNull(),
    costUsd: doublePrecision("cost_usd").notNull(),
    ok: boolean("ok").notNull(),
    /** stop_reason or the validation problem. Never model text. */
    note: text("note"),
    durationMs: integer("duration_ms").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("llm_calls_created_idx").on(t.createdAt), index("llm_calls_campaign_idx").on(t.campaignId)],
);

/** Append-only: who did what. `details` holds ids, counts and reasons, never contact data or message text. */
export const auditLog = pgTable(
  "audit_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    actor: actorEnum("actor").notNull(),
    action: text("action").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: uuid("entity_id"),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("audit_log_created_idx").on(t.createdAt), index("audit_log_entity_idx").on(t.entityId)],
);

export const assistantChats = pgTable(
  "assistant_chats",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    title: text("title").notNull(),
    ...timestamps,
  },
  (t) => [index("assistant_chats_updated_idx").on(t.updatedAt)],
);

export const assistantMessages = pgTable(
  "assistant_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    chatId: uuid("chat_id")
      .notNull()
      .references(() => assistantChats.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["user", "assistant"] }).notNull(),
    text: text("text").notNull(),
    /** Leads whose data this answer used; deleting one of them deletes the chat (LGPD). */
    leadIds: jsonb("lead_ids").$type<string[]>().notNull().default([]),
    tools: jsonb("tools").$type<string[]>().notNull().default([]),
    /** Changes the assistant suggested. Nothing happens until the operator confirms one. */
    proposals: jsonb("proposals").$type<AssistantProposal[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("assistant_messages_chat_idx").on(t.chatId, t.createdAt)],
);
