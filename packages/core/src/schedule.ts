import type { AppConfig } from "./config.ts";

/**
 * São Paulo wall-clock helpers. Brazil has had no daylight saving time since
 * 2019, so the zone is a fixed UTC-3.
 */
const OFFSET_MS = -3 * 3_600_000;
const DAY_MS = 86_400_000;

/** UTC instant at which the São Paulo day containing `now` began. */
export function startOfDaySP(now: Date): Date {
  const local = now.getTime() + OFFSET_MS;
  return new Date(Math.floor(local / DAY_MS) * DAY_MS - OFFSET_MS);
}

/** "2026-12-25" of the São Paulo day. Its midnight is 03:00 UTC of the same date. */
export const dayKeySP = (at: Date) => startOfDaySP(at).toISOString().slice(0, 10);

/** Monday 00:00 of the São Paulo week containing `now`. */
export function startOfWeekSP(now: Date): Date {
  const day = startOfDaySP(now);
  return new Date(day.getTime() - ((day.getUTCDay() + 6) % 7) * DAY_MS);
}

export const nextDaySP = (now: Date) => new Date(startOfDaySP(now).getTime() + DAY_MS);

export interface SendState {
  /** Emails already claimed (sending, sent or bounced) in the current São Paulo day. */
  sentToday: number;
  lastSentAt: Date | null;
}

/**
 * The earliest moment the next email may leave: `now` itself when every rule
 * allows it, otherwise the next allowed instant. The caller defers to it and
 * asks again, because the cap and gap may have changed by then.
 */
export function nextSendTime(now: Date, state: SendState, cfg: AppConfig["email"]): Date {
  let at = now.getTime();
  if (state.lastSentAt) at = Math.max(at, state.lastSentAt.getTime() + cfg.minGapMinutes * 60_000);
  if (state.sentToday >= cfg.dailyCap) at = Math.max(at, nextDaySP(now).getTime());
  for (let i = 0; i < 8; i++) {
    const day = startOfDaySP(new Date(at)).getTime();
    const weekday = new Date(day).getUTCDay(); // local midnight is 03:00 UTC of the same date
    const open = day + cfg.startHour * 3_600_000;
    const close = day + cfg.endHour * 3_600_000;
    const closedDay = cfg.weekdaysOnly && (weekday === 0 || weekday === 6);
    if (!closedDay && at < close) return new Date(Math.max(at, open));
    at = day + DAY_MS;
  }
  return new Date(at);
}
