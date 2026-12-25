import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createNodeDb } from "@wbz/db/node";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createApp } from "../src/app.tsx";
import { loadSettings } from "../src/lib/env.ts";
import { loadPrompts } from "../src/lib/prompts-node.ts";
import { JOB_HANDLERS } from "../src/services/handlers.ts";
import { MemoryQueue } from "../src/services/memory-queue.ts";
import { placesLimiter, type Runtime } from "../src/services/runtime.ts";
import { runScore } from "../src/services/scoring.ts";
import { seedLeads } from "./leads.ts";
import { Outside, WHATSAPP } from "./outside.ts";

const DATABASE = "prospector_crm_demo";
const LOCAL = ["localhost", "127.0.0.1", "[::1]"];
export const isLocal = (url: string) => URL.canParse(url) && LOCAL.includes(new URL(url).hostname);

/** An empty database of the demo's own, next to the one in DATABASE_URL, made again on every run. */
async function freshDatabase(databaseUrl: string): Promise<string> {
  if (!isLocal(databaseUrl)) throw new Error("DATABASE_URL must be a Postgres on this computer.");
  const admin = createNodeDb(databaseUrl, 1);
  try {
    await admin.db.execute(sql.raw(`drop database if exists ${DATABASE} with (force)`));
    await admin.db.execute(sql.raw(`create database ${DATABASE}`));
  } finally {
    await admin.close();
  }
  const url = new URL(databaseUrl);
  url.pathname = `/${DATABASE}`;
  return url.toString();
}

const APP_CONFIG = {
  brand: { whatsappNumber: "+5500900000000", senderEmail: "contato@mail.webcraftz.test" },
  // The demo runs at any hour, any day.
  email: { startHour: 0, endHour: 24, weekdaysOnly: false, minGapMinutes: 0 },
  whatsapp: { replyDelaySeconds: 0 },
  booking: { provider: "google", minNoticeHours: 24 },
};

/** The real app and its job queue, with the outside world faked. */
export async function startProspector(o: { databaseUrl: string; crmUrl: string; crmToken: string; port: number }) {
  const origin = `http://localhost:${o.port}`;
  const settings = loadSettings({
    DATABASE_URL: await freshDatabase(o.databaseUrl),
    ENVIRONMENT: "development",
    AUTH_MODE: "none",
    SUPPRESSION_SECRET: randomBytes(32).toString("hex"),
    PUBLIC_BASE_URL: origin,
    OUTBOUND_ENABLED: "true",
    SMTP_URL: "smtp://localhost:1",
    CRM_BASE_URL: o.crmUrl,
    CRM_API_TOKEN: o.crmToken,
    // The webhook is on, but the CRM refuses to send one to a private address, so the demo reads the API instead.
    CRM_WEBHOOK_SECRET: randomBytes(32).toString("hex"),
    ANTHROPIC_API_KEY: "demo-key-that-is-never-sent-anywhere",
    WHATSAPP_PHONE_NUMBER_ID: WHATSAPP.numberId,
    WHATSAPP_ACCESS_TOKEN: "demo-whatsapp-token-0123",
    WHATSAPP_APP_SECRET: WHATSAPP.appSecret,
    WHATSAPP_VERIFY_TOKEN: "demo-verify-token-0123",
    GOOGLE_CALENDAR_CLIENT_ID: "demo-client-id",
    GOOGLE_CALENDAR_CLIENT_SECRET: "demo-client-secret",
    GOOGLE_CALENDAR_REFRESH_TOKEN: "demo-refresh-token-0123",
    APP_CONFIG: JSON.stringify(APP_CONFIG),
  });
  const { db, close } = createNodeDb(settings.env.DATABASE_URL);
  await migrate(db as never, {
    migrationsFolder: fileURLToPath(new URL("../../../packages/db/migrations", import.meta.url)),
  });

  const outside = new Outside(new URL(o.crmUrl).origin, origin);
  const io = { http: outside.http, resolve: async () => [], prompts: loadPrompts(), email: outside.email };
  const queue = new MemoryQueue(JOB_HANDLERS);
  const rt: Runtime = {
    db,
    settings,
    queue,
    ...io,
    now: () => new Date(),
    placesLimiter: placesLimiter(settings.config.places.ratePerSecond),
  };
  queue.bind(rt);
  for (const companyId of await seedLeads(db, settings.config)) await runScore(rt, { companyId });

  const app = createApp(settings, async () => ({ db, settings, queue }), io);
  const server = serve({ fetch: app.fetch, port: o.port, hostname: "localhost" });
  return {
    origin,
    db,
    outside,
    async stop() {
      server.close();
      await close();
    },
  };
}
