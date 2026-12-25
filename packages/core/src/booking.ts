import type { AppConfig } from "./config.ts";
import { startOfDaySP } from "./schedule.ts";

/** Which call times can be offered. São Paulo wall-clock, like the sending window. */

export interface Interval {
  start: Date;
  end: Date;
}

const MIN = 60_000;
const DAY = 86_400_000;
const WEEKDAYS = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];

const local = (d: Date) => new Date(d.getTime() - 3 * 60 * MIN);
const two = (n: number) => String(n).padStart(2, "0");

/** "seg 28/12 às 14h30": 18 characters, so it fits a WhatsApp button. */
export function slotLabel(at: Date): string {
  const l = local(at);
  const time = `${l.getUTCHours()}h${l.getUTCMinutes() ? two(l.getUTCMinutes()) : ""}`;
  return `${WEEKDAYS[l.getUTCDay()]} ${two(l.getUTCDate())}/${two(l.getUTCMonth() + 1)} às ${time}`;
}

/** Is this start inside working days and hours, with enough notice, and not too far ahead? */
export function slotAllowed(start: Date, now: Date, cfg: AppConfig["booking"]): boolean {
  const t = start.getTime();
  if (t < now.getTime() + cfg.minNoticeHours * 60 * MIN) return false;
  if (t > startOfDaySP(now).getTime() + (cfg.horizonDays + 1) * DAY) return false;
  const day = startOfDaySP(start).getTime();
  if (!cfg.weekdays.includes(local(start).getUTCDay())) return false;
  return t >= day + cfg.startHour * 60 * MIN && t + cfg.durationMinutes * MIN <= day + cfg.endHour * 60 * MIN;
}

/** Free starts on the config's grid that don't touch a busy interval. */
export function openSlots(now: Date, busy: Interval[], cfg: AppConfig["booking"]): Date[] {
  const out: Date[] = [];
  const first = startOfDaySP(now).getTime();
  const buffer = cfg.bufferMinutes * MIN;
  for (let d = 0; d <= cfg.horizonDays; d++) {
    const open = first + d * DAY + cfg.startHour * 60 * MIN;
    const close = first + d * DAY + cfg.endHour * 60 * MIN;
    for (let t = open; t < close; t += cfg.stepMinutes * MIN) {
      const start = new Date(t);
      if (!slotAllowed(start, now, cfg)) continue;
      const end = t + cfg.durationMinutes * MIN;
      if (!busy.some((b) => t < b.end.getTime() + buffer && end > b.start.getTime() - buffer)) out.push(start);
    }
  }
  return out;
}

export interface SlotRange {
  /** YYYY-MM-DD, São Paulo */
  from_date?: string | undefined;
  period?: "morning" | "afternoon" | undefined;
}

/** A short, spread-out choice: a few times per day over several days, so the lead isn't given 60 options. */
export function pickSlots(slots: Date[], range: SlotRange, perDay = 3, max = 9): Date[] {
  const from = range.from_date ? Date.parse(`${range.from_date}T00:00:00-03:00`) : 0;
  const byDay = new Map<number, Date[]>();
  for (const s of slots) {
    if (s.getTime() < from) continue;
    const hour = local(s).getUTCHours();
    if (range.period === "morning" && hour >= 12) continue;
    if (range.period === "afternoon" && hour < 12) continue;
    const day = startOfDaySP(s).getTime();
    byDay.set(day, [...(byDay.get(day) ?? []), s]);
  }
  return [...byDay.values()]
    .flatMap((day) => {
      if (day.length <= perDay) return day;
      // First, last and evenly between.
      return Array.from({ length: perDay }, (_, i) => day[Math.round((i * (day.length - 1)) / (perDay - 1))] as Date);
    })
    .slice(0, max);
}
