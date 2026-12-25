import { hashSuppressionKey } from "@wbz/core";
import { assistantChats, audits, campaigns, companies, drafts, findings, jobs, messages, suppressions } from "@wbz/db";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.tsx";
import { loadSettings } from "../src/lib/env.ts";
import { optOutUrl } from "../src/services/outbox.ts";
import { ManualQueue } from "../src/services/runtime.ts";
import {
  claudeText,
  draftAnswer,
  drain,
  fakeClaude,
  fakeEmail,
  makeRuntime,
  OUTREACH_ENV,
  SCORE_ANSWER,
  testIo,
  wants,
} from "./fakes.ts";
import { countRows, SECRET, TEST_DB_URL, useTestDb } from "./helpers.ts";

const db = useTestDb();
const ORIGIN = "http://localhost";
const auth = { Authorization: `Basic ${btoa("diego:correct-horse-battery")}` };

function makeApp(env: Record<string, string> = OUTREACH_ENV) {
  const settings = loadSettings({
    DATABASE_URL: TEST_DB_URL,
    SUPPRESSION_SECRET: SECRET,
    ENVIRONMENT: "development",
    AUTH_MODE: "basic",
    BASIC_AUTH_USER: "diego",
    BASIC_AUTH_PASSWORD: "correct-horse-battery",
    ...env,
  });
  const queue = new ManualQueue();
  const claude = fakeClaude((r) =>
    wants(r, "fit_adjust")
      ? claudeText(SCORE_ANSWER)
      : wants(r, "version_a")
        ? claudeText(draftAnswer())
        : claudeText("Há <b>1</b> lead."),
  );
  const mail = fakeEmail();
  const app = createApp(settings, async () => ({ db, settings, queue }), testIo(claude.http, mail.sender));
  const { rt } = makeRuntime(db, claude.http, env);
  const get = (path: string) => app.request(`${ORIGIN}${path}`, { headers: auth });
  const post = (path: string, body: Record<string, string> = {}) =>
    app.request(`${ORIGIN}${path}`, {
      method: "POST",
      body: new URLSearchParams(body),
      headers: { ...auth, Origin: ORIGIN },
    });
  const run = () => drain({ ...rt, queue, email: mail.sender }, queue);
  return { app, get, post, run, queue, claude, mail, rt };
}
const page = async (r: Response | Promise<Response>) => (await r).text();

async function lead(over: Partial<typeof companies.$inferInsert> = {}) {
  const [c] = await db
    .insert(companies)
    .values({
      name: "Clínica Sorriso",
      normalizedName: "clinica sorriso",
      matchName: "sorriso",
      source: "manual_form",
      niche: "clínica odontológica",
      city: "Chapecó",
      domain: "sorriso.test",
      websiteUrl: "https://sorriso.test/",
      email: "contato@sorriso.test",
      googleRating: 4.8,
      googleReviewCount: 200,
      stage: "audited",
      lastAuditedAt: new Date(),
      ...over,
    })
    .returning();
  const id = c?.id as string;
  const [a] = await db
    .insert(audits)
    .values({ companyId: id, status: "ok", startedAt: new Date(), finishedAt: new Date() })
    .returning();
  const finding = { companyId: id, auditId: a?.id as string, severity: "high" as const, offer: "website" as const };
  await db.insert(findings).values([
    { ...finding, code: "slow_mobile", text: "Site leva 9,2s para carregar no celular (PageSpeed 23/100)." },
    { ...finding, code: "no_viewport", text: "O site não é adaptado para celular." },
  ]);
  return id;
}

