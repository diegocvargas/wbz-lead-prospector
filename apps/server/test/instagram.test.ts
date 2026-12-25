import { audits, companies, fieldSources, findings, instagramProfiles, jobs, scores } from "@wbz/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { setInstagramHandle } from "../src/services/instagram.ts";
import { enqueue } from "../src/services/jobs.ts";
import { exportLead } from "../src/services/leads.ts";
import { runPrune } from "../src/services/prune.ts";
import { drain, fakeHttp, html, json, makeRuntime } from "./fakes.ts";
import { useTestDb } from "./helpers.ts";

const db = useTestDb();
const ENV = { INSTAGRAM_ACCESS_TOKEN: "EAAB-test-token-0123456789", INSTAGRAM_USER_ID: "17841400000000000" };
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

const profile = (over: Record<string, unknown> = {}) => ({
  business_discovery: {
    username: "sorriso",
    biography: "Odontologia em Passo Fundo",
    website: "https://linktr.ee/sorriso",
    followers_count: 6100,
    media_count: 210,
    media: { data: [{ timestamp: daysAgo(1) }, { timestamp: daysAgo(4) }, { timestamp: daysAgo(90) }] },
    ...over,
  },
  id: "17841400000000000",
});

function setup(answer: () => Response, env: Record<string, string> = ENV) {
  const { http, calls } = fakeHttp([
    ["https://graph.facebook.com/", answer],
    ["https://sorriso.test/", () => html("<title>Sorriso</title><h1>Sorriso</h1>")],
    ["https://www.googleapis.com/pagespeedonline/", () => json({})],
  ]);
  return { ...makeRuntime(db, http, env), calls };
}

async function lead(over: Partial<typeof companies.$inferInsert> = {}) {
  const [c] = await db
    .insert(companies)
    .values({
      name: "Sorriso",
      normalizedName: "sorriso",
      matchName: "sorriso",
      source: "google_places",
      placeId: "p1",
      instagramHandle: "sorriso",
      ...over,
    })
    .returning();
  if (!c) throw new Error("no lead");
  return c;
}

async function audit(s: ReturnType<typeof setup>, companyId: string) {
  await enqueue(db, s.queue, { kind: "audit_lead", key: `audit:${companyId}`, payload: { companyId }, maxAttempts: 3 });
  await drain(s.rt, s.queue);
}

const codes = async (companyId: string) =>
  (await db.select().from(findings).where(eq(findings.companyId, companyId))).map((f) => f.code).sort();

describe("Instagram lookup", () => {
  it("reads the profile after the audit and scores once, with its findings", async () => {
    const s = setup(() => json(profile()));
    const c = await lead();
    await audit(s, c.id);
    expect(await codes(c.id)).toEqual(["instagram_active_no_site", "instagram_link_page", "no_website"]);
    const rows = await db.select().from(scores);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.breakdown.map((b) => b.code)).toEqual(
      expect.arrayContaining(["instagram_active_no_site", "instagram_followers"]),
    );
    const call = s.calls.find((x) => x.url.startsWith("https://graph.facebook.com/"));
    expect(call?.headers.authorization).toBe(`Bearer ${ENV.INSTAGRAM_ACCESS_TOKEN}`);
    expect(call?.url).not.toContain("EAAB"); // tokens in URLs end up in logs
    expect((await exportLead(db, c.id))?.instagram).toMatchObject({ followers: 6100 });
  });

  it("does not ask again while the profile is recent", async () => {
    const s = setup(() => json(profile()));
    const c = await lead();
    await audit(s, c.id);
    await enqueue(db, s.queue, { kind: "audit_lead", key: "again", payload: { companyId: c.id }, maxAttempts: 3 });
    await drain(s.rt, s.queue);
    expect(s.calls.filter((x) => x.url.includes("graph.facebook.com"))).toHaveLength(1);
    expect((await db.select().from(audits)).length).toBe(2);
    expect((await codes(c.id)).filter((x) => x === "instagram_active_no_site")).toHaveLength(2); // one per audit
  });

  it("audits the site found in the bio, once", async () => {
    const s = setup(() => json(profile({ website: "https://sorriso.test/" })));
    const c = await lead();
    await audit(s, c.id);
    const [after] = await db.select().from(companies).where(eq(companies.id, c.id));
    expect(after).toMatchObject({ websiteUrl: "https://sorriso.test/", domain: "sorriso.test" });
    const [src] = await db.select().from(fieldSources).where(eq(fieldSources.source, "instagram"));
    expect(src).toMatchObject({ field: "websiteUrl", sourceRef: "@sorriso" });
    expect((await db.select().from(audits)).map((a) => a.status)).toEqual(["no_website", "ok"]);
    expect(await db.select().from(scores)).toHaveLength(1);
  });

  it("remembers that a profile does not exist", async () => {
    const s = setup(() => json({ error: { code: 110, error_subcode: 2207013, message: "Invalid user id" } }, 400));
    const c = await lead();
    await audit(s, c.id);
    expect((await db.select().from(instagramProfiles))[0]?.status).toBe("not_found");
    expect(await codes(c.id)).toEqual(["no_website"]);
    expect(await db.select().from(scores)).toHaveLength(1);
  });

  it("scores the lead now and waits an hour when Meta says to slow down", async () => {
    const s = setup(() => json({ error: { code: 4 } }, 403));
    const c = await lead();
    await audit(s, c.id);
    expect(await db.select().from(scores)).toHaveLength(1);
    const [job] = await db.select().from(jobs).where(eq(jobs.kind, "instagram_lookup"));
    expect(job).toMatchObject({ status: "pending", attempts: 0 });
    expect(job?.runAfter.getTime()).toBeGreaterThan(Date.now() + 50 * 60_000);
  });

  it("is off without a token, and the lead is scored as before", async () => {
    const s = setup(() => json(profile()), {});
    const c = await lead();
    await audit(s, c.id);
    expect(s.calls).toHaveLength(0);
    expect(await db.select().from(scores)).toHaveLength(1);
  });

  it("lets the operator correct the handle, and refuses text that is not one", async () => {
    const s = setup(() => json(profile({ username: "outra" })));
    const c = await lead();
    await audit(s, c.id);
    expect(await setInstagramHandle(s.rt, c.id, "a b){id}")).toMatchObject({ ok: false });
    expect(await setInstagramHandle(s.rt, c.id, "https://instagram.com/Outra/")).toMatchObject({ handle: "outra" });
    await drain(s.rt, s.queue);
    expect((await db.select().from(instagramProfiles))[0]?.handle).toBe("outra");
  });

  it("deletes profiles that were not read again in time", async () => {
    const s = setup(() => json(profile()));
    const c = await lead();
    await db.insert(instagramProfiles).values({
      companyId: c.id,
      handle: "sorriso",
      status: "ok",
      fetchedAt: new Date(daysAgo(91)),
    });
    await runPrune(s.rt);
    expect(await db.select().from(instagramProfiles)).toHaveLength(0);
  });
});
