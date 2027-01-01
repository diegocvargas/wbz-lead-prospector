import {
  appState,
  auditLog,
  calls,
  companies,
  conversations,
  drafts,
  instagramProfiles,
  messages,
  stageEvents,
  suppressions,
} from "@wbz/db";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.tsx";
import { loadSettings } from "../src/lib/env.ts";
import { seedDemo } from "../src/services/demo-seed.ts";
import { metricsReport } from "../src/services/metrics.ts";
import { ManualQueue, type Runtime } from "../src/services/runtime.ts";
import { minuteTick } from "../src/services/tick.ts";
import { fakeHttp, makeRuntime, testIo } from "./fakes.ts";
import { countRows, SECRET, TEST_DB_URL, useTestDb } from "./helpers.ts";

const db = useTestDb();
const ENV = { DATABASE_URL: TEST_DB_URL, SUPPRESSION_SECRET: SECRET, ENVIRONMENT: "demo", AUTH_MODE: "none" };

function demo(now = new Date()) {
  const settings = loadSettings(ENV);
  const { http, calls: requests } = fakeHttp([]);
  const queue = new ManualQueue();
  const rt: Runtime = { ...makeRuntime(db, http).rt, settings, queue, now: () => now };
  const app = createApp(settings, async () => ({ db, settings, queue }), testIo(http));
  return { rt, app, requests, queue };
}

describe("demo data", () => {
  it("is invented from end to end, and fills every screen", async () => {
    const { rt, app, requests, queue } = demo();
    await seedDemo(rt);
    const rows = await db.select().from(companies);
    expect(rows).toHaveLength(120);
    expect(new Set(rows.map((c) => c.name)).size).toBe(120);
    for (const c of rows) {
      expect(c.email ?? "x.test").toMatch(/\.test$/);
      expect(c.domain ?? "x.test").toMatch(/\.test$/);
      // Area code 00 was never issued.
      expect(c.phoneE164).toMatch(/^\+5500/);
    }
    for (const p of await db.select().from(instagramProfiles)) expect(p.handle).toMatch(/^demo_/);
    for (const m of await db.select().from(messages)) expect(m.recipient).toMatch(/\.test$/);
    for (const d of await db.select().from(drafts)) expect(d.body).toContain("wa.me/5500900000000?");
    // Nothing happened in the future, except calls.
    for (const t of [stageEvents, drafts, messages, companies, auditLog]) {
      expect(await db.$count(t, sql`created_at > now()`)).toBe(0);
    }

    const logged = await countRows(db, "audit_log");
    const conv = (await db.select().from(conversations))[0];
    const booked = rows.find((c) => c.stage === "call_booked");
    const pages = [
      "/",
      "/approvals",
      "/outbox",
      "/conversations",
      `/conversations/${conv?.id}`,
      "/calls",
      "/campaigns",
      "/leads",
      "/leads?tier=A",
      "/imports",
      "/dedupe",
      "/cnpj",
      "/metrics",
      "/metrics?range=all",
      "/progress",
      "/usage",
      "/assistant",
      "/crm",
      "/jobs",
      "/suppressions",
      "/settings",
      `/leads/${booked?.id}`,
      `/leads/${booked?.id}?tab=audit`,
      `/leads/${booked?.id}?tab=drafts`,
      `/leads/${booked?.id}/export`,
    ];
    for (const path of pages) {
      const res = await app.request(path);
      expect(`${path} ${res.status}`).toBe(`${path} 200`);
      const body = await res.text();
      if (path.endsWith("export")) continue;
      expect(body).toContain("Demonstração.");
      expect(body).not.toMatch(/is not set in APP_CONFIG|are not set/);
    }
    // Looking around wrote nothing and called no one.
    expect((await db.select().from(conversations)).every((c) => c.seenAt === null)).toBe(true);
    expect(await countRows(db, "audit_log")).toBe(logged);
    expect(requests).toHaveLength(0);
    expect(queue.take()).toHaveLength(0);

    const m = await metricsReport(rt, rt.now(), "all");
    expect(m.funnel[0]?.leads).toBeGreaterThan(60);
    expect(m.funnel.at(-1)?.leads).toBe(2);
    const today = await (await app.request("/")).text();
    expect(today).toContain("Calls today");
    // Something to review of each kind.
    const pending = await db.select({ step: drafts.step }).from(drafts).where(sql`status = 'pending'`);
    expect(new Set(pending.map((d) => d.step))).toEqual(new Set([0, 1]));
    expect(await db.$count(calls, sql`status = 'booked'`)).toBe(3);
  }, 30_000);

  it("is the same every time, and renewed once a day by the clock alone", async () => {
    const first = demo(new Date("2026-12-23T15:00:00Z"));
    await minuteTick(first.rt);
    const ids = async () =>
      (await db.select({ id: companies.id, name: companies.name }).from(companies)).sort((a, b) =>
        a.id.localeCompare(b.id),
      );
    const before = await ids();
    expect(before).toHaveLength(120);
    await db.update(companies).set({ name: "x" });
    await minuteTick(first.rt);
    expect((await ids())[0]?.name).toBe("x");
    await minuteTick(demo(new Date("2026-12-24T15:00:00Z")).rt);
    expect(await ids()).toEqual(before);
    expect(await db.select().from(appState)).toMatchObject([{ key: "demo", value: { day: "2026-12-24" } }]);
    // No outreach, digest or mailbox work in the demo.
    expect(await countRows(db, "jobs")).toBe(5);
  }, 30_000);

  it("never replaces a database that is not the demo's", async () => {
    await db
      .insert(companies)
      .values({ name: "Real", normalizedName: "real", matchName: "real", source: "manual_csv" });
    await expect(seedDemo(demo().rt)).rejects.toThrow("database of its own");
    await expect(seedDemo(makeRuntime(db, fakeHttp([]).http).rt)).rejects.toThrow("ENVIRONMENT=demo");
    await minuteTick(demo().rt);
    expect((await db.select().from(companies)).map((c) => c.name)).toEqual(["Real"]);
    await db.delete(companies);
    await db.insert(suppressions).values({ kind: "email", valueHash: "x", reason: "opted out" });
    await expect(seedDemo(demo().rt)).rejects.toThrow("database of its own");
  });
});

