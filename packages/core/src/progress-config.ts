import { z } from "zod";

/** What a lead did. Worth points once per lead, and only while the lead stands at that stage or beyond. */
export const OUTCOMES = ["replied", "qualified", "call_booked", "proposal_sent", "won"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** What the operator did. Worth little and capped per day, so results always weigh more. No habit counts sending. */
export const HABITS = ["draft_reviewed", "conversation_answered", "call_recorded", "opt_out_honored"] as const;
export type Habit = (typeof HABITS)[number];

/** What a badge can count. `draft_improved`: edited before approval, or sent back with a note. */
export const PROGRESS_METRICS = [...OUTCOMES, ...HABITS, "draft_improved", "week_streak"] as const;
export type ProgressMetric = (typeof PROGRESS_METRICS)[number];

const points = (n: number) => z.number().int().min(0).default(n);
const habit = (p: number, dailyMax: number) =>
  z.object({ points: points(p), dailyMax: z.number().int().min(0).default(dailyMax) }).prefault({});

/** Gamification rules (ADR-0016). Points are computed from the history on request, so a change applies to the past too. */
export const progressConfigSchema = z.object({
  enabled: z.boolean().default(true),
  outcomes: z
    .object({
      replied: points(10),
      qualified: points(30),
      call_booked: points(50),
      proposal_sent: points(60),
      won: points(200),
    })
    .prefault({}),
  habits: z
    .object({
      /** The same for approving, rejecting and regenerating, so no decision is favored. */
      draft_reviewed: habit(2, 10),
      /** One per conversation and day, however many messages. */
      conversation_answered: habit(3, 5),
      /** The same for a call that happened and a no-show. */
      call_recorded: habit(5, 5),
      opt_out_honored: habit(2, 5),
    })
    .prefault({}),
  /** Points to reach each level, from the second on. */
  levels: z
    .array(z.object({ name: z.string().min(1).max(40), points: z.number().int().min(0) }))
    .min(1)
    .refine((l) => l[0]?.points === 0, "the first level starts at 0")
    .refine((l) => l.every((x, i) => i === 0 || x.points > (l[i - 1]?.points ?? 0)), "levels must go up")
    .default([
      { name: "Explorer", points: 0 },
      { name: "Scout", points: 100 },
      { name: "Tracker", points: 300 },
      { name: "Connector", points: 700 },
      { name: "Advisor", points: 1500 },
      { name: "Closer", points: 3000 },
      { name: "Strategist", points: 5500 },
      { name: "Rainmaker", points: 9000 },
      { name: "Master", points: 14_000 },
      { name: "Legend", points: 20_000 },
    ]),
  week: z
    .object({
      goal: z.number().int().positive().default(100),
      /** Enough for the week to count for the streak. Lower than the goal, so a slow week does not end it. */
      streakPoints: z.number().int().positive().default(20),
      /** Weeks in a row that may be missed (holidays, illness) before the streak ends. */
      restWeeks: z.number().int().min(0).max(4).default(1),
      missions: z
        .array(z.object({ metric: z.enum([...OUTCOMES, ...HABITS]), target: z.number().int().positive() }))
        .max(5)
        .default([
          { metric: "draft_reviewed", target: 15 },
          { metric: "replied", target: 3 },
          { metric: "call_booked", target: 1 },
        ]),
    })
    .prefault({}),
  badges: z
    .array(
      z.object({
        name: z.string().min(1).max(40),
        description: z.string().min(1).max(120),
        metric: z.enum(PROGRESS_METRICS),
        target: z.number().int().positive(),
      }),
    )
    .default([
      { name: "First answer", description: "A lead replied", metric: "replied", target: 1 },
      { name: "Good conversation", description: "10 leads replied", metric: "replied", target: 10 },
      { name: "Worth reading", description: "50 leads replied", metric: "replied", target: 50 },
      { name: "Right fit", description: "5 leads qualified", metric: "qualified", target: 5 },
      { name: "On the calendar", description: "First call booked", metric: "call_booked", target: 1 },
      { name: "Full agenda", description: "10 calls booked", metric: "call_booked", target: 10 },
      { name: "On the table", description: "5 proposals sent", metric: "proposal_sent", target: 5 },
      { name: "First deal", description: "First lead won", metric: "won", target: 1 },
      { name: "Five deals", description: "5 leads won", metric: "won", target: 5 },
      { name: "Sharp eye", description: "100 drafts reviewed", metric: "draft_reviewed", target: 100 },
      { name: "Editor", description: "20 drafts improved before going out", metric: "draft_improved", target: 20 },
      { name: "Honest record", description: "10 call outcomes recorded", metric: "call_recorded", target: 10 },
      { name: "Steady month", description: "4 active weeks in a row", metric: "week_streak", target: 4 },
      { name: "Steady quarter", description: "12 active weeks in a row", metric: "week_streak", target: 12 },
    ]),
});
export type ProgressConfig = z.infer<typeof progressConfigSchema>;
