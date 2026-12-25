export const STAGES = [
  "discovered",
  "audited",
  "scored",
  "draft_ready",
  "contacted",
  "replied",
  "qualified",
  "call_booked",
  "proposal_sent",
  "won",
  "lost",
  "opted_out",
] as const;

export type Stage = (typeof STAGES)[number];

export const LEAD_SOURCES = [
  "manual_csv",
  "manual_paste",
  "manual_form",
  "google_places",
  "cnpj",
  "instagram",
  "website_audit",
  "whatsapp",
] as const;

export type LeadSource = (typeof LEAD_SOURCES)[number];

export const SUPPRESSION_KINDS = ["email", "phone", "domain", "cnpj", "whatsapp"] as const;
export type SuppressionKind = (typeof SUPPRESSION_KINDS)[number];
/** Kinds a person can type in. `whatsapp` is Meta's user id, for people who hide their phone. */
export const MANUAL_SUPPRESSION_KINDS = [
  "email",
  "phone",
  "domain",
  "cnpj",
] as const satisfies readonly SuppressionKind[];

export const DEDUPE_RULES = ["domain_city_mismatch", "phone_name_mismatch", "fuzzy_name_city"] as const;
export type DedupeReviewRule = (typeof DEDUPE_RULES)[number];

/** Sources that can create a lead. `website_audit` only confirms fields of an existing one (field_sources). */
export const CREATING_SOURCES = LEAD_SOURCES.filter((s) => s !== "website_audit");

export const CAMPAIGN_STATUSES = ["draft", "running", "done", "stopped_budget"] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const JOB_KINDS = [
  "discover_query",
  "audit_lead",
  "prune_expired",
  "score_lead",
  "draft_outreach",
  "send_email",
  "crm_push",
  "crm_opt_out",
  "wa_reply",
  "wa_send",
  "wa_reminder",
  "calendar_remove",
  "notify",
  "instagram_lookup",
] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/** pending → running → succeeded | failed (will retry) → dead (gave up). */
export const JOB_STATUSES = ["pending", "running", "succeeded", "failed", "dead"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const AUDIT_STATUSES = ["ok", "no_website", "unreachable", "blocked"] as const;
export type AuditStatus = (typeof AUDIT_STATUSES)[number];

export const PLATFORMS = [
  "wordpress",
  "woocommerce",
  "wix",
  "shopify",
  "nuvemshop",
  "vtex",
  "linx",
  "tray",
  "loja_integrada",
  "squarespace",
  "custom",
] as const;
export type Platform = (typeof PLATFORMS)[number];

/** Platforms that mean "this business runs an online store". */
export const ECOMMERCE_PLATFORMS: readonly Platform[] = [
  "woocommerce",
  "shopify",
  "nuvemshop",
  "vtex",
  "linx",
  "tray",
  "loja_integrada",
];

/** A: contact this week. B: nurture. C: skip. */
export const TIERS = ["A", "B", "C"] as const;
export type Tier = (typeof TIERS)[number];

export const CHANNELS = ["email", "instagram_dm", "linkedin_note"] as const;
export type Channel = (typeof CHANNELS)[number];

/** `superseded`: its sibling variant was approved, or it was regenerated or cancelled by an opt-out. */
export const DRAFT_STATUSES = ["pending", "approved", "rejected", "superseded"] as const;
export type DraftStatus = (typeof DRAFT_STATUSES)[number];

/**
 * queued → sending → sent | bounced | failed. `blocked` = refused at send time
 * (opt-out, lead already replied). `cancelled` = the operator took it back.
 * `sending` is claimed before the SMTP call, so a crash never sends twice.
 */
export const MESSAGE_STATUSES = ["queued", "sending", "sent", "bounced", "failed", "blocked", "cancelled"] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

/** Stages where a first-contact message still makes sense. */
export const CONTACTABLE_STAGES: readonly Stage[] = ["discovered", "audited", "scored", "draft_ready", "contacted"];

/**
 * Stages where the bot may talk. After the proposal, or on a closed deal, a
 * message goes straight to the operator.
 */
export const BOT_STAGES: readonly Stage[] = [...CONTACTABLE_STAGES, "replied", "qualified", "call_booked"];

export const WA_AUTHORS = ["lead", "bot", "operator", "system"] as const;

/** received: inbound. queued → sending → sent → delivered → read | failed. `cancelled`: took over, opted out or too late. */
export const WA_STATUSES = [
  "received",
  "queued",
  "sending",
  "sent",
  "delivered",
  "read",
  "failed",
  "cancelled",
] as const;
export type WaMessageStatus = (typeof WA_STATUSES)[number];

/** `pending`: the time is held here while the calendar is asked. */
export const CALL_STATUSES = ["pending", "booked", "cancelled", "failed", "done", "no_show"] as const;
export type CallStatus = (typeof CALL_STATUSES)[number];

export const BOOKING_PROVIDERS = ["google", "cal"] as const;
export type BookingProvider = (typeof BOOKING_PROVIDERS)[number];

export const NOTIFY_EVENTS = [
  "new_reply",
  "qualified",
  "call_booked",
  "call_changed",
  "handoff",
  "waiting_message",
  "problem",
  "daily_digest",
] as const;
export type NotifyEvent = (typeof NOTIFY_EVENTS)[number];

/** `not_found` also covers personal and age-restricted accounts: Meta gives the same answer for all of them. */
export const INSTAGRAM_STATUSES = ["ok", "not_found"] as const;

export const CNPJ_RUN_STATUSES = ["pending", "running", "done", "failed"] as const;
export type CnpjRunStatus = (typeof CNPJ_RUN_STATUSES)[number];

/** Company size in the Receita Federal data ("porte"). */
export const COMPANY_SIZES = ["micro", "small", "other"] as const;
export type CompanySize = (typeof COMPANY_SIZES)[number];
