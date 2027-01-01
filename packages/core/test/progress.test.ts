import { describe, expect, it } from "vitest";
import {
  computeProgress,
  type Habit,
  type HabitEvent,
  progressConfigSchema,
  type Stage,
  type StageMove,
} from "../src/index.ts";

const cfg = progressConfigSchema.parse({});
/** A Wednesday, noon in São Paulo. */
const NOW = new Date("2026-12-23T15:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000);
const move = (companyId: string, from: Stage | null, to: Stage, days = 0): StageMove => ({
  companyId,
  from,
  to,
  at: ago(days),
});
const did = (habit: Habit, entityId: string, days = 0, improved = false): HabitEvent => ({
  habit,
  entityId,
  at: ago(days),
  improved,
});
const run = (moves: StageMove[], habits: HabitEvent[] = [], c = cfg) => computeProgress({ moves, habits }, c, NOW);
/** One active week: a lead qualified, 40 points. */
const week = (weeksAgo: number) => move(`w${weeksAgo}`, "contacted", "qualified", weeksAgo * 7);

describe("points", () => {
  it("start at zero, on level 1", () => {
    expect(run([])).toMatchObject({ points: 0, level: { number: 1, from: 0 }, streak: { weeks: 0, best: 0 } });
  });

  it("count each result once per lead, skipped stages included", () => {
    expect(run([move("a", "contacted", "call_booked")]).points).toBe(90);
    expect(run([move("a", "contacted", "replied", 3), move("a", "replied", "replied", 2)]).points).toBe(10);
  });

  it("never reward sending", () => {
    expect(run([move("a", "draft_ready", "contacted")]).points).toBe(0);
    expect(JSON.stringify(cfg)).not.toMatch(/"(sent|contacted|message_sent)"/);
  });

  it("go back when a lead moves back, and stay when it is lost or opts out", () => {
    const won = [move("a", "contacted", "replied", 5), move("a", "replied", "won", 4)];
    expect(run(won).points).toBe(350);
    expect(run([...won, move("a", "won", "replied", 3)]).points).toBe(10);
    expect(run([...won, move("a", "won", "contacted", 3)]).points).toBe(0);
    expect(run([move("a", "contacted", "qualified", 5), move("a", "qualified", "lost", 1)]).points).toBe(40);
    expect(run([move("a", "contacted", "replied", 5), move("a", "replied", "opted_out", 1)]).points).toBe(10);
  });

  it("are not lost to the older history of a merged duplicate", () => {
    expect(run([move("a", "contacted", "qualified", 5), move("a", "draft_ready", "contacted", 2)]).points).toBe(40);
  });

  it("cap a habit per day, but still count it", () => {
    const r = run(
      [],
      Array.from({ length: 30 }, (_, i) => did("draft_reviewed", `d${i}`)),
    );
    expect(r.points).toBe(20);
    expect(r.week.missions[0]).toMatchObject({ metric: "draft_reviewed", done: 30 });
  });

  it("count a draft once, and a conversation once a day", () => {
    expect(run([], [did("draft_reviewed", "d", 1), did("draft_reviewed", "d")]).points).toBe(2);
    const chat = [
      did("conversation_answered", "c", 1),
      did("conversation_answered", "c"),
      did("conversation_answered", "c"),
    ];
    expect(run([], chat).points).toBe(6);
  });

  it("move the level up at its exact threshold", () => {
    const at = (points: number) =>
      run([move("a", "contacted", "replied")], [], progressConfigSchema.parse({ outcomes: { replied: points } })).level;
    expect(at(99)).toMatchObject({ number: 1, next: { name: "Scout", points: 100 } });
    expect(at(100)).toMatchObject({ number: 2, name: "Scout" });
    expect(at(50_000)).toMatchObject({ number: 10, next: null });
  });
});

describe("weeks", () => {
  it("start on Monday in São Paulo", () => {
    // Sunday 23:30 in São Paulo, already Monday in UTC.
    const r = run([{ companyId: "a", from: "contacted", to: "replied", at: new Date("2026-12-21T02:30:00Z") }]);
    expect(r.week.points).toBe(0);
    expect(r.weeks.slice(-2)).toEqual([
      { week: "2026-12-14", points: 10 },
      { week: "2026-12-21", points: 0 },
    ]);
  });

  it("keep the streak over one week off, and end it after two", () => {
    expect(run([week(4), week(3), week(1)]).streak).toEqual({ weeks: 3, best: 3, thisWeekCounts: false });
    expect(run([week(5), week(4), week(1), week(0)]).streak).toEqual({ weeks: 2, best: 2, thisWeekCounts: true });
    // Last week off, this one not over yet.
    expect(run([week(3), week(2)]).streak.weeks).toBe(2);
    expect(run([week(4), week(3)]).streak).toMatchObject({ weeks: 0, best: 2 });
  });

  it("need a few points to count", () => {
    expect(run([move("a", "contacted", "replied")]).streak).toMatchObject({ weeks: 0, thisWeekCounts: false });
  });
});

describe("badges", () => {
  const badge = (r: ReturnType<typeof run>, name: string) => r.badges.find((b) => b.name === name);

  it("keep the day they were earned", () => {
    const r = run([move("b", "contacted", "replied", 1), move("a", "contacted", "replied", 9)]);
    expect(badge(r, "First answer")?.earnedAt).toEqual(ago(9));
    expect(badge(r, "Good conversation")).toMatchObject({ done: 2, earnedAt: null });
  });

  it("count streaks by their best, also after they end", () => {
    const r = run([week(20), week(19), week(18), week(17)]);
    expect(badge(r, "Steady month")).toMatchObject({ done: 4, earnedAt: ago(17 * 7) });
    expect(r.streak.weeks).toBe(0);
  });

  it("count an improved draft once", () => {
    const r = run([], [did("draft_reviewed", "d", 1, true), did("draft_reviewed", "d", 0, true)]);
    expect(badge(r, "Editor")?.done).toBe(1);
  });
});

describe("rules", () => {
  it("refuse levels that do not go up or do not start at zero", () => {
    const levels = (...points: number[]) => ({ levels: points.map((p) => ({ name: "x", points: p })) });
    expect(progressConfigSchema.safeParse(levels(0, 10, 10)).success).toBe(false);
    expect(progressConfigSchema.safeParse(levels(5, 10)).success).toBe(false);
    expect(progressConfigSchema.safeParse(levels(0, 10)).success).toBe(true);
  });
});
