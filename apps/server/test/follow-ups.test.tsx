import { companies, drafts, jobs, messages, suppressions } from "@wbz/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.tsx";
import type { IncomingMail, MailboxReader, MailCursor } from "../src/lib/mailbox.ts";
import { parseHeaders } from "../src/lib/mailbox.ts";
import { digestLines, digestTick } from "../src/services/digest.ts";
import { approvalQueue, approveDraft, queueDrafts, regenerateDraft } from "../src/services/drafts.ts";
import { followUpsTick, leadFollowUp } from "../src/services/follow-ups.ts";
import { sweepJobs } from "../src/services/jobs.ts";
import { mailboxState, mailboxTick } from "../src/services/mailbox.ts";
import { actOnMessage } from "../src/services/outbox.ts";
import type { Runtime } from "../src/services/runtime.ts";
import { minuteTick } from "../src/services/tick.ts";
import {
  claudeText,
  draftAnswer,
  drain,
  fakeClaude,
  fakeEmail,
  makeRuntime,
  NOON,
  OUTREACH_ENV,
  SCORE_ANSWER,
  testIo,
  wants,
} from "./fakes.ts";
import { countRows, useTestDb } from "./helpers.ts";

const db = useTestDb();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOON });
});
afterEach(() => {
  vi.useRealTimers();
});

const EMAIL = "contato@sorriso.test";
const at = (days: number, hours = 0) =>
  vi.setSystemTime(new Date(NOON.getTime() + days * 86_400_000 + hours * 3_600_000));

/** The same env, with notifications on. */
const TELEGRAM = {
  ...OUTREACH_ENV,
  TELEGRAM_BOT_TOKEN: `123456789:${"A".repeat(35)}`,
  TELEGRAM_CHAT_ID: "42",
  APP_CONFIG: JSON.stringify({ ...JSON.parse(OUTREACH_ENV.APP_CONFIG), notifications: { channel: "telegram" } }),
};

/** A mailbox that hands over what is put in it, in order. */
function fakeMailbox() {
  const inbox: IncomingMail[] = [];
  const state = { reads: 0, fail: false };
  const reader: MailboxReader = {
    async read({ cursor }, each) {
      state.reads++;
      if (state.fail) throw Object.assign(new Error("secret@address.test refused"), { code: "ETIMEDOUT" });
      let last: MailCursor = cursor ?? { uidValidity: "1", lastUid: 0 };
      for (const m of inbox.filter((i) => i.uid > last.lastUid)) {
        await each(m);
        last = { uidValidity: "1", lastUid: m.uid };
      }
      return last;
    },
  };
  const put = (m: {
    from?: string;
    subject?: string;
    headers?: Record<string, string>;
    text?: string;
    source?: string;
  }) =>
    inbox.push({
      uid: inbox.length + 1,
      from: m.from ?? EMAIL,
      subject: m.subject ?? "Re: Agendamentos",
      headers: m.headers ?? {},
      text: async () => m.text ?? "Pode me ligar amanhã?",
      source: async () => m.source ?? "",
    });
  return { reader, put, state };
}

/** A lead whose first email went out at NOON. */
async function contacted(env: Record<string, string> = OUTREACH_ENV) {
  const claude = fakeClaude((r) => (wants(r, "fit_adjust") ? claudeText(SCORE_ANSWER) : claudeText(draftAnswer())));
  const mail = fakeEmail();
  const box = fakeMailbox();
  const made = makeRuntime(db, claude.http, env);
  const rt: Runtime = { ...made.rt, email: mail.sender, mailbox: box.reader };
  const [c] = await db
    .insert(companies)
    .values({
      name: "Clínica Sorriso",
      normalizedName: "clinica sorriso",
      matchName: "sorriso",
      source: "google_places",
      niche: "clínica odontológica",
      city: "Chapecó",
      email: EMAIL,
      stage: "scored",
      tier: "A",
      priority: 80,
      scoredAt: new Date(),
    })
    .returning();
  if (!c) throw new Error("no lead");
  expect(await queueDrafts(rt, c.id)).toMatchObject({ ok: true });
  await drain(rt, made.queue);
  const [first] = await db.select().from(drafts).orderBy(drafts.variant);
  const ok = await approveDraft(rt, first?.id as string, null);
  if (!ok.ok) throw new Error(ok.error);
  const settle = async () => {
    await sweepJobs(rt);
    await drain(rt, made.queue);
  };
  await settle();
  // Email leaves with a gap between messages; give it its turn.
  at(0, 1);
  await settle();
  const [msg] = await db.select().from(messages);
  expect(msg?.status).toBe("sent");
  return { rt, c, mail, box, claude, settle, msg: msg as NonNullable<typeof msg> };
}
const stageOf = async (id: string) => (await db.select().from(companies).where(eq(companies.id, id)))[0]?.stage;
const step = (n: number) => db.select().from(drafts).where(eq(drafts.step, n)).orderBy(drafts.variant);

