import { type AppConfig, loadAppConfig } from "@wbz/core";
import { z } from "zod";

const TOGETHER = [
  ["WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_ACCESS_TOKEN", "WHATSAPP_APP_SECRET", "WHATSAPP_VERIFY_TOKEN"],
  ["GOOGLE_CALENDAR_CLIENT_ID", "GOOGLE_CALENDAR_CLIENT_SECRET", "GOOGLE_CALENDAR_REFRESH_TOKEN"],
  ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"],
  ["INSTAGRAM_ACCESS_TOKEN", "INSTAGRAM_USER_ID"],
] as const;

const NOT_IN_DEMO = [
  "GOOGLE_API_KEY",
  "ANTHROPIC_API_KEY",
  "OUTBOUND_ENABLED",
  "SMTP_URL",
  "IMAP_URL",
  "CRM_API_TOKEN",
  "CRM_WEBHOOK_SECRET",
  "WHATSAPP_ACCESS_TOKEN",
  "GOOGLE_CALENDAR_REFRESH_TOKEN",
  "CAL_API_KEY",
  "TELEGRAM_BOT_TOKEN",
  "INSTAGRAM_ACCESS_TOKEN",
] as const;

const envSchema = z
  .object({
    DATABASE_URL: z.string().min(1),
    /** Keys the suppression hashes. Rotating it orphans existing opt-outs, so treat it as permanent. */
    SUPPRESSION_SECRET: z.string().min(32, "SUPPRESSION_SECRET must be at least 32 characters"),
    /** `demo`: public, read-only, fake data only, in a database of its own (ADR-0003). */
    ENVIRONMENT: z.enum(["development", "test", "production", "demo"]).default("production"),
    AUTH_MODE: z.enum(["access", "basic", "none"]).default("access"),
    BASIC_AUTH_USER: z.string().optional(),
    BASIC_AUTH_PASSWORD: z.string().min(12, "BASIC_AUTH_PASSWORD must be at least 12 characters").optional(),
    /** e.g. "webcraftz.cloudflareaccess.com" */
    CF_ACCESS_TEAM_DOMAIN: z.string().optional(),
    CF_ACCESS_AUD: z.string().optional(),
    APP_CONFIG: z.string().optional(),
    /** One key restricted to Places API (New) + PageSpeed Insights. Without it, discovery and PageSpeed are off. */
    GOOGLE_API_KEY: z.string().min(20, "GOOGLE_API_KEY looks too short").optional(),
    /** Without it, scores use rules only and drafting and the assistant are off. */
    ANTHROPIC_API_KEY: z.string().min(20, "ANTHROPIC_API_KEY looks too short").optional(),
    /** Kill switch: no email leaves unless this is exactly "true". Checked right before every send. */
    OUTBOUND_ENABLED: z
      .enum(["true", "false"])
      .default("false")
      .transform((v) => v === "true"),
    /** smtps://user:password@host:465, or smtp://host:587 (STARTTLS required except on localhost). */
    SMTP_URL: z
      .string()
      .refine((v) => /^smtps?:\/\/[^\s]+$/.test(v) && URL.canParse(v), "must be an smtp:// or smtps:// URL")
      .optional(),
    /** Reads replies and bounces from the sending mailbox: imaps://user:password@host:993. */
    IMAP_URL: z
      .string()
      .refine((v) => /^imaps:\/\/[^\s]+$/.test(v) && URL.canParse(v), "must be an imaps:// URL")
      .optional(),
    /** Public https origin of this app, for the opt-out link in emails. */
    PUBLIC_BASE_URL: z
      .url({ protocol: /^https?$/ })
      .transform((v) => new URL(v).origin)
      .optional(),
    /** Origin of the CRM (wbzcrm), e.g. https://crm.example.com. With CRM_API_TOKEN, turns the connection on. */
    CRM_BASE_URL: z
      .url({ protocol: /^https?$/ })
      .transform((v) => new URL(v).origin)
      .optional(),
    CRM_API_TOKEN: z.string().min(20, "CRM_API_TOKEN looks too short").optional(),
    /** Signing secret of the CRM's webhook (whsec_...). Without it /webhooks/crm answers 404. */
    CRM_WEBHOOK_SECRET: z.string().min(32, "CRM_WEBHOOK_SECRET must be at least 32 characters").optional(),
    /** WhatsApp Cloud API. All four together turn the WhatsApp side on. */
    WHATSAPP_PHONE_NUMBER_ID: z
      .string()
      .regex(/^\d{5,30}$/, "must be the numeric phone number id")
      .optional(),
    WHATSAPP_ACCESS_TOKEN: z.string().min(20, "WHATSAPP_ACCESS_TOKEN looks too short").optional(),
    /** The Meta app's secret: checks that a webhook really comes from Meta. */
    WHATSAPP_APP_SECRET: z.string().min(16, "WHATSAPP_APP_SECRET looks too short").optional(),
    /** Any random text; the same one is typed in Meta's webhook form. */
    WHATSAPP_VERIFY_TOKEN: z.string().min(16, "WHATSAPP_VERIFY_TOKEN must be at least 16 characters").optional(),
    /** Booking with Google Calendar. `pnpm calendar:auth` prints the refresh token. */
    GOOGLE_CALENDAR_CLIENT_ID: z.string().min(10).optional(),
    GOOGLE_CALENDAR_CLIENT_SECRET: z.string().min(10).optional(),
    GOOGLE_CALENDAR_REFRESH_TOKEN: z.string().min(20).optional(),
    /** Booking with Cal.com. */
    CAL_API_KEY: z.string().min(10).optional(),
    TELEGRAM_BOT_TOKEN: z
      .string()
      .regex(/^\d+:[\w-]{20,}$/, "must look like 123456:ABC...")
      .optional(),
    TELEGRAM_CHAT_ID: z
      .string()
      .regex(/^-?\d+$/, "must be numeric")
      .optional(),
    /** Instagram Graph API (Business Discovery). The user id is that of our own professional account. */
    INSTAGRAM_ACCESS_TOKEN: z.string().min(20, "INSTAGRAM_ACCESS_TOKEN looks too short").optional(),
    INSTAGRAM_USER_ID: z
      .string()
      .regex(/^\d{5,30}$/, "must be the numeric Instagram account id")
      .optional(),
  })
  .superRefine((env, ctx) => {
    for (const group of TOGETHER) {
      const set = group.filter((k) => env[k]);
      if (set.length && set.length < group.length) {
        ctx.addIssue({ code: "custom", message: `${group.join(", ")} go together` });
      }
    }
    if (Boolean(env.CRM_BASE_URL) !== Boolean(env.CRM_API_TOKEN)) {
      ctx.addIssue({ code: "custom", message: "CRM_BASE_URL and CRM_API_TOKEN go together" });
    }
    if (env.ENVIRONMENT === "production" && env.CRM_BASE_URL?.startsWith("http://")) {
      ctx.addIssue({ code: "custom", message: "CRM_BASE_URL must be https in production" });
    }
    if (env.ENVIRONMENT === "demo") {
      // The demo is open to anyone, so it must have nothing to leak and nothing to spend.
      const set = NOT_IN_DEMO.filter((k) => env[k]);
      if (set.length) ctx.addIssue({ code: "custom", message: `The demo must run without ${set.join(", ")}` });
      if (env.AUTH_MODE !== "none") ctx.addIssue({ code: "custom", message: "The demo needs AUTH_MODE=none" });
    }
    if (env.AUTH_MODE === "none" && env.ENVIRONMENT === "production") {
      ctx.addIssue({ code: "custom", message: "AUTH_MODE=none is not allowed in production" });
    }
    if (env.ENVIRONMENT === "production" && env.PUBLIC_BASE_URL?.startsWith("http://")) {
      ctx.addIssue({ code: "custom", message: "PUBLIC_BASE_URL must be https in production" });
    }
    if (env.AUTH_MODE === "basic" && !(env.BASIC_AUTH_USER && env.BASIC_AUTH_PASSWORD)) {
      ctx.addIssue({ code: "custom", message: "AUTH_MODE=basic needs BASIC_AUTH_USER and BASIC_AUTH_PASSWORD" });
    }
    if (env.AUTH_MODE === "access" && !(env.CF_ACCESS_TEAM_DOMAIN && env.CF_ACCESS_AUD)) {
      ctx.addIssue({ code: "custom", message: "AUTH_MODE=access needs CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD" });
    }
  });

export type Env = z.infer<typeof envSchema>;

export interface Settings {
  env: Env;
  config: AppConfig;
}

/** Validate env once; a misconfigured deploy fails loudly instead of running half-secured. */
export function loadSettings(source: Record<string, unknown>): Settings {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "env"}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment: ${issues}`);
  }
  return { env: parsed.data, config: loadAppConfig(parsed.data.APP_CONFIG) };
}
