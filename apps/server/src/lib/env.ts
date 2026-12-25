import { type AppConfig, loadAppConfig } from "@wbz/core";
import { z } from "zod";

const envSchema = z
  .object({
    DATABASE_URL: z.string().min(1),
    /** Keys the suppression hashes. Rotating it orphans existing opt-outs, so treat it as permanent. */
    SUPPRESSION_SECRET: z.string().min(32, "SUPPRESSION_SECRET must be at least 32 characters"),
    ENVIRONMENT: z.enum(["development", "test", "production"]).default("production"),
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
  })
  .superRefine((env, ctx) => {
    if (Boolean(env.CRM_BASE_URL) !== Boolean(env.CRM_API_TOKEN)) {
      ctx.addIssue({ code: "custom", message: "CRM_BASE_URL and CRM_API_TOKEN go together" });
    }
    if (env.ENVIRONMENT === "production" && env.CRM_BASE_URL?.startsWith("http://")) {
      ctx.addIssue({ code: "custom", message: "CRM_BASE_URL must be https in production" });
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
