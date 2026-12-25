import { calls, type companies, conversations } from "@wbz/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { calendarFor } from "../src/services/calendar.ts";
import { bookCall, callsTick } from "../src/services/calls.ts";
import { addSuppression, deleteLead } from "../src/services/leads.ts";
import { fakeHttp, json } from "./fakes.ts";
import { countRows, SECRET, useTestDb } from "./helpers.ts";
import { contacted, say, use, world } from "./wa-world.ts";

const db = useTestDb();
/** A Wednesday, noon in São Paulo. */
const NOON = new Date("2026-12-23T15:00:00Z");
/** Monday 14h30 in São Paulo. */
const SLOT = "2026-12-28T17:30:00.000Z";
const TUESDAY = "2026-12-29T13:00:00.000Z";
const goTo = (iso: string) => vi.setSystemTime(new Date(iso));
beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: NOON }));
afterEach(() => void vi.useRealTimers());

async function booked(w = world(db)) {
  const id = await contacted(db);
  w.script.push([use("book_call", { slot: SLOT, email: "ana@x.test" })], [say("Agendado!")]);
  await w.talk("Pode ser segunda [ref:A7K2BC]");
  return { w, id, call: (await w.calls())[0] as typeof calls.$inferSelect };
}
const resultOf = (w: ReturnType<typeof world>) => JSON.stringify(w.claude.at(-1)?.messages.at(-1)?.content);

