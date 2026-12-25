import { z } from "zod";
import type { Severity } from "./findings.ts";
import { normalizeDomain } from "./normalize.ts";
import type { Qualification } from "./qualification.ts";
import type { LeadSource, Platform, Stage, SuppressionKind, Tier } from "./stages.ts";
import { crmSuppressionHash, type SuppressionKey } from "./suppression.ts";

/**
 * The Prospector's side of the wbzcrm API v1 contract (docs/api.md and
 * docs/openapi.yaml in the wbzcrm repository). Pure: shapes, mapping and the
 * webhook signature. The calls are in apps/server/src/services/crm.ts.
 */

// ---- Answers ---------------------------------------------------------------

/** Stages the CRM can put a lead in. `novo` has no equivalent here and arrives as null. */
export const CRM_OWNED_STAGES = ["qualified", "proposal_sent", "won", "lost"] as const satisfies readonly Stage[];
export type CrmOwnedStage = (typeof CRM_OWNED_STAGES)[number];

const isoDate = z.iso.datetime({ offset: true }).transform((v) => new Date(v));
const prospectorStage = z.enum(CRM_OWNED_STAGES).nullable();
const dealStage = z.string().min(1).max(40);

export const crmLeadSchema = z.object({
  client_id: z.number().int().nullable(),
  deal_id: z.number().int().nullable(),
  stage: dealStage.nullable(),
  prospector_stage: prospectorStage,
  value_cents: z.number().int().nullable(),
  currency: z.string().max(3).nullable(),
  opted_out: z.boolean(),
  url: z.string().max(500).nullable(),
  linked_existing: z.boolean().default(false),
  ignored: z.boolean().default(false),
});
export type CrmLead = z.infer<typeof crmLeadSchema>;

export const crmConflictSchema = z.object({
  candidates: z.array(z.object({ client_id: z.number().int() })).default([]),
});

/** 422: only the field names are kept, because the messages can quote the value. */
export const crmInvalidSchema = z.object({ errors: z.record(z.string(), z.unknown()).default({}) });

const page = <T extends z.ZodType>(item: T) =>
  z.object({ data: z.array(item), next_cursor: z.string().max(500).nullable() });

export const crmDealsPageSchema = page(
  z.object({
    deal_id: z.number().int(),
    external_ref: z.uuid().nullable(),
    stage: dealStage,
    prospector_stage: prospectorStage,
    value_cents: z.number().int(),
    currency: z.string().max(3),
    stage_changed_at: isoDate,
    updated_at: isoDate,
  }),
);

export const crmSuppressionsPageSchema = page(
  z.object({
    type: z.string(),
    hash: z.string().regex(/^[0-9a-f]{64}$/),
    created_at: isoDate,
  }),
);
export type CrmSuppression = z.infer<typeof crmSuppressionsPageSchema>["data"][number];

export const crmAnonymizationsPageSchema = page(z.object({ external_ref: z.uuid(), anonymized_at: isoDate }));

export interface CrmIdentifier {
  type: "email" | "phone" | "domain" | "tax_id";
  /** Lowercase hex SHA-256 of the value: the CRM refuses plain ones. */
  hash: string;
}

/** What `POST /suppressions` takes, without repeats. */
export async function crmIdentifiers(keys: SuppressionKey[]): Promise<CrmIdentifier[]> {
  const found = new Map<string, CrmIdentifier>();
  for (const { kind, value } of keys) {
    // Meta's user id means nothing to the CRM.
    if (kind === "whatsapp") continue;
    const item: CrmIdentifier = { type: kind === "cnpj" ? "tax_id" : kind, hash: await crmSuppressionHash(value) };
    found.set(`${item.type}:${item.hash}`, item);
  }
  return [...found.values()];
}

/** The CRM's identifier types, in this app's words. Types it may add later are skipped. */
export const CRM_SUPPRESSION_KIND: Partial<Record<string, SuppressionKind>> = {
  email: "email",
  phone: "phone",
  domain: "domain",
  tax_id: "cnpj",
};

export const CRM_ABILITIES = ["leads:read", "leads:write", "deals:read"] as const;
export const crmTokenSchema = z.object({
  abilities: z.array(z.string()),
  expires_at: z.string().nullable(),
  company: z.object({ name: z.string() }),
});

// ---- Webhooks --------------------------------------------------------------

export const crmEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("deal.stage_changed"),
    data: z.object({
      external_ref: z.uuid(),
      deal_id: z.number().int(),
      stage_to: dealStage,
      prospector_stage: prospectorStage,
      value_cents: z.number().int(),
      currency: z.string().max(3),
      changed_at: isoDate,
    }),
  }),
  z.object({ type: z.literal("client.opted_out"), data: z.object({ external_ref: z.uuid() }) }),
  z.object({ type: z.literal("client.anonymized"), data: z.object({ external_ref: z.uuid() }) }),
]);
export type CrmEvent = z.infer<typeof crmEventSchema>;
export const CRM_EVENT_TYPES: readonly string[] = crmEventSchema.options.map((o) => o.shape.type.value);

const SIGNATURE = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/;

/**
 * `X-Wbz-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`. The
 * timestamp is signed too, so an old request can't be replayed later. Web
 * Crypto's `verify` compares in constant time.
 */
export async function verifyCrmSignature(
  header: string | null | undefined,
  rawBody: string,
  secret: string,
  now: Date,
  toleranceSeconds = 300,
): Promise<boolean> {
  const m = SIGNATURE.exec(header ?? "");
  if (!m) return false;
  const [, t, hex] = m as unknown as [string, string, string];
  if (Math.abs(now.getTime() / 1000 - Number(t)) > toleranceSeconds) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "verify",
  ]);
  const signature = Uint8Array.from(hex.match(/../g) ?? [], (h) => Number.parseInt(h, 16));
  return crypto.subtle.verify("HMAC", key, signature, enc.encode(`${t}.${rawBody}`));
}