describe("follow-ups", () => {
  it("drafts on day 4 for review, and sends in the same thread once approved", async () => {
    const s = await contacted();
    at(3);
    expect(await followUpsTick(s.rt)).toBe(0);
    expect(await leadFollowUp(s.rt, s.c.id)).toMatchObject({ kind: "scheduled", step: 1, channel: "email" });

    at(4, 2);
    expect(await followUpsTick(s.rt)).toBe(1);
    // The clock runs every minute: nothing is asked for twice.
    expect(await followUpsTick(s.rt)).toBe(0);
    await s.settle();
    const [a, b] = await step(1);
    expect(a?.status).toBe("pending");
    expect(b?.status).toBe("pending");
    expect(s.mail.sent).toHaveLength(1);
    expect((await approvalQueue(db)).map((q) => q.step)).toEqual([1, 1]);

    // Day 4 is a Sunday: approved now, it leaves on Monday.
    const ok = await approveDraft(s.rt, a?.id as string, null);
    expect(ok).toMatchObject({ ok: true });
    await s.settle();
    at(5);
    await s.settle();
    at(5, 1);
    await s.settle();
    expect(s.mail.sent).toHaveLength(2);
    const [one, two] = s.mail.sent;
    expect(two?.subject).toBe(`Re: ${one?.subject}`);
    expect(one?.references ?? []).toEqual([]);
    // The id the mail server gave the first one.
    expect(two?.references).toEqual(["fake-1"]);
    expect(await leadFollowUp(s.rt, s.c.id)).toMatchObject({ kind: "scheduled", step: 2 });
  });

  it("stops after the last step", async () => {
    const s = await contacted();
    for (const [day, n] of [
      [5, 1],
      [12, 2],
    ] as const) {
      at(day);
      expect(await followUpsTick(s.rt)).toBe(1);
      await s.settle();
      const [d] = await step(n);
      expect(await approveDraft(s.rt, d?.id as string, null)).toMatchObject({ ok: true });
      await s.settle();
      at(day, 1);
      await s.settle();
    }
    expect(s.mail.sent).toHaveLength(3);
    at(40);
    expect(await followUpsTick(s.rt)).toBe(0);
    expect(await leadFollowUp(s.rt, s.c.id)).toMatchObject({ kind: "ended" });
  });

  it("writes a new version of a follow-up as a follow-up", async () => {
    const s = await contacted();
    at(4, 2);
    await followUpsTick(s.rt);
    await s.settle();
    const [d] = await step(1);
    await regenerateDraft(s.rt, d?.id as string, "mais curto");
    await s.settle();
    expect((await step(1)).filter((x) => x.status === "pending")).toHaveLength(2);
    expect((await step(0)).filter((x) => x.status === "pending")).toHaveLength(0);
  });

  it("does not draft for a lead that answered, and withdraws what was waiting", async () => {
    const s = await contacted();
    at(4, 2);
    await followUpsTick(s.rt);
    await s.settle();
    await actOnMessage(s.rt, s.msg.id, "replied");
    expect((await approvalQueue(db)).length).toBe(0);
    at(12);
    expect(await followUpsTick(s.rt)).toBe(0);
  });

  it("shows the plan on the lead and the step in the queue", async () => {
    const s = await contacted();
    const { settings } = s.rt;
    const app = createApp(settings, async () => ({ db, settings }), testIo());
    const page = async (path: string) => {
      const res = await app.request(path, {
        headers: { Authorization: `Basic ${btoa("diego:correct-horse-battery")}` },
      });
      expect(res.status).toBe(200);
      return res.text();
    };
    expect(await page(`/leads/${s.c.id}?tab=drafts`)).toContain("follow-up 1 (Email) will be drafted for your review");
    at(4, 2);
    await followUpsTick(s.rt);
    await s.settle();
    const queue = await page("/approvals");
    expect(queue).toContain(", follow-up 1");
    expect(queue).toContain("What they already got (1 message)");
    // This app has no mailbox connected.
    expect(queue).toContain("for an answer first");
  });
});

