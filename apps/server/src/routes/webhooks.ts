import {
  CRM_EVENT_TYPES,
  crmEventSchema,
  parseWhatsAppWebhook,
  verifyCrmSignature,
  verifyMetaSignature,
} from "@wbz/core";
import { bodyLimit } from "hono/body-limit";
import type { Settings } from "../lib/env.ts";
import { windowLimiter } from "../lib/rate-limit.ts";
import { ingestWebhook } from "../services/conversations.ts";
import { applyCrmEvent } from "../services/crm.ts";
import type { App, ResolveDeps } from "./shared.ts";

/** Webhooks are public. Each one exists only when its secret is set, and checks the caller by itself. */
export function webhookRoutes(app: App, settings: Settings, resolve: ResolveDeps) {
  crmWebhook(app, settings, resolve);
  whatsappWebhook(app, settings, resolve);
}

/**
 * /webhooks/whatsapp. GET is Meta's one-time check of the address. POST must
 * carry the app secret's signature over the raw body. It stores the messages
 * and queues the replies; Claude is never called here, so the answer is fast.
 * A repeated or replayed delivery is a no-op, by message id.
 */
function whatsappWebhook(app: App, settings: Settings, resolve: ResolveDeps) {
  const { WHATSAPP_APP_SECRET: secret, WHATSAPP_VERIFY_TOKEN: token, WHATSAPP_PHONE_NUMBER_ID: number } = settings.env;
  if (!secret || !token || !number) return;
  const allow = windowLimiter(600, 60_000);

  app.get("/webhooks/whatsapp", async (c) => {
    if (!allow(c.req.header("CF-Connecting-IP") ?? "local")) return c.text("too many requests", 429);
    const challenge = c.req.query("hub.challenge") ?? "";
    const ok =
      c.req.query("hub.mode") === "subscribe" && (await sameText(c.req.query("hub.verify_token") ?? "", token));
    if (!ok || !/^[\w-]{1,200}$/.test(challenge)) return c.text("invalid verify token", 401);
    return c.text(challenge);
  });

  // Meta can put many messages in one delivery, up to 3 MB.
  app.post("/webhooks/whatsapp", bodyLimit({ maxSize: 3 * 1024 * 1024 }), async (c) => {
    if (!allow(c.req.header("CF-Connecting-IP") ?? "local")) return c.json({ error: "too many requests" }, 429);
    const raw = await c.req.text();
    if (!(await verifyMetaSignature(c.req.header("X-Hub-Signature-256"), raw, secret))) {
      return c.json({ error: "invalid signature" }, 401);
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return c.json({ error: "invalid JSON" }, 400);
    }
    const hook = parseWhatsAppWebhook(body, number);
    // Signed by Meta but not for us, or a new shape: accepted, so it is not sent again for days.
    if (hook?.skipped) console.warn(JSON.stringify({ msg: "whatsapp webhook items skipped", n: hook.skipped }));
    if (!hook || !(hook.events.length || hook.statuses.length)) return c.json({ ok: true });
    const deps = await resolve(c);
    try {
      const queue = deps.queue ?? { send: async () => {} };
      await ingestWebhook({ db: deps.db, settings, queue, now: () => new Date() }, hook);
    } finally {
      await deps.release?.();
    }
    return c.json({ ok: true });
  });
}

/** Compares digests, so the time taken says nothing about how much of the text is right. */
async function sameText(a: string, b: string): Promise<boolean> {
  const digest = async (v: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)));
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  return x.reduce((diff, byte, i) => diff | (byte ^ (y[i] as number)), 0) === 0;
}

/**
 * POST /webhooks/crm: public, so the signature over the raw body is the whole
 * authorisation. Nothing touches the database before it is checked. The work
 * is one short transaction, done before answering: if it fails, the CRM
 * retries the delivery.
 */
function crmWebhook(app: App, settings: Settings, resolve: ResolveDeps) {
  const secret = settings.env.CRM_WEBHOOK_SECRET;
  if (!secret) return;
  const allow = windowLimiter(120, 60_000);

  app.post("/webhooks/crm", bodyLimit({ maxSize: 16 * 1024 }), async (c) => {
    if (!allow(c.req.header("CF-Connecting-IP") ?? "local")) return c.json({ error: "too many requests" }, 429);
    const raw = await c.req.text();
    if (!(await verifyCrmSignature(c.req.header("X-Wbz-Signature"), raw, secret, new Date()))) {
      return c.json({ error: "invalid signature" }, 401);
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return c.json({ error: "invalid JSON" }, 400);
    }
    // Events added to the CRM later are accepted and skipped, so it does not keep retrying them.
    const type = (body as { type?: unknown } | null)?.type;
    if (typeof type === "string" && !CRM_EVENT_TYPES.includes(type)) return c.json({ applied: false });
    const event = crmEventSchema.safeParse(body);
    if (!event.success) return c.json({ error: "invalid payload" }, 422);

    const deps = await resolve(c);
    try {
      return c.json({ applied: await applyCrmEvent({ db: deps.db, settings, now: () => new Date() }, event.data) });
    } finally {
      await deps.release?.();
    }
  });
}
