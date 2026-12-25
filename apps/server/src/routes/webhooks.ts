import { CRM_EVENT_TYPES, crmEventSchema, verifyCrmSignature } from "@wbz/core";
import { bodyLimit } from "hono/body-limit";
import type { Settings } from "../lib/env.ts";
import { windowLimiter } from "../lib/rate-limit.ts";
import { applyCrmEvent } from "../services/crm.ts";
import type { App, ResolveDeps } from "./shared.ts";

/**
 * POST /webhooks/crm: public, so the signature over the raw body is the whole
 * authorisation. Nothing touches the database before it is checked. The work
 * is one short transaction, done before answering: if it fails, the CRM
 * retries the delivery.
 */
export function webhookRoutes(app: App, settings: Settings, resolve: ResolveDeps) {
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