describe("mailbox", () => {
  const refs = (id: string) => ({ "in-reply-to": `<${id}@mail.studio.test>` });

  it("marks a reply, tells the operator and stops the sequence", async () => {
    const s = await contacted(TELEGRAM);
    s.box.put({ from: "ana@gmail.test", headers: refs(s.msg.id) });
    at(1);
    await mailboxTick(s.rt);
    expect(await stageOf(s.c.id)).toBe("replied");
    const [notice] = await db.select().from(jobs).where(eq(jobs.kind, "notify"));
    expect(notice?.payload).toMatchObject({ event: "new_reply", companyId: s.c.id });
    // Neither the text nor the address is kept anywhere.
    expect(JSON.stringify(await db.select().from(jobs))).not.toContain("ligar amanhã");
    at(5);
    expect(await followUpsTick(s.rt)).toBe(0);
  });

  it("finds the lead by the address when the answer quotes nothing", async () => {
    const s = await contacted();
    s.box.put({});
    at(1);
    await mailboxTick(s.rt);
    expect(await stageOf(s.c.id)).toBe("replied");
  });

  it("opts out a lead that asks to stop, for good, and both addresses", async () => {
    const s = await contacted(TELEGRAM);
    s.box.put({ from: "ana@gmail.test", headers: refs(s.msg.id), text: "Por favor, não me envie mais e-mails." });
    at(1);
    await mailboxTick(s.rt);
    expect(await stageOf(s.c.id)).toBe("opted_out");
    expect(await db.select().from(suppressions).where(eq(suppressions.kind, "email"))).toHaveLength(2);
    expect(await db.select().from(jobs).where(eq(jobs.kind, "notify"))).toHaveLength(0);
  });

  it("asks the operator when a message might be a request to stop", async () => {
    const s = await contacted();
    s.box.put({ headers: refs(s.msg.id), text: "Não tenho interesse, obrigado." });
    at(1);
    await mailboxTick(s.rt);
    expect(await stageOf(s.c.id)).not.toBe("contacted");
  });

  it("marks a hard bounce, and ignores auto-replies, delays and other mail", async () => {
    const s = await contacted();
    s.box.put({ headers: { ...refs(s.msg.id), "auto-submitted": "auto-replied" }, text: "Estou de férias" });
    s.box.put({ from: "news@other.test", text: "Promoção!" });
    const report = (action: string, status: string) =>
      `Final-Recipient: rfc822; ${EMAIL}\nAction: ${action}\nStatus: ${status}\n\nMessage-ID: <${s.msg.id}@mail.studio.test>\n`;
    const dsn = { "content-type": "multipart/report; report-type=delivery-status" };
    s.box.put({ from: "mailer-daemon@mx.test", subject: "Delayed", headers: dsn, source: report("delayed", "4.4.1") });
    at(0, 2);
    await mailboxTick(s.rt);
    expect(await stageOf(s.c.id)).toBe("contacted");
    s.box.put({ from: "mailer-daemon@mx.test", subject: "Failed", headers: dsn, source: report("failed", "5.1.1") });
    at(0, 3);
    await mailboxTick(s.rt);
    expect((await db.select().from(messages))[0]?.status).toBe("bounced");
    at(5);
    expect(await followUpsTick(s.rt)).toBe(0);
  });

  it("reads each few minutes, keeps its place, and changes nothing when read twice", async () => {
    const s = await contacted();
    s.box.put({ headers: refs(s.msg.id) });
    await mailboxTick(s.rt);
    await mailboxTick(s.rt);
    expect(s.box.state.reads).toBe(1);
    const events = await countRows(db, "stage_events");
    // Same message again, as after a crash before the cursor was saved.
    at(0, 2);
    s.box.put({ headers: refs(s.msg.id) });
    await mailboxTick(s.rt);
    expect(await countRows(db, "stage_events")).toBe(events);
    expect((await mailboxState(s.rt))?.cursor).toEqual({ uidValidity: "1", lastUid: 2 });
  });

  it("warns after three failures in a row, without the server's words", async () => {
    const s = await contacted(TELEGRAM);
    s.box.state.fail = true;
    for (let i = 2; i < 6; i++) {
      at(0, i);
      await mailboxTick(s.rt);
    }
    const state = await mailboxState(s.rt);
    expect(state).toMatchObject({ failures: 4, lastError: "ETIMEDOUT" });
    expect(JSON.stringify(state)).not.toContain("secret@");
    expect(await db.select().from(jobs).where(eq(jobs.kind, "notify"))).toHaveLength(1);
  });

  it("unfolds headers", () => {
    expect(parseHeaders("References: <a@x>\r\n <b@x>\r\nAuto-Submitted: no\r\n")).toEqual({
      references: "<a@x> <b@x>",
      "auto-submitted": "no",
    });
  });
});

describe("daily digest", () => {
  it("goes out once a day, at 8:00 in São Paulo, with counts and names", async () => {
    const s = await contacted(TELEGRAM);
    const digests = () => db.select().from(jobs).where(eq(jobs.kind, "notify"));
    db.select().from(jobs).where(eq(jobs.kind, "notify"));
    vi.setSystemTime(new Date("2026-12-24T10:59:00Z"));
    await digestTick(s.rt);
    expect(await digests()).toHaveLength(0);
    vi.setSystemTime(new Date("2026-12-24T11:00:00Z"));
    await digestTick(s.rt);
    await digestTick(s.rt);
    expect(await digests()).toHaveLength(1);
    vi.setSystemTime(new Date("2026-12-24T16:00:00Z"));
    await digestTick(s.rt);
    expect(await digests()).toHaveLength(1);
    vi.setSystemTime(new Date("2026-12-24T11:00:00Z"));
    const text = (await digestLines(s.rt)).join("\n");
    expect(text).toContain("Novos leads A: 1: Clínica Sorriso");
    expect(text).not.toContain(EMAIL);
  });

  it("a part of the clock that fails does not stop the others", async () => {
    const s = await contacted(TELEGRAM);
    vi.setSystemTime(new Date("2026-12-24T11:00:00Z"));
    s.box.state.fail = true;
    await minuteTick(s.rt);
    expect((await db.select().from(jobs).where(eq(jobs.kind, "notify"))).map((j) => j.payload)).toContainEqual(
      expect.objectContaining({ event: "daily_digest" }),
    );
  });
});
