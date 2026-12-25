import {
  type CallStatus,
  normalizeEmail,
  pickSlots,
  type SlotRange,
  type Stage,
  slotAllowed,
  slotLabel,
  type WaContent,
} from "@wbz/core";
import { calls, companies, conversations, type DbOrTx, qualifications, stageEvents, type Tx } from "@wbz/db";
import { and, asc, desc, eq, gt, inArray, isNull, lt, or } from "drizzle-orm";
import { logError } from "../lib/log.ts";
import { logAction } from "./audit-log.ts";
import {
  bookingBlockers,
  type Calendar,
  CalendarError,
  type CalendarEvent,
  calendarFor,
  googleEventId,
  queueCalendarRemoval,
} from "./calendar.ts";
import { dispatch, enqueue } from "./jobs.ts";
import { queueNotice } from "./notify.ts";
import type { Runtime } from "./runtime.ts";
import { onSuppressionList } from "./suppression.ts";
import { queueWaMessage } from "./wa-outbox.ts";

export type CallRow = typeof calls.$inferSelect;
type Company = typeof companies.$inferSelect;

const MIN = 60_000;
/** A hold older than this belongs to a run that died. */
const STALE_HOLD_MS = 10 * MIN;

/** The next call this lead has, if any. */
export async function nextCall(db: DbOrTx, companyId: string, now: Date): Promise<CallRow | null> {
  const [row] = await db
    .select()
    .from(calls)
    .where(and(eq(calls.companyId, companyId), eq(calls.status, "booked"), gt(calls.endsAt, now)))
    .orderBy(asc(calls.startsAt))
    .limit(1);
  return row ?? null;
}

/** Move the lead, unless it is already past that point. */
async function moveStage(tx: Tx, companyId: string, from: readonly Stage[], to: Stage, note: string) {
  const [c] = await tx.select({ stage: companies.stage }).from(companies).where(eq(companies.id, companyId));
  if (!c || !from.includes(c.stage)) return;
  await tx.update(companies).set({ stage: to }).where(eq(companies.id, companyId));
  await tx.insert(stageEvents).values({ companyId, fromStage: c.stage, toStage: to, actor: "system", note });
}

export interface Slot {
  slot: string;
  label: string;
}

/** A few free times to offer. Null when booking is not configured. */
export async function availableSlots(rt: Runtime, range: SlotRange): Promise<Slot[] | null> {
  const cal = bookingBlockers(rt).length ? null : calendarFor(rt);
  if (!cal) return null;
  return pickSlots(await cal.slots(), range).map((s) => ({ slot: s.toISOString(), label: slotLabel(s) }));
}

export type BookResult = { ok: true; call: CallRow; moved: boolean } | { ok: false; error: string };

/**
 * Book a call, or move the lead's upcoming one. The time is held in our table
 * first (unique per start), then checked against the calendar, then created
 * there. Safe to repeat: the same time for the same lead returns the first booking.
 */