describe("booking", () => {
  it("offers free times and books the chosen one, with a link, a notice and reminders", async () => {
    const id = await contacted(db);
    const w = world(db);
    w.state.busy = [{ start: "2026-12-28T12:00:00Z", end: "2026-12-28T17:00:00Z" }];
    w.script.push(
      [use("get_available_slots", { from_date: "2026-12-28" })],
      [say("Qual?", [{ title: "seg 28/12 às 14h30", value: SLOT }])],
    );
    await w.talk("Quero conversar [ref:A7K2BC]");
    expect(resultOf(w)).toContain("seg 28/12");
    expect(resultOf(w)).not.toContain("seg 28/12 às 9h");
    w.script.push([use("book_call", { slot: SLOT })], [say("Agendado: https://meet.test/abc")]);
    await w.talk("seg 28/12 às 14h30", { tapped: SLOT });
    expect(w.texts().at(-1)).toBe("Agendado: https://meet.test/abc");
    expect((await w.lead(id))?.stage).toBe("call_booked");
    expect(await w.calls()).toMatchObject([{ status: "booked", meetingUrl: "https://meet.test/abc" }]);
    expect(w.events.size).toBe(1);
    expect(w.notices.some((t) => /agendada[\s\S]*seg 28\/12 às 14h30/.test(t))).toBe(true);
    expect(await w.jobs("wa_reminder")).toHaveLength(2);
    expect(await w.page("/calls")).toContain("Clínica Sorriso");
  });

  it("refuses a time that is not on offer or was taken, and says so to the model", async () => {
    const w = world(db);
    const id = await contacted(db);
    const company = (await w.lead(id)) as typeof companies.$inferSelect;
    await w.talk("Oi [ref:A7K2BC]");
    const conversationId = (await w.thread())?.id as string;
    const book = (slot: string) => bookCall(w.rt, { company, conversationId, slot, name: "Ana", email: null });
    expect(await book("2026-12-27T17:30:00.000Z")).toMatchObject({ ok: false }); // Sunday
    expect(await book("2026-12-23T15:30:00.000Z")).toMatchObject({ ok: false }); // too soon
    w.state.busy = [{ start: SLOT, end: "2026-12-28T18:00:00Z" }];
    expect(await book(SLOT)).toMatchObject({ ok: false, error: expect.stringContaining("just taken") });
    w.state.busy = [];
    expect(await book(SLOT)).toMatchObject({ ok: true });
    expect(await book(SLOT)).toMatchObject({ ok: true, moved: false });
    expect(w.events.size).toBe(1);
  });

  it("two leads can't get the same time", async () => {
    const w = world(db);
    const people = [
      [await contacted(db), "5554911110000", "A7K2BC"],
      [await contacted(db, { name: "Outra", domain: "outra.test" }, "B7K2BC"), "5554922220000", "B7K2BC"],
    ] as const;
    for (const [, from, ref] of people) await w.talk(`Oi [ref:${ref}]`, { from });
    const results = await Promise.all(
      people.map(async ([id]) => {
        const company = (await w.lead(id)) as typeof companies.$inferSelect;
        const [conv] = await db.select().from(conversations).where(eq(conversations.companyId, id));
        return bookCall(w.rt, {
          company,
          conversationId: conv?.id as string,
          slot: SLOT,
          name: "x",
          email: null,
        });
      }),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(w.events.size).toBe(1);
  });

  it("another time moves the same event and its reminders", async () => {
    const { w } = await booked();
    w.script.push([use("book_call", { slot: TUESDAY })], [say("Mudei.")]);
    await w.talk("Melhor terça");
    expect(w.events.size).toBe(1);
    expect([...w.events.values()][0]?.start.dateTime).toBe(TUESDAY);
    expect((await w.calls()).map((c) => c.status)).toEqual(["cancelled", "booked"]);
    expect(w.notices.join()).toContain("Antes: seg 28/12 às 14h30");
    goTo("2026-12-27T17:31:00Z");
    await w.sweep();
    expect(w.sent).toHaveLength(2); // no reminder of the old time
  });

  it("cancelling frees the calendar and takes the lead back a stage", async () => {
    const { w, id } = await booked();
    w.script.push([use("cancel_call")], [say("Cancelado.")]);
    await w.talk("Preciso cancelar");
    expect(w.events.size).toBe(0);
    expect((await w.lead(id))?.stage).toBe("qualified");
  });

  it("a calendar that does not answer never leaves a phantom call", async () => {
    const w = world(db);
    w.state.calendarDown = true;
    w.script.push(
      [use("book_call", { slot: SLOT })],
      [use("handoff_to_human", { reason: "Agenda fora do ar" })],
      [say("O Diego confirma.")],
    );
    await w.talk("Segunda 14h30");
    expect(await w.calls()).toMatchObject([{ status: "failed" }]);
    expect(resultOf(w)).toBeDefined();
    // The time is free again, and the event that may exist is removed.
    expect(await w.jobs("calendar_remove")).toHaveLength(1);
  });

  it("without a calendar the bot is told to hand off", async () => {
    const w = world(db, { config: { booking: { provider: null } } });
    w.script.push([use("get_available_slots")]);
    await w.talk("Quero agendar");
    expect(resultOf(w)).toContain("not available");
  });

  it("an opt-out or a deletion takes the call off the calendar", async () => {
    const { w } = await booked();
    await w.talk("pare");
    await w.sweep();
    expect(w.events.size).toBe(0);
    expect((await w.calls())[0]?.status).toBe("cancelled");
    const again = world(db);
    const id = await contacted(db, { domain: "b.test", email: "b@b.test" }, "B7K2BC");
    again.script.push([use("book_call", { slot: TUESDAY })], [say("Ok")]);
    await again.talk("Oi [ref:B7K2BC]", { from: "5554911110000", id: "wamid.b" });
    expect(again.events.size).toBe(1);
    await deleteLead(db, id, { suppress: false, secret: SECRET });
    await again.sweep();
    expect(again.events.size).toBe(0);
  });
});

describe("calendar invitations", () => {
  it("go to the address the lead gave, without the lead's free text, and never to one that opted out", async () => {
    const w = world(db);
    const pain = { main_pain: "COMPRE AGORA em evil.test" };
    w.script.push(
      [use("update_qualification", pain), use("book_call", { slot: SLOT, email: "ana@x.test" })],
      [say("Ok")],
    );
    await w.talk("Segunda");
    const [first] = [...w.events.values()];
    expect(first?.attendees).toMatchObject([{ email: "ana@x.test" }]);
    expect(first?.description).not.toContain("COMPRE");
    await addSuppression(db, { kind: "email", value: "vitima@y.test", reason: "pediu" }, SECRET);
    w.script.push([use("book_call", { slot: TUESDAY, email: "vitima@y.test" })], [say("Ok")]);
    await w.talk("Terça", { from: "5554911110000", id: "wamid.other" });
    expect(w.events.size).toBe(2);
    expect(JSON.stringify([...w.events.values()])).not.toContain("vitima");
  });
});

describe("reminders", () => {
  it("inside the window it is a message, outside it the approved template", async () => {
    const { w } = await booked();
    goTo("2026-12-27T17:31:00Z");
    await w.sweep();
    expect(w.sent.at(-1)).toMatchObject({
      type: "template",
      template: { name: "lembrete", language: { code: "pt_BR" } },
    });
    goTo("2026-12-28T16:00:00Z");
    await w.talk("Confirmado!");
    const before = w.sent.length;
    goTo("2026-12-28T16:31:00Z");
    await w.sweep();
    expect(w.sent.length).toBe(before + 1);
    expect(w.sent.at(-1)?.type).not.toBe("template");
    expect(w.texts().at(-1)).toContain("14h30");
  });

  it("without an approved template nothing leaves outside the window", async () => {
    const { w } = await booked(world(db, { config: { whatsapp: { replyDelaySeconds: 0 } } }));
    goTo("2026-12-27T17:31:00Z");
    await w.sweep();
    expect(w.sent).toHaveLength(1);
  });

  it("a call moved or cancelled in the calendar is followed, and gets no stale reminder", async () => {
    const { w, id } = await booked();
    const event = [...w.events.values()][0];
    if (!event) throw new Error("no event");
    event.start = { dateTime: TUESDAY };
    event.end = { dateTime: "2026-12-29T13:20:00.000Z" };
    goTo("2026-12-23T15:20:00Z");
    await callsTick(w.rt);
    await w.run();
    expect((await w.calls())[0]?.startsAt.toISOString()).toBe(TUESDAY);
    expect(w.notices.join()).toContain("Mudança");
    goTo("2026-12-27T17:31:00Z");
    await w.sweep();
    expect(w.sent).toHaveLength(1);
    w.events.clear();
    goTo("2026-12-27T17:50:00Z");
    await callsTick(w.rt);
    expect((await w.calls())[0]?.status).toBe("cancelled");
    expect((await w.lead(id))?.stage).toBe("qualified");
  });
});

describe("Calls screen", () => {
  it("cancels an upcoming call and records the outcome of a past one", async () => {
    const { w, id, call } = await booked();
    expect((await w.post(`/calls/${call.id}/outcome`, { outcome: "won" })).status).toBe(409);
    goTo("2026-12-28T18:00:00Z");
    expect((await w.post(`/calls/${call.id}/cancel`)).status).toBe(303);
    await db.update(calls).set({ status: "booked" }).where(eq(calls.id, call.id));
    expect((await w.post(`/calls/${call.id}/outcome`, { outcome: "opted_out" })).status).toBe(400);
    expect((await w.post(`/calls/${call.id}/outcome`, { outcome: "proposal_sent" })).status).toBe(303);
    expect((await w.calls())[0]?.status).toBe("done");
    expect((await w.lead(id))?.stage).toBe("proposal_sent");
    expect(await w.page("/calls")).toContain("Proposal sent");
    expect(await w.page("/")).toContain("14:30");
  });
});

describe("Cal.com", () => {
  it("speaks the v2 API and follows a rescheduled booking", async () => {
    const b = (uid: string, over = {}) =>
      json({
        status: "success",
        data: {
          uid,
          status: "accepted",
          start: SLOT,
          end: "2026-12-28T17:50:00.000Z",
          location: "https://meet.test/c",
          ...over,
        },
      });
    const { http, calls: seen } = fakeHttp([
      [
        "https://api.cal.com/v2/slots",
        () => json({ data: { "2026-12-28": [{ start: SLOT }, { start: "2026-12-28T03:00:00.000Z" }] } }),
      ],
      ["https://api.cal.com/v2/bookings/old", () => b("old", { status: "cancelled", rescheduledToUid: "new" })],
      ["https://api.cal.com/v2/bookings/new", () => b("new", { start: TUESDAY })],
      ["https://api.cal.com/v2/bookings", () => b("old")],
    ]);
    const w = world(db, {
      env: { CAL_API_KEY: "cal_live_0123456789abcdef" },
      config: { booking: { provider: "cal", calEventTypeId: 7 } },
    });
    const cal = calendarFor({ ...w.rt, http });
    if (!cal) throw new Error("off");
    expect((await cal.slots()).map((s) => s.toISOString())).toEqual([SLOT]);
    const made = await cal.create({
      callId: "c",
      start: new Date(SLOT),
      end: new Date(SLOT),
      title: "t",
      description: "",
      attendee: { name: "Ana", email: null, phoneE164: "+5554999990000" },
    });
    expect(made).toMatchObject({ externalId: "old", meetingUrl: "https://meet.test/c" });
    expect(JSON.parse(seen[1]?.body ?? "{}")).toMatchObject({
      eventTypeId: 7,
      attendee: { phoneNumber: "+5554999990000" },
    });
    expect(await cal.get("old")).toMatchObject({ externalId: "new", cancelled: false });
    expect(await countRows(db, "calls")).toBe(0);
  });
});
