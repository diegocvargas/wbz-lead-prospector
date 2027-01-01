import {
  HABITS,
  type Habit,
  OUTCOMES,
  type Outcome,
  type ProgressConfig,
  type ProgressMetric,
} from "./progress-config.ts";
import { dayKeySP, startOfWeekSP } from "./schedule.ts";
import type { Stage } from "./stages.ts";

const WEEK = 7 * 86_400_000;
export const PROGRESS_WEEKS = 12;

export interface StageMove {
  companyId: string;
  from: Stage | null;
  to: Stage;
  at: Date;
}
/** Something the operator did, from the audit log. */
export interface HabitEvent {
  habit: Habit;
  /** The draft, conversation, call or lead. Doing it twice to the same one counts once. */
  entityId: string;
  at: Date;
  improved?: boolean;
}

/** 0 = not an outcome yet. Lost and opted out are off the ladder: what was reached before them stands. */
const rankOf = (s: Stage | null) =>
  s === null || s === "lost" || s === "opted_out" ? null : OUTCOMES.indexOf(s as Outcome) + 1;

/**
 * When each lead reached each outcome. A skipped stage counts as reached, like
 * in the metrics. Moving a lead back takes away what it had not really reached
 * (a wrong click, a cancelled call).
 */
function outcomesReached(moves: StageMove[]): { outcome: Outcome; at: Date }[] {
  const leads = new Map<string, Map<Outcome, Date>>();
  for (const m of [...moves].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    const to = rankOf(m.to);
    if (to === null) continue;
    const reached = leads.get(m.companyId) ?? new Map<Outcome, Date>();
    leads.set(m.companyId, reached);
    const back = (rankOf(m.from) ?? 0) > to;
    OUTCOMES.forEach((o, i) => {
      if (i < to && !reached.has(o)) reached.set(o, m.at);
      if (back && i >= to) reached.delete(o);
    });
  }
  return [...leads.values()].flatMap((r) => [...r].map(([outcome, at]) => ({ outcome, at })));
}

/** Everything on the Progress page, from the history alone. Nothing is stored, so nothing can drift. */
export function computeProgress(input: { moves: StageMove[]; habits: HabitEvent[] }, cfg: ProgressConfig, now: Date) {
  const dates = new Map<ProgressMetric, Date[]>();
  const count = (metric: ProgressMetric, at: Date) => {
    const list = dates.get(metric);
    if (list) list.push(at);
    else dates.set(metric, [at]);
  };
  const earned: { metric: Outcome | Habit; points: number; at: Date }[] = [];

  for (const { outcome, at } of outcomesReached(input.moves)) {
    count(outcome, at);
    earned.push({ metric: outcome, points: cfg.outcomes[outcome], at });
  }
  const seen = new Set<string>();
  const perDay = new Map<string, number>();
  for (const h of [...input.habits].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    const day = dayKeySP(h.at);
    // An edit and the approval after it are one review, and the draft still counts as improved.
    if (h.improved && !seen.has(`improved:${h.entityId}`)) {
      seen.add(`improved:${h.entityId}`);
      count("draft_improved", h.at);
    }
    const key = `${h.habit}:${h.entityId}${h.habit === "conversation_answered" ? `:${day}` : ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    count(h.habit, h.at);
    const today = (perDay.get(`${h.habit}:${day}`) ?? 0) + 1;
    perDay.set(`${h.habit}:${day}`, today);
    const rule = cfg.habits[h.habit];
    if (today <= rule.dailyMax) earned.push({ metric: h.habit, points: rule.points, at: h.at });
  }
  earned.sort((a, b) => a.at.getTime() - b.at.getTime());

  // ---- Weeks and streak ---------------------------------------------------
  const weekPoints = new Map<number, number>();
  /** When each week had enough points for the streak. */
  const activeAt = new Map<number, Date>();
  for (const e of earned) {
    const week = startOfWeekSP(e.at).getTime();
    const sum = (weekPoints.get(week) ?? 0) + e.points;
    weekPoints.set(week, sum);
    if (sum >= cfg.week.streakPoints && !activeAt.has(week)) activeAt.set(week, e.at);
  }
  const thisWeek = startOfWeekSP(now).getTime();
  let streak = 0;
  let best = 0;
  let last: number | null = null;
  const streakDates: Date[] = [];
  const gap = (from: number, to: number) => Math.round((to - from) / WEEK) - 1;
  for (const [week, at] of activeAt) {
    streak = last !== null && gap(last, week) <= cfg.week.restWeeks ? streak + 1 : 1;
    last = week;
    if (streak > best) {
      best = streak;
      streakDates.push(at);
    }
  }
  dates.set("week_streak", streakDates);
  // The current week is not over, so it never ends a streak.
  if (last === null || gap(last, thisWeek) > cfg.week.restWeeks) streak = 0;

  // ---- Level --------------------------------------------------------------
  const total = earned.reduce((n, e) => n + e.points, 0);
  const index = cfg.levels.findLastIndex((l) => l.points <= total);
  const level = cfg.levels[index] as ProgressConfig["levels"][number];

  const inWeek = (metric: ProgressMetric) =>
    (dates.get(metric) ?? []).filter((d) => startOfWeekSP(d).getTime() === thisWeek).length;
  return {
    points: total,
    level: { number: index + 1, name: level.name, from: level.points, next: cfg.levels[index + 1] ?? null },
    week: {
      points: weekPoints.get(thisWeek) ?? 0,
      goal: cfg.week.goal,
      missions: cfg.week.missions.map((m) => ({ ...m, done: inWeek(m.metric) })),
    },
    streak: { weeks: streak, best, thisWeekCounts: activeAt.has(thisWeek) },
    weeks: Array.from({ length: PROGRESS_WEEKS }, (_, i) => {
      const t = thisWeek - (PROGRESS_WEEKS - 1 - i) * WEEK;
      return { week: dayKeySP(new Date(t)), points: weekPoints.get(t) ?? 0 };
    }),
    badges: cfg.badges.map((b) => {
      const list = (dates.get(b.metric) ?? []).sort((a, z) => a.getTime() - z.getTime());
      return { ...b, done: Math.min(list.length, b.target), earnedAt: list[b.target - 1] ?? null };
    }),
    sources: [...OUTCOMES, ...HABITS].map((metric) => ({
      metric,
      times: dates.get(metric)?.length ?? 0,
      points: earned.reduce((n, e) => (e.metric === metric ? n + e.points : n), 0),
    })),
  };
}
export type Progress = ReturnType<typeof computeProgress>;