// ---- Stages ----------------------------------------------------------------

/**
 * Where a CRM move takes the lead, or null when it already is there. The CRM
 * has one stage for `qualified` and `call_booked`, so a booked call is not
 * undone by the deal being "qualificado".
 */
export function stageFromCrm(current: Stage, target: CrmOwnedStage | null): CrmOwnedStage | null {
  if (!target || current === "opted_out") return null;
  const same = current === target || (current === "call_booked" && target === "qualified");
  return same ? null : target;
}

// ---- PUT /leads/{external_ref} ---------------------------------------------

export interface CrmPushInput {
  company: {
    name: string;
    city: string | null;
    state: string | null;
    cnpj: string | null;
    email: string | null;
    phoneE164: string | null;
    websiteUrl: string | null;
    instagramHandle: string | null;
    niche: string | null;
    platform: Platform | null;
    stage: Stage;
  };
  contacts: { name: string; role: string | null; email: string | null; phoneE164: string | null }[];
  score: { fit: number; pay: number; priority: number; tier: Tier } | null;
  findings: { code: string; severity: Severity; text: string }[];
  qualification?: Qualification | null;
  /** Company rows of field_sources, newest first. */
  sources: { field: string; value: string; source: LeadSource; collectedAt: Date }[];
  prospectorUrl: string | null;
  /** When this version of the lead was produced; the CRM drops an older one that arrives late. */
  occurredAt: Date;
}

const PHONE = /^\+[1-9]\d{9,14}$/;
const EMAIL = z.email().max(160);

const SENT_FIELDS: Record<string, string> = {
  name: "name",
  city: "city",
  state: "state",
  cnpj: "cnpj",
  websiteUrl: "website_url",
  phoneE164: "phone_e164",
  email: "email",
  instagramHandle: "instagram_handle",
  niche: "niche",
};

/** Drops null and empty values: the CRM fills only empty fields, so "unknown" is best left out. */
function compact<T extends Record<string, unknown>>(o: T) {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v != null && v !== "")) as {
    [K in keyof T]?: NonNullable<T[K]>;
  };
}

/**
 * The lead as the CRM accepts it. Google's terms let us keep a phone or a
 * website that only Google told us for 30 days (ADR-0004), and the CRM keeps
 * what it gets, so those two go only when another source backs them. Values
 * over the CRM's limits are cut (text) or left out (identifiers), so one odd
 * field never blocks the lead.
 */
export function buildCrmPush(input: CrmPushInput) {
  const c = input.company;
  const q = input.qualification;
  const own = input.sources.filter((s) => s.source !== "google_places");
  const backed = (field: string, current: string | null) => {
    const values = own.filter((s) => s.field === field).map((s) => s.value);
    return current != null && values.includes(current) ? current : (values[0] ?? null);
  };
  const phone = (v: string | null) => (v && PHONE.test(v) ? v : null);
  const email = (v: string | null) => (v && EMAIL.safeParse(v).success ? v : null);

  const site = backed("websiteUrl", c.websiteUrl);
  const websiteUrl = site && site.length <= 255 && /^https?:\/\//.test(site) ? site : null;
  const siteDomain = normalizeDomain(site);
  const domain = siteDomain && siteDomain.length <= 190 ? siteDomain : null;
  const phoneE164 = phone(backed("phoneE164", c.phoneE164));

  const company = {
    name: c.name.slice(0, 160),
    ...compact({
      cnpj: c.cnpj,
      domain,
      website_url: websiteUrl,
      phone_e164: phoneE164,
      email: email(c.email),
      city: c.city?.slice(0, 120),
      state: c.state,
      niche: c.niche?.slice(0, 80),
      instagram_handle: c.instagramHandle,
      platform: c.platform,
    }),
  };

  const fieldSources = Object.entries(SENT_FIELDS).flatMap(([field, name]) => {
    if (!(name in company)) return [];
    const from = own.find((s) => s.field === field) ?? input.sources.find((s) => s.field === field);
    return from ? [{ field: name, source: from.source, collected_at: from.collectedAt.toISOString() }] : [];
  });

  return {
    source: "prospector" as const,
    ...compact({ prospector_url: input.prospectorUrl?.startsWith("https://") ? input.prospectorUrl : null }),
    company,
    contacts: input.contacts.slice(0, 10).map((p) => ({
      name: p.name.slice(0, 120),
      ...compact({ role: p.role?.slice(0, 80), email: email(p.email), phone_e164: phone(p.phoneE164) }),
    })),
    dedupe: compact({ domain, phone_e164: phoneE164, cnpj: c.cnpj }),
    ...compact({
      scores: input.score && {
        fit: input.score.fit,
        ability_to_pay: input.score.pay,
        priority: input.score.priority,
        tier: input.score.tier,
      },
    }),
    findings: input.findings.slice(0, 50).map((f) => ({
      code: f.code,
      severity: f.severity,
      // This finding's own text quotes the Google rating, which is Places content.
      text: f.code === "no_website" ? "Não tem site próprio." : f.text.slice(0, 500),
    })),
    ...compact({
      qualification:
        q &&
        compact({
          service_interest: q.serviceInterest,
          budget_range: q.budgetRange,
          timeline: q.timeline,
          decision_maker: q.decisionMaker,
          main_pain: q.mainPain?.slice(0, 500),
        }),
    }),
    stage: c.stage,
    field_sources: fieldSources,
    occurred_at: input.occurredAt.toISOString(),
  };
}
export type CrmPush = ReturnType<typeof buildCrmPush>;