describe("auth on every route", () => {
  it("only the health check, favicon and opt-out pages are public", async () => {
    const { app } = makeApp({
      ...OUTREACH_ENV,
      CRM_WEBHOOK_SECRET: `whsec_${"k".repeat(40)}`,
      WHATSAPP_PHONE_NUMBER_ID: "123456789012345",
      WHATSAPP_ACCESS_TOKEN: "EAAG-test-access-token",
      WHATSAPP_APP_SECRET: "meta-app-secret-0123",
      WHATSAPP_VERIFY_TOKEN: "verify-token-0123456",
    });
    const routes = [...new Set(app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method} ${r.path}`))];
    expect(routes.length).toBeGreaterThan(40);
    const open: string[] = [];
    for (const r of routes) {
      const [method, path] = r.split(" ") as [string, string];
      const url = `${ORIGIN}${path.replace(/:\w+/g, "0b8f8a6e-6f0e-4a53-9f57-0c5b7a1d2e3f")}`;
      if ((await app.request(url, { method, headers: { Origin: ORIGIN } })).status !== 401) open.push(r);
    }
    expect(open.sort()).toEqual([
      "GET /favicon.ico",
      "GET /healthz",
      "GET /o/:token",
      "GET /o/opt-out.css",
      "GET /o/opt-out.js",
      "POST /o/:token",
    ]);
    // Public too, but they answer 401 by themselves: the signature is the authorisation (crm and whatsapp tests).
    for (const r of ["POST /webhooks/crm", "GET /webhooks/whatsapp", "POST /webhooks/whatsapp"]) {
      expect(routes).toContain(r);
    }
  });
});

describe("screens with no data", () => {
  it.each([
    "/",
    "/approvals",
    "/outbox",
    "/usage",
    "/assistant",
    "/conversations",
    "/calls",
    "/leads?sort=priority&tier=A",
  ])("%s renders", async (path) => {
    for (const env of [OUTREACH_ENV, {}] as Record<string, string>[]) {
      expect((await makeApp(env).get(path)).status).toBe(200);
    }
  });
  it("says what is missing when nothing is configured", async () => {
    const { get } = makeApp({});
    const today = await page(get("/"));
    expect(today).toContain("ANTHROPIC_API_KEY is not set");
    expect(today).toContain("OUTBOUND_ENABLED is off");
    expect(await page(get("/assistant"))).toContain("ANTHROPIC_API_KEY is not set");
  });
  it("settings never show a secret", async () => {
    const html = await page(makeApp().get("/settings"));
    expect(html).toContain("SMTP_URL");
    expect(html).not.toContain("secret-pass");
    expect(html).not.toContain("sk-ant-test");
  });
});

describe("from score to sent", () => {
  it("walks the whole flow through the screens", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-23T15:00:00Z") });
    try {
      const { get, post, run, mail } = makeApp();
      const id = await lead();
      expect(await page(get("/"))).toContain("1 audited lead(s) have no score yet");
      expect((await post("/leads/score-backlog")).status).toBe(303);
      await run();

      const scoresTab = await page(get(`/leads/${id}?tab=scores`));
      expect(scoresTab).toContain("Claude&#39;s adjustment");
      expect(scoresTab).toContain(SCORE_ANSWER.one_line_reason);
      expect(await page(get("/leads?tier=A&sort=priority"))).toContain("Clínica Sorriso");
      expect(await page(get("/leads?tier=C"))).not.toContain("Clínica Sorriso");
      expect(await page(get("/"))).toContain("Clínica Sorriso");

      const queue = await page(get("/approvals"));
      expect(queue).toContain("contato@sorriso.test");
      expect(queue).toContain("Site leva 9,2s");
      expect(queue).toContain("Added to every email");
      expect(queue).toContain('data-key="a"');
      const draftId = /\/approvals\/([0-9a-f-]{36})\/approve/.exec(queue)?.[1] as string;
      const [d] = await db.select().from(drafts).where(eq(drafts.id, draftId));

      // An edit that breaks a rule comes back with the typed text and the reason.
      const refused = await post(`/approvals/${draftId}/approve`, { subject: "Oi", body: "texto sem link" });
      expect(refused.status).toBe(422);
      const again = await page(refused);
      expect(again).toContain("texto sem link");
      expect(again).toContain("WhatsApp link with this draft");

      const ok = await post(`/approvals/${draftId}/approve`, { subject: "Oi", body: d?.body ?? "" });
      expect(ok.headers.get("location")).toBe("/approvals?done=approved");
      expect(await page(get("/outbox"))).toContain("queued");
      await run();
      expect(mail.sent).toHaveLength(1);
      const outbox = await page(get("/outbox?status=sent"));
      expect(outbox).toContain("Bounced");
      expect(outbox).toContain("1 / 20");

      const [msg] = await db.select().from(messages);
      expect((await post(`/outbox/${msg?.id}/replied`)).status).toBe(303);
      expect(await page(get("/"))).toContain("replied on email");
      expect((await post(`/outbox/${msg?.id}/explode`)).status).toBe(404);
      expect((await post(`/outbox/${msg?.id}/cancel`)).status).toBe(409);
      expect(await page(get(`/leads/${id}?tab=drafts`))).toContain("superseded");

      const usage = await page(get("/usage"));
      expect(usage).toContain("Scoring");
      expect(usage).toContain("<svg");
      expect(usage).not.toContain("style=");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reject needs a reason; regenerate queues a new pair; branches and opted-out leads get no drafts", async () => {
    const { post, run, queue, get } = makeApp();
    const id = await lead();
    expect((await post(`/leads/${id}/drafts`)).status).toBe(303);
    await run();
    const [d] = await db.select().from(drafts).orderBy(drafts.variant);
    expect((await post(`/approvals/${d?.id}/reject`, { reason: " " })).status).toBe(400);
    const rejected = await post(`/approvals/${d?.id}/reject`, { reason: "Longo" });
    expect(rejected.headers.get("location")).toContain("id="); // version B is still there
    const [, b] = await db.select().from(drafts).orderBy(drafts.variant);
    expect((await post(`/approvals/${b?.id}/regenerate`, { note: "Mais curto" })).status).toBe(303);
    expect(queue.sent).toHaveLength(1);
    await run();
    expect(await page(get("/approvals"))).toContain("Clínica Sorriso");
    const branch = await lead({ name: "Filial", groupId: id, domain: null, email: "f@sorriso.test" });
    expect((await post(`/leads/${branch}/drafts`)).status).toBe(409);
    expect((await post(`/leads/${id}/stage`, { stage: "opted_out" })).status).toBe(303);
    expect((await post(`/leads/${id}/stage`, { stage: "scored" })).status).toBe(409);
    expect((await post(`/leads/${id}/drafts`)).status).toBe(409);
    expect(await page(get("/approvals"))).toContain("Nothing waiting for review");
  });

  it("priority order pages through leads with and without a score", async () => {
    const { get } = makeApp();
    await db.insert(companies).values(
      Array.from({ length: 70 }, (_, i) => ({
        name: `Lead ${i}`,
        normalizedName: `lead ${i}`,
        matchName: `lead ${i}`,
        source: "manual_form" as const,
        priority: i < 40 ? i % 5 : null,
      })),
    );
    const names = (h: string) => [...h.matchAll(/>Lead (\d+)</g)].map((m) => m[1]);
    const first = await page(get("/leads?sort=priority"));
    const next = /after=([^"&]+)"/.exec(first)?.[1];
    expect(next).toMatch(/^-1\./);
    const second = await page(get(`/leads?sort=priority&after=${next}`));
    expect(new Set([...names(first), ...names(second)]).size).toBe(70);
  });

  it("raising a campaign's Claude budget wakes the drafts waiting for it", async () => {
    const { post, queue, get } = makeApp();
    const [c] = await db
      .insert(campaigns)
      .values({
        name: "c",
        niche: "n",
        queryTemplate: "{niche} em {city}",
        cities: ["x"],
        placesRequestCap: 10,
        llmBudgetUsd: 1,
        llmCostUsd: 1,
      })
      .returning();
    const [job] = await db
      .insert(jobs)
      .values({
        kind: "draft_outreach",
        idempotencyKey: "x",
        maxAttempts: 5,
        payload: { campaignId: c?.id },
        runAfter: new Date(Date.now() + 1e7),
      })
      .returning();
    expect(await page(get("/"))).toContain("reached a budget cap");
    expect((await post(`/campaigns/${c?.id}/llm-budget`, { llmBudgetUsd: "" })).status).toBe(400);
    expect((await post(`/campaigns/${c?.id}/llm-budget`, { llmBudgetUsd: "2.5" })).status).toBe(303);
    expect(queue.take().map((q) => q.jobId)).toEqual([job?.id]);
  });
});

describe("assistant page", () => {
  it("answers, escapes the text and links the lead it was asked about", async () => {
    const { post, get } = makeApp();
    const id = await lead();
    const res = await post("/assistant", { question: "Quantos?", leadId: id });
    expect(res.status).toBe(303);
    const html = await page(get(res.headers.get("location") as string));
    expect(html).toContain("Há &lt;b&gt;1&lt;/b&gt; lead.");
    expect(html).toContain(`href="/leads/${id}"`);
    const [chat] = await db.select().from(assistantChats);
    expect((await post(`/assistant/${chat?.id}/delete`)).status).toBe(303);
    expect(await countRows(db, "assistant_messages")).toBe(0);
    expect((await post("/assistant", { question: "" })).status).toBe(400);
  });
  it("without a key it keeps the question and says why", async () => {
    const res = await makeApp({}).post("/assistant", { question: "Quantos leads?" });
    expect(res.status).toBe(409);
    const html = await page(res);
    expect(html).toContain("Quantos leads?");
    expect(html).toContain("Set ANTHROPIC_API_KEY");
  });
});

describe("public opt-out link", () => {
  const link = async (rt: ReturnType<typeof makeApp>["rt"], id: string) =>
    new URL(await optOutUrl(rt, id, "contato@sorriso.test")).pathname;
  const stage = async (id: string) => (await db.select().from(companies).where(eq(companies.id, id)))[0]?.stage;

  it("opening it changes nothing; the POST opts out, with no cookie, Origin or login", async () => {
    const { app, rt } = makeApp();
    const id = await lead();
    const path = await link(rt, id);
    const ask = await app.request(`${ORIGIN}${path}`);
    expect(ask.status).toBe(200);
    expect(ask.headers.get("cache-control")).toBe("no-store");
    const html = await ask.text();
    expect(html).toContain("Não quero receber mais");
    expect(html).not.toContain("Sorriso");
    expect(await stage(id)).toBe("audited");

    // RFC 8058: what Gmail sends.
    const res = await app.request(`${ORIGIN}${path}`, {
      method: "POST",
      body: "List-Unsubscribe=One-Click",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Pronto");
    expect(await stage(id)).toBe("opted_out");
    const valueHash = await hashSuppressionKey({ kind: "email", value: "contato@sorriso.test" }, SECRET);
    expect(await db.$count(suppressions, eq(suppressions.valueHash, valueHash))).toBe(1);
  });

  it("refuses altered tokens and touches nothing", async () => {
    const { app, rt } = makeApp();
    const id = await lead();
    const path = await link(rt, id);
    for (const bad of [`${path.slice(0, -1)}`, `${path}A`, `${path.slice(0, 5)}zz${path.slice(7)}`, "/o/x"]) {
      expect((await app.request(`${ORIGIN}${bad}`, { method: "POST" })).status).toBe(404);
    }
    expect(await stage(id)).toBe("audited");
    expect(await countRows(db, "suppressions")).toBe(0);
  });

  it("limits requests per address and body size, and keeps the token out of the logs", async () => {
    const { app, rt } = makeApp();
    const path = await link(rt, await lead());
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const big = await app.request(`${ORIGIN}${path}`, { method: "POST", body: "x".repeat(5000) });
    expect(big.status).toBe(413);
    const from = async (ip: string) => app.request(`${ORIGIN}/o/x`, { headers: { "CF-Connecting-IP": ip } });
    const codes = await Promise.all(Array.from({ length: 31 }, () => from("203.0.113.9")));
    expect(codes.filter((r) => r.status === 429)).toHaveLength(1);
    expect((await from("203.0.113.10")).status).toBe(404);
    const lines = log.mock.calls.join("\n");
    log.mockRestore();
    expect(lines).toContain("/o/:token");
    expect(lines).not.toContain(path.slice(3));
  });
});
