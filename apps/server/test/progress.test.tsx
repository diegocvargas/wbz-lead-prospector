import { calls, companies, stageEvents } from "@wbz/db";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.tsx";
import { type AuditAction, logAction } from "../src/services/audit-log.ts";
import { progressReport } from "../src/services/progress.ts";
import { fakeHttp, makeRuntime, OUTREACH_ENV, testIo } from "./fakes.ts";
import { useTestDb } from "./helpers.ts";

const db = useTestDb();
const rt = (gamification?: object) => {
  const made = makeRuntime(db, fakeHttp([]).http, OUTREACH_ENV).rt;
  const { config } = made.settings;
  const settings = {
    ...made.settings,
    config: { ...config, gamification: { ...config.gamification, ...gamification } },
  };
  return { ...made, settings, now: () => new Date() };
};
const act = (action: AuditAction, details = {}, actor: "user" | "system" = "user") =>
  logAction(db, action, { type: "draft", id: crypto.randomUUID() }, details, actor);

async function lead() {
  const [c] = await db
    .insert(companies)
    .values({ name: "Clínica", normalizedName: "clinica", matchName: "clinica", source: "manual_csv" })
    .returning();
  return c?.id as string;
}

async function page(runtime: ReturnType<typeof rt>, path: string) {
  const app = createApp(runtime.settings, async () => ({ db, settings: runtime.settings }), testIo());
  const headers = { Authorization: `Basic ${btoa("diego:correct-horse-battery")}` };
  const res = await app.request(path, { headers });
  expect(res.status).toBe(200);
  expect((await app.request(path)).status).toBe(401);
  return res.text();
}

describe("progress", () => {
  it("reads results from the stages and habits from the operator's own actions", async () => {
    const companyId = await lead();
    await db.insert(stageEvents).values({ companyId, fromStage: "contacted", toStage: "qualified", actor: "system" });
    await act("draft.approve", { edited: true });
    await act("draft.approve", { edited: false });
    await act("draft.reject");
    await act("draft.regenerate");
    // None of these is worth anything.
    await act("message.sent", {}, "system");
    await act("message.sent_by_hand");
    await act("lead.opt_out", {}, "system");
    const p = await progressReport(rt());
    expect(p?.points).toBe(40 + 4 * 2);
    expect(p?.badges.find((b) => b.metric === "draft_improved")?.done).toBe(2);
  });

  it("shows the level on both pages, and what is waiting", async () => {
    const empty = await page(rt(), "/progress");
    expect(empty).toContain("No points yet");
    expect(empty).toContain("Nothing is waiting for you");
    const companyId = await lead();
    await db.insert(stageEvents).values({ companyId, fromStage: "contacted", toStage: "call_booked", actor: "user" });
    await act("draft.reject");
    await db.insert(calls).values({
      companyId,
      provider: "google",
      status: "booked",
      startsAt: new Date(Date.now() - 7_200_000),
      endsAt: new Date(Date.now() - 3_600_000),
    });
    const html = await page(rt(), "/progress");
    expect(html).toContain("Level 1: Explorer");
    expect(html).toContain("92 points, 8 to Scout");
    expect(html).toContain("1 without an outcome");
    expect(await page(rt(), "/")).toContain("Level 1: Explorer");
  });

  it("can be turned off", async () => {
    const off = rt({ enabled: false });
    expect(await progressReport(off)).toBeNull();
    expect(await page(off, "/progress")).toContain("Points and badges are off");
    expect(await page(off, "/")).not.toContain("Level 1");
  });
});