export async function bookCall(
  rt: Runtime,
  input: { company: Company; conversationId: string; slot: string; name: string; email: string | null },
): Promise<BookResult> {
  const cfg = rt.settings.config.booking;
  const cal = bookingBlockers(rt).length ? null : calendarFor(rt);
  if (!cal) return { ok: false, error: "Booking is not configured. Hand off to the operator." };
  const now = rt.now();
  const start = new Date(input.slot);
  if (Number.isNaN(start.getTime()) || !slotAllowed(start, now, cfg)) {
    return { ok: false, error: "This is not one of the times on offer. Call get_available_slots." };
  }
  const { company, conversationId } = input;
  // The calendar emails an invitation, so an address on the opt-out list is left out.
  const secret = rt.settings.env.SUPPRESSION_SECRET;
  const value = normalizeEmail(input.email);
  const email = value && !(await onSuppressionList(rt.db, [{ kind: "email", value }], secret)) ? value : null;
  const current = await nextCall(rt.db, company.id, now);
  if (current?.startsAt.getTime() === start.getTime()) return { ok: true, call: current, moved: false };

  const end = new Date(start.getTime() + cfg.durationMinutes * MIN);
  const [hold] = await rt.db
    .insert(calls)
    .values({
      companyId: company.id,
      conversationId,
      provider: cal.provider,
      status: "pending",
      startsAt: start,
      endsAt: end,
    })
    .onConflictDoNothing()
    .returning();
  const taken = { ok: false as const, error: "This time was just taken. Call get_available_slots and offer others." };
  if (!hold) return taken;

  let event: CalendarEvent;
  // A call booked with another provider can't be moved by this one.
  const movable = current?.externalId && current.provider === cal.provider ? current.externalId : null;
  try {
    const free = await cal.slots();
    if (!free.some((s) => s.getTime() === start.getTime())) {
      await rt.db.update(calls).set({ status: "failed", note: "The time was taken" }).where(eq(calls.id, hold.id));
      return taken;
    }
    event = movable
      ? await cal.move(movable, start, end)
      : await cal.create({
          callId: hold.id,
          start,
          end,
          title: `${company.name} · ${rt.settings.config.brand.name}`,
          // Whoever chats chooses the address, so their own words don't go in a mail we cause.
          description: await describeCall(rt, company, email !== null),
          attendee: { name: input.name, email, phoneE164: await phoneOf(rt.db, conversationId) },
        });
  } catch (err) {
    await failHold(rt, hold, err, movable !== null);
    throw err;
  }

  const result = await rt.db.transaction(async (tx) => {
    const jobIds: (string | null)[] = [];
    await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, company.id)).for("update");
    const [call] = await tx
      .update(calls)
      .set({
        status: "booked",
        externalId: event.externalId,
        endsAt: event.end,
        meetingUrl: event.meetingUrl ?? current?.meetingUrl ?? null,
        manageUrl: event.manageUrl,
        syncedAt: now,
      })
      .where(and(eq(calls.id, hold.id), eq(calls.status, "pending")))
      .returning();
    if (!call) {
      // Opted out or deleted while the calendar answered.
      jobIds.push(await queueCalendarRemoval(tx, cal.provider, event.externalId));
      return { call: null, jobIds };
    }
    if (current) {
      await tx
        .update(calls)
        .set({ status: "cancelled", note: `Moved to ${slotLabel(start)}` })
        .where(eq(calls.id, current.id));
      if (!movable && current.externalId) {
        jobIds.push(await queueCalendarRemoval(tx, current.provider, current.externalId));
      }
    }
    await moveStage(tx, company.id, ["replied", "qualified"], "call_booked", `call on ${slotLabel(start)}`);
    await scheduleReminders(tx, rt, call);
    jobIds.push(
      await queueNotice(tx, rt, current ? "call_changed" : "call_booked", call.id, {
        companyId: company.id,
        conversationId,
        callId: call.id,
        ...(current ? { detail: `Antes: ${slotLabel(current.startsAt)}` } : {}),
      }),
    );
    await logAction(tx, "call.booked", { type: "call", id: call.id }, { moved: Boolean(current) }, "system");
    return { call, jobIds };
  });
  await dispatch(rt.queue, result.jobIds, { urgent: true });
  if (!result.call) return { ok: false, error: "The conversation was closed." };
  return { ok: true, call: result.call, moved: Boolean(current) };
}

/** Free the held time. If the calendar may have created the event anyway, remove it. */
async function failHold(rt: Runtime, hold: CallRow, err: unknown, moving: boolean) {
  const note = err instanceof Error ? err.message.slice(0, 300) : "Unknown error";
  const jobId = await rt.db.transaction(async (tx) => {
    await tx.update(calls).set({ status: "failed", note }).where(eq(calls.id, hold.id));
    const uncertain = !(err instanceof CalendarError) || err.uncertain;
    return uncertain && !moving && hold.provider === "google"
      ? queueCalendarRemoval(tx, "google", googleEventId(hold.id))
      : null;
  });
  await dispatch(rt.queue, [jobId]);
}

async function phoneOf(db: DbOrTx, conversationId: string) {
  const [c] = await db
    .select({ phone: conversations.phoneE164 })
    .from(conversations)
    .where(eq(conversations.id, conversationId));
  return c?.phone ?? null;
}

async function describeCall(rt: Runtime, company: Company, invited: boolean): Promise<string> {
  const [q] = await rt.db.select().from(qualifications).where(eq(qualifications.companyId, company.id));
  const base = rt.settings.env.PUBLIC_BASE_URL;
  // A guest reads this too. The link needs the operator's login.
  return [!invited && q?.mainPain && `Assunto: ${q.mainPain}`, base && `${base}/leads/${company.id}`]
    .filter(Boolean)
    .join("\n");
}

export type CancelResult = { ok: true } | { ok: false; error: string };

/** Cancel an upcoming call here and in the calendar. */
export async function cancelCall(rt: Runtime, callId: string, actor: "user" | "system"): Promise<CancelResult> {
  const result = await rt.db.transaction(async (tx): Promise<CancelResult & { jobIds?: (string | null)[] }> => {
    const [call] = await tx.select().from(calls).where(eq(calls.id, callId)).for("update");
    if (call?.status !== "booked") return { ok: false, error: "This call is not booked." };
    await tx.update(calls).set({ status: "cancelled" }).where(eq(calls.id, callId));
    await afterCancel(tx, call);
    await logAction(tx, "call.cancelled", { type: "call", id: callId }, {}, actor);
    const jobIds = [
      call.externalId ? await queueCalendarRemoval(tx, call.provider, call.externalId) : null,
      actor === "system"
        ? await queueNotice(tx, rt, "call_changed", `cancel:${callId}`, {
            companyId: call.companyId,
            ...(call.conversationId ? { conversationId: call.conversationId } : {}),
            callId,
            detail: "Cancelada pelo lead",
          })
        : null,
    ];
    return { ok: true, jobIds };
  });
  if (result.ok) await dispatch(rt.queue, result.jobIds ?? []);
  return result;
}

