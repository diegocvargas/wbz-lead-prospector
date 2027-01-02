import { dayKeySP, startOfDaySP } from "@wbz/core";
import { bookedCalls, outreachHistory, qualifiedDates, rates } from "./metrics.ts";
import type { Runtime } from "./runtime.ts";

const DAY = 86_400_000;
export const OVERVIEW_DAYS = ["7", "30", "90"] as const;
export type OverviewDays = (typeof OVERVIEW_DAYS)[number];
/** Points of the small line in each number's card. */
const SPARK = 7;

export interface Trend {
  value: number;
  /** The same number of days right before. Null for a rate with nothing to divide by. */
  before: number | null;
  spark: number[];
}

/** The charts on Today: the last N days against the N before them. Same definitions as Metrics (ADR-0015). */
export async function overviewReport(rt: Pick<Runtime, "db">, now: Date, days: number) {
  const [{ sent, events, leads }, booked] = await Promise.all([outreachHistory(rt.db), bookedCalls(rt.db)]);
  const start = startOfDaySP(now).getTime() - (days - 1) * DAY;
  const between = (from: number, to: number) => (d: Date | null) =>
    d !== null && d.getTime() >= from && d.getTime() < to;
  const inPeriod = between(start, Number.POSITIVE_INFINITY);
  const inBefore = between(start - days * DAY, start);
  const end = start + days * DAY;
  const slices = Array.from({ length: SPARK }, (_, i) =>
    between(start + ((end - start) * i) / SPARK, start + ((end - start) * (i + 1)) / SPARK),
  );

  const count = (dates: Date[]): Trend => ({
    value: dates.filter(inPeriod).length,
    before: dates.filter(inBefore).length,
    spark: slices.map((s) => dates.filter(s).length),
  });
  const rate = (within: (d: Date) => boolean) => {
    const group = leads.filter((l) => within(l.first.sentAt));
    return group.length ? group.filter((l) => l.rank >= 1).length / group.length : null;
  };

  const perDay = (dates: Date[]) => {
    const n = new Map<string, number>();
    for (const d of dates) n.set(dayKeySP(d), (n.get(dayKeySP(d)) ?? 0) + 1);
    return n;
  };
  const sentOn = perDay(sent.map((m) => m.sentAt));
  const repliedOn = perDay(leads.flatMap((l) => l.repliedAt ?? []));
  const cohort = leads.filter((l) => inPeriod(l.first.sentAt));
  return {
    days,
    /** False until the first message ever: there is nothing to draw. */
    started: sent.length > 0,
    contacted: count(leads.map((l) => l.first.sentAt)),
    replyRate: { value: rate(inPeriod) ?? 0, before: rate(inBefore), spark: slices.map((s) => rate(s) ?? 0) },
    qualified: count([...qualifiedDates(events).values()]),
    calls: count(booked.map((b) => b.at)),
    activity: Array.from({ length: days }, (_, i) => {
      const day = dayKeySP(new Date(start + i * DAY));
      return { day, sent: sentOn.get(day) ?? 0, replies: repliedOn.get(day) ?? 0 };
    }),
    funnel: [0, 1, 2, 3].map((rank) => cohort.filter((l) => l.rank >= rank).length),
    byNiche: rates(
      cohort,
      (l) => l.first.niche ?? "no niche",
      (l) => l.rank >= 1,
    ).slice(0, 5),
  };
}
export type Overview = Awaited<ReturnType<typeof overviewReport>>;