describe("demo guard", () => {
  it.each([
    ["POST", "/leads/new"],
    ["POST", "/assistant"],
    ["POST", "/suppressions"],
    ["POST", "/webhooks/whatsapp"],
    ["POST", "/webhooks/crm"],
    ["POST", "/o/token"],
    ["PUT", "/leads"],
    ["DELETE", "/leads"],
    ["PATCH", "/"],
  ])("%s %s is refused before anything runs", async (method, path) => {
    const res = await demo().app.request(path, { method, headers: { Origin: "http://localhost" } });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("Nada foi alterado");
    for (const t of ["companies", "jobs", "suppressions", "audit_log"]) expect(await countRows(db, t)).toBe(0);
  });

  it("can be framed by the owner's site only, and the real app by no one", async () => {
    const csp = (await demo().app.request("/settings")).headers;
    expect(csp.get("content-security-policy")).toContain(
      "frame-ancestors https://webcraftz.com.br https://www.webcraftz.com.br",
    );
    expect(csp.get("x-frame-options")).toBeNull();
    const { settings } = makeRuntime(db, fakeHttp([]).http).rt;
    const real = (await createApp(settings, async () => ({ db, settings }), testIo()).request("/healthz")).headers;
    expect(real.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(real.get("x-frame-options")).toBe("DENY");
  });

  it("limits how fast one visitor can read", async () => {
    const { app } = demo();
    const get = (ip: string) => app.request("/favicon.ico", { headers: { "CF-Connecting-IP": ip } });
    for (let i = 0; i < 120; i++) await get("1.1.1.1");
    expect((await get("1.1.1.1")).status).toBe(429);
    expect((await get("2.2.2.2")).status).toBe(204);
  });

  it("does not start with a key or a login", () => {
    for (const extra of [
      { ANTHROPIC_API_KEY: "sk-ant-test-0123456789abcdef" },
      { SMTP_URL: "smtps://user:secret-pass@smtp.test:465" },
      { OUTBOUND_ENABLED: "true" },
      { AUTH_MODE: "basic", BASIC_AUTH_USER: "a", BASIC_AUTH_PASSWORD: "correct-horse-battery" },
    ]) {
      expect(() => loadSettings({ ...ENV, ...extra })).toThrow(/demo/i);
    }
  });
});