const afterCancel = (tx: Tx, call: CallRow) =>
  moveStage(tx, call.companyId, ["call_booked"], "qualified", `call on ${slotLabel(call.startsAt)} cancelled`);

/** Job: take an event off the calendar. The lead may already be gone here. */
export async function runCalendarRemove(rt: Runtime, payload: Record<string, unknown>) {
  const provider = payload.provider as CallRow["provider"];
  const cal = calendarFor(rt, provider);
  if (!cal) throw new Error(`The ${provider} calendar is not configured, so its event was not removed`);
  await cal.remove(String(payload.externalId));
}

// ---- Reminders ---------------------------------------------------------------

export async function scheduleReminders(tx: DbOrTx, rt: Pick<Runtime, "settings" | "now">, call: CallRow) {
  const now = rt.now().getTime();
  for (const hours of rt.settings.config.booking.reminderHours) {
    const at = call.startsAt.getTime() - hours * 60 * MIN;
    // Booked too close to this reminder: the confirmation is still fresh.
    if (at < now + 30 * MIN) continue;
    // Not dispatched: it is hours away, and the sweep picks it up when it is due.
    await enqueue(tx, null, {
      kind: "wa_reminder",
      key: `wa_reminder:${call.id}:${hours}:${call.startsAt.getTime()}`,
      payload: { callId: call.id, startsAt: call.startsAt.toISOString() },
      delaySeconds: (at - now) / 1000,
      maxAttempts: 4,
    });
  }
}

/**
 * Job: remind the lead of a call it booked. Inside the 24h window it is a
 * normal message; outside it, the approved utility template or nothing.
 */
export async function runReminder(rt: Runtime, payload: Record<string, unknown>) {
  const id = String(payload.callId);
  const [before] = await rt.db.select().from(calls).where(eq(calls.id, id));
  if (before?.status !== "booked") return;
  // The operator may have moved it in the calendar a minute ago. A failure here is retried.
  const cal = calendarFor(rt, before.provider);
  const call = cal ? await syncCall(rt, cal, before) : before;
  if (call.status !== "booked" || call.startsAt.toISOString() !== payload.startsAt) return;
  if (call.startsAt.getTime() <= rt.now().getTime() || !call.conversationId) return;
  const conversationId = call.conversationId;

  const { config } = rt.settings;
  const when = `${slotLabel(call.startsAt)} (horário de Brasília)`;
  const link = call.meetingUrl ?? `${config.brand.operatorName} envia o link antes da conversa`;
  const text = `Oi! Passando para lembrar da nossa conversa: ${when}.\n${call.meetingUrl ? `Link: ${link}` : `${link}.`}`;
  const template = config.whatsapp.reminderTemplate;
  const content: WaContent = {
    type: "choices",
    text,
    choices: [
      { title: "Confirmado", value: "call:confirm" },
      { title: "Remarcar", value: "call:reschedule" },
    ],
  };
  const jobId = await rt.db.transaction((tx) =>
    queueWaMessage(tx, rt, conversationId, {
      author: "system",
      content,
      outsideWindow: template && {
        type: "template",
        text,
        name: template.name,
        language: template.language,
        params: [when, link],
        buttonPayload: "call:reschedule",
      },
    }),
  );
  await dispatch(rt.queue, [jobId], { urgent: true });
}

// ---- Following the calendar ----------------------------------------------------

