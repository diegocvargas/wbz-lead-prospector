import type { Stage } from "@wbz/core";
import {
  calls,
  campaignCompanies,
  campaigns,
  companies,
  conversations,
  drafts,
  llmCalls,
  messages,
  placesSpend,
  stageEvents,
  waMessages,
} from "@wbz/db";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.tsx";
import { metricsReport } from "../src/services/metrics.ts";
import { overviewReport } from "../src/services/overview.ts";
import { fakeHttp, makeRuntime, OUTREACH_ENV, testIo } from "./fakes.ts";
import { useTestDb } from "./helpers.ts";

const db = useTestDb();
/** A Wednesday, noon in São Paulo. */
const NOW = new Date("2026-12-23T15:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000);
const rt = () => makeRuntime(db, fakeHttp([]).http, OUTREACH_ENV).rt;
let n = 0;

async function lead(
  niche: string | null,
  sent: { days: number; variant?: "A" | "B"; status?: "bounced" }[],
  then: [Stage, number][] = [],
) {
  n++;
  const [c] = await db
    .insert(companies)
    .values({ name: `Lead ${n}`, normalizedName: `lead ${n}`, matchName: `lead ${n}`, source: "manual_csv", niche })
    .returning();
  const companyId = c?.id as string;
  for (const [step, m] of sent.entries()) {
    const [d] = await db
      .insert(drafts)
      .values({
        companyId,
        generationId: crypto.randomUUID(),
        channel: "email",
        variant: m.variant ?? "A",
        step,
        status: "approved",
        body: "Oi",
        refCode: crypto.randomUUID().slice(0, 8),
      })
      .returning();
    await db.insert(messages).values({
      companyId,
      draftId: d?.id as string,
      channel: "email",
      status: m.status ?? "sent",
      recipient: "a@b.test",
      body: "Oi",
      sentAt: ago(m.days),
    });
  }
  for (const [toStage, days] of then) {
    await db.insert(stageEvents).values({ companyId, toStage, actor: "user", createdAt: ago(days) });
  }
  return companyId;
}

describe("metrics", () => {
  it("credits a reply to the last message before it, and reads the funnel from the stages", async () => {
    // Answered the follow-up, version B.
    await lead("odontologia", [{ days: 20 }, { days: 16, variant: "B" }, { days: 2 }], [["replied", 15]]);
    // Jumped straight to a call: it replied and qualified on the way.
    await lead("odontologia", [{ days: 10 }], [["call_booked", 8]]);
    await lead("advocacia", [{ days: 5, status: "bounced" }]);
    await lead(null, [{ days: 5 }], [["opted_out", 4]]);
    // Contacted before the period: only its later message counts, not the lead.
    await lead("odontologia", [{ days: 60 }, { days: 3 }], [["replied", 1]]);
    // Moved by hand before any message: not an answer.
    await lead("advocacia", [{ days: 5 }], [["replied", 30]]);

    const r = await metricsReport(rt(), NOW, "30");
    expect(r.funnel.map((f) => f.leads)).toEqual([5, 2, 1, 1, 0, 0]);
    expect(r.byNiche).toEqual([
      { key: "advocacia", sent: 2, replied: 0 },
      { key: "odontologia", sent: 2, replied: 2 },
      { key: "no niche", sent: 1, replied: 0 },
    ]);
    expect(r.byStep).toEqual([
      { key: "0", sent: 5, replied: 1 },
      { key: "1", sent: 2, replied: 2 },
      { key: "2", sent: 1, replied: 0 },
    ]);
    expect(r.byVariant.find((v) => v.key === "B")).toEqual({ key: "B", sent: 1, replied: 1 });
    expect(r).toMatchObject({ messages: 8, bounced: 1, optedOut: 1 });
    expect((await metricsReport(rt(), NOW, "all")).funnel[0]?.leads).toBe(6);
  });

  it("divides everything spent in the period by the leads that qualified in it", async () => {
    const id = await lead("odontologia", [{ days: 10 }], [["qualified", 5]]);
    const inbound = await lead(null, [], [["qualified", 3]]);
    const [camp] = await db
      .insert(campaigns)
      .values({
        name: "Dentistas",
        niche: "odontologia",
        queryTemplate: "{niche} em {city}",
        cities: ["Chapecó"],
        placesRequestCap: 100,
      })
      .returning();
    const campaignId = camp?.id as string;
    await db.insert(campaignCompanies).values({ campaignId, companyId: id } as never);
    const call = (costUsd: number, days: number, c: string | null) => ({
      purpose: "draft" as const,
      model: "m",
      campaignId: c,
      inputTokens: 1,
      outputTokens: 1,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      costUsd,
      ok: true,
      durationMs: 1,
      createdAt: ago(days),
    });
    await db.insert(llmCalls).values([call(1, 2, campaignId), call(0.5, 2, null), call(100, 45, campaignId)]);
    await db.insert(placesSpend).values([
      { campaignId, day: "2026-12-20", requests: 10, costUsd: 0.5 },
      { campaignId, day: "2026-10-01", requests: 10, costUsd: 100 },
    ]);
    const [conv] = await db
      .insert(conversations)
      .values({ companyId: inbound, waId: "5554999990000", phoneE164: "+5554999990000" })
      .returning();
    await db.insert(waMessages).values({
      conversationId: conv?.id as string,
      author: "bot",
      status: "sent",
      text: "Oi",
      sentAt: ago(3),
    });
    const r = await metricsReport(rt(), NOW, "30");
    const wa = rt().settings.config.whatsapp.messageCostUsd;
    expect(r.cost.total).toBeCloseTo(2 + wa, 6);
    expect(r.qualified).toBe(2);
    expect(r.costPerQualified).toBeCloseTo((2 + wa) / 2, 6);
    expect(r.perCampaign).toMatchObject([{ name: "Dentistas", contacted: 1, replied: 1, qualified: 1, usd: 1.5 }]);
  });

  it("counts calls in São Paulo weeks from Monday, cancelled ones left out", async () => {
    const companyId = await lead("odontologia", []);
    const booked = (at: string, status: "booked" | "cancelled" | "done", hour: number) => ({
      companyId,
      provider: "google" as const,
      status,
      startsAt: new Date(`2026-12-28T${hour}:00:00Z`),
      endsAt: new Date(`2026-12-28T${hour}:30:00Z`),
      createdAt: new Date(at),
    });
    await db.insert(calls).values([
      // Sunday 23:30 in São Paulo, already Monday in UTC.
      booked("2026-12-21T02:30:00Z", "done", 13),
      booked("2026-12-21T12:00:00Z", "booked", 14),
      booked("2026-12-22T12:00:00Z", "cancelled", 15),
    ]);
    const { weeks } = await metricsReport(rt(), NOW, "30");
    expect(weeks.slice(-2)).toEqual([
      { week: "2026-12-14", calls: 1 },
      { week: "2026-12-21", calls: 1 },
    ]);
  });

  it("renders with and without data, and ignores a wrong period", async () => {
    const { settings } = rt();
    const app = createApp(settings, async () => ({ db, settings }), testIo());
    const get = async (path: string) => {
      const res = await app.request(path, {
        headers: { Authorization: `Basic ${btoa("diego:correct-horse-battery")}` },
      });
      expect(res.status).toBe(200);
      return res.text();
    };
    expect(await get("/metrics")).toContain("No lead got a first message in this period");
    await lead("<b>odontologia</b>", [{ days: 0 }]);
    const html = await get("/metrics?range=all");
    expect(html).toContain("&lt;b&gt;odontologia&lt;/b&gt;");
    expect(html).toContain("few");
    await get("/metrics?range=99999");
    expect((await app.request("/metrics")).status).toBe(401);
  });
});

describe("overview on Today", () => {
  const page = async (path: string) => {
    const settings = rt().settings;
    const app = createApp(settings, async () => ({ db, settings, queue: { send: async () => {} } }), testIo());
    return app.request(path, { headers: { Authorization: `Basic ${btoa("diego:correct-horse-battery")}` } });
  };

  it("compares the period with the one before it, with the same rules as Metrics", async () => {
    await lead("odontologia", [{ days: 3 }, { days: 1 }], [["replied", 0]]);
    await lead("advocacia", [{ days: 2 }]);
    await lead("odontologia", [{ days: 9 }], [["qualified", 2]]);
    // Before both periods.
    await lead("odontologia", [{ days: 40 }], [["replied", 39]]);

    const o = await overviewReport(rt(), NOW, 7);
    expect(o.contacted).toMatchObject({ value: 2, before: 1 });
    expect(o.contacted.spark.reduce((a, b) => a + b)).toBe(2);
    expect(o.replyRate).toMatchObject({ value: 0.5, before: 1 });
    expect(o.qualified).toMatchObject({ value: 1, before: 0 });
    expect(o.funnel).toEqual([2, 1, 0, 0]);
    expect(o.activity).toHaveLength(7);
    expect(o.activity.at(-1)).toEqual({ day: "2026-12-23", sent: 0, replies: 1 });
    expect(o.activity.at(-4)).toEqual({ day: "2026-12-20", sent: 1, replies: 0 });
    // The reply of the lead contacted earlier still shows on its day.
    expect(o.activity.reduce((a, d) => a + d.replies, 0)).toBe(2);

    const month = await metricsReport(rt(), NOW, "30");
    expect((await overviewReport(rt(), NOW, 30)).funnel).toEqual(month.funnel.slice(0, 4).map((f) => f.leads));
  });

  it("renders with and without data, escapes names and ignores an unknown period", async () => {
    expect(await (await page("/")).text()).toContain("The charts start with the first message you send");
    await lead("<b>odontologia</b>", [{ days: 3 }], [["replied", 1]]);
    for (const path of ["/", "/?days=7", "/?days=90", "/?days=zzz"]) {
      const res = await page(path);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("Outreach funnel");
      expect(html).not.toMatch(/<b>odontologia|NaN|Infinity/);
    }
  });

  it("serves the font and the logo the pages use", async () => {
    const font = await page("/assets/outfit.woff2");
    expect(font.headers.get("content-type")).toBe("font/woff2");
    expect(new TextDecoder().decode((await font.arrayBuffer()).slice(0, 4))).toBe("wOF2");
    expect((await page("/assets/logo.svg")).headers.get("content-type")).toContain("image/svg+xml");
  });
});