/** Bring one call in line with the calendar. Returns it as it is now. */
async function syncCall(rt: Runtime, cal: Calendar, call: CallRow): Promise<CallRow> {
  if (!call.externalId) return call;
  const event = await cal.get(call.externalId);
  const now = rt.now();
  const result = await rt.db.transaction(async (tx) => {
    const [current] = await tx.select().from(calls).where(eq(calls.id, call.id)).for("update");
    // Changed here while the calendar answered: that change is newer.
    if (current?.status !== "booked" || current.startsAt.getTime() !== call.startsAt.getTime()) {
      return { row: current ?? { ...call, status: "cancelled" as const }, jobId: null };
    }
    const save = async (set: Partial<typeof calls.$inferInsert>) => {
      const [row] = await tx
        .update(calls)
        .set({ ...set, syncedAt: now })
        .where(eq(calls.id, call.id))
        .returning();
      return row ?? current;
    };
    const notice = (detail: string) =>
      queueNotice(tx, rt, "call_changed", `sync:${call.id}:${now.getTime()}`, {
        companyId: call.companyId,
        ...(call.conversationId ? { conversationId: call.conversationId } : {}),
        callId: call.id,
        detail,
      });
    if (!event || event.cancelled) {
      const row = await save({ status: "cancelled", note: "Cancelled in the calendar" });
      await afterCancel(tx, call);
      return { row, jobId: await notice("Cancelada na agenda. O lead ainda não foi avisado por aqui.") };
    }
    const same = event.start.getTime() === call.startsAt.getTime();
    const set = {
      externalId: event.externalId,
      endsAt: event.end,
      meetingUrl: event.meetingUrl ?? call.meetingUrl,
      manageUrl: event.manageUrl ?? call.manageUrl,
    };
    if (same) return { row: await save(set), jobId: null };
    const [clash] = await tx
      .select({ id: calls.id })
      .from(calls)
      .where(and(eq(calls.startsAt, event.start), inArray(calls.status, ["pending", "booked"])));
    if (clash) {
      // Two calls at one time: the operator put them there, and has to sort it out.
      return { row: await save({ note: "Moved in the calendar onto another call's time" }), jobId: null };
    }
    const row = await save({
      ...set,
      startsAt: event.start,
      note: `Moved in the calendar from ${slotLabel(call.startsAt)}`,
    });
    await scheduleReminders(tx, rt, row);
    return { row, jobId: await notice(`Antes: ${slotLabel(call.startsAt)}. O lead ainda não foi avisado por aqui.`) };
  });
  await dispatch(rt.queue, [result.jobId]);
  return result.row;
}

/** Every minute, from the cron. Never throws, so a calendar outage does not stop the other scheduled work. */
export async function callsTick(rt: Runtime) {
  try {
    const now = rt.now();
    const stale = await rt.db
      .update(calls)
      .set({ status: "failed", note: "Interrupted while booking" })
      .where(and(eq(calls.status, "pending"), lt(calls.createdAt, new Date(now.getTime() - STALE_HOLD_MS))))
      .returning();
    for (const s of stale) {
      if (s.provider === "google") await queueCalendarRemoval(rt.db, "google", googleEventId(s.id));
      await queueNotice(rt.db, rt, "problem", `hold:${s.id}`, {
        companyId: s.companyId,
        detail: `Um agendamento para ${slotLabel(s.startsAt)} foi interrompido. Confira a agenda.`,
      });
    }

    const before = new Date(now.getTime() - rt.settings.config.booking.syncMinutes * MIN);
    const due = await rt.db
      .select()
      .from(calls)
      .where(
        and(
          eq(calls.status, "booked"),
          gt(calls.startsAt, now),
          or(isNull(calls.syncedAt), lt(calls.syncedAt, before)),
        ),
      )
      .orderBy(asc(calls.startsAt))
      .limit(20);
    for (const call of due) {
      const cal = calendarFor(rt, call.provider);
      if (!cal) continue;
      try {
        await syncCall(rt, cal, call);
      } catch (err) {
        logError(err, { step: "call_sync", call: call.id });
      }
    }
  } catch (err) {
    logError(err, { step: "calls_tick" });
  }
}

// ---- Calls screen ----------------------------------------------------------------

export const CALL_OUTCOMES = ["done", "no_show"] as const satisfies readonly CallStatus[];

/** What happened in a call that already started. */
export async function setCallOutcome(
  rt: Runtime,
  callId: string,
  outcome: (typeof CALL_OUTCOMES)[number],
): Promise<CancelResult> {
  return rt.db.transaction(async (tx) => {
    const [call] = await tx
      .update(calls)
      .set({ status: outcome })
      .where(
        and(eq(calls.id, callId), inArray(calls.status, ["booked", ...CALL_OUTCOMES]), lt(calls.startsAt, rt.now())),
      )
      .returning();
    if (!call) return { ok: false, error: "Only a call that already started can get an outcome." };
    await logAction(tx, "call.outcome", { type: "call", id: callId }, { outcome });
    return { ok: true };
  });
}

export async function listCalls(db: DbOrTx, now: Date) {
  const row = { call: calls, companyName: companies.name, stage: companies.stage };
  const [upcoming, past] = await Promise.all([
    db
      .select(row)
      .from(calls)
      .innerJoin(companies, eq(companies.id, calls.companyId))
      .where(and(eq(calls.status, "booked"), gt(calls.endsAt, now)))
      .orderBy(asc(calls.startsAt))
      .limit(100),
    db
      .select(row)
      .from(calls)
      .innerJoin(companies, eq(companies.id, calls.companyId))
      .where(
        or(
          and(eq(calls.status, "booked"), lt(calls.endsAt, now)),
          inArray(calls.status, ["done", "no_show", "cancelled"]),
        ),
      )
      .orderBy(desc(calls.startsAt))
      .limit(100),
  ]);
  return { upcoming, past };
}
