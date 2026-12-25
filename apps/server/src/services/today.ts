import { startOfDaySP } from "@wbz/core";
import { calls, campaigns, companies, type Db, drafts, jobs, messages, stageEvents } from "@wbz/db";
import { and, asc, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import { waitingForOperator } from "./conversations.ts";
import { countAwaitingDraft, draftingBlockers } from "./drafts.ts";
import { llmSpentToday } from "./llm.ts";
import { sendingBlockers, sendState } from "./outbox.ts";
import type { Runtime } from "./runtime.ts";
import { countUnscored } from "./scoring.ts";

const DAY = 86_400_000;
const WEEK = 7 * DAY;

/** Everything on the Today page. The 8:00 digest (M5) will send the same data. */
export async function todayData(rt: Runtime) {
  const db: Db = rt.db;
  const now = rt.now();
  const since = new Date(now.getTime() - WEEK);
  const lead = {
    id: companies.id,
    name: companies.name,
    city: companies.city,
    niche: companies.niche,
    priority: companies.priority,
    stage: companies.stage,
  };
  const [topLeads, pending, replies, byHand, failed, dead, unscored, undrafted, send, llmToday, overBudget] =
    await Promise.all([
      db
        .select(lead)
        .from(companies)
        .where(
          and(
            eq(companies.tier, "A"),
            isNull(companies.groupId),
            inArray(companies.stage, ["scored", "draft_ready"]),
            gte(companies.scoredAt, since),
          ),
        )
        .orderBy(desc(companies.priority), companies.id)
        .limit(10),
      db
        .select({ n: sql<number>`count(distinct ${drafts.generationId})::int` })
        .from(drafts)
        .where(eq(drafts.status, "pending")),
      db
        .select({ id: companies.id, name: companies.name, at: stageEvents.createdAt, note: stageEvents.note })
        .from(stageEvents)
        .innerJoin(companies, eq(companies.id, stageEvents.companyId))
        .where(
          and(eq(stageEvents.toStage, "replied"), eq(companies.stage, "replied"), gte(stageEvents.createdAt, since)),
        )
        .orderBy(desc(stageEvents.createdAt))
        .limit(10),
      db.$count(
        messages,
        and(eq(messages.status, "queued"), inArray(messages.channel, ["instagram_dm", "linkedin_note"])),
      ),
      db.$count(messages, eq(messages.status, "failed")),
      db.$count(jobs, eq(jobs.status, "dead")),
      countUnscored(db),
      countAwaitingDraft(db),
      sendState(db, now),
      llmSpentToday(db, now),
      db
        .select({ id: campaigns.id, name: campaigns.name })
        .from(campaigns)
        .where(sql`${campaigns.llmCostUsd} >= ${campaigns.llmBudgetUsd} or ${campaigns.status} = 'stopped_budget'`)
        .limit(5),
    ]);
  const queued = await db.$count(messages, and(eq(messages.status, "queued"), eq(messages.channel, "email")));
  const today = startOfDaySP(now);
  const [todaysCalls, waiting] = await Promise.all([
    db
      .select({ call: calls, name: companies.name })
      .from(calls)
      .innerJoin(companies, eq(companies.id, calls.companyId))
      .where(
        and(
          inArray(calls.status, ["booked", "done", "no_show"]),
          gte(calls.startsAt, today),
          lt(calls.startsAt, new Date(today.getTime() + DAY)),
        ),
      )
      .orderBy(asc(calls.startsAt)),
    waitingForOperator(db),
  ]);
  const { config } = rt.settings;
  return {
    topLeads,
    pendingDrafts: pending[0]?.n ?? 0,
    replies,
    todaysCalls,
    waiting,
    byHand,
    failed,
    dead,
    unscored,
    undrafted,
    queued,
    sentToday: send.sentToday,
    dailyCap: config.email.dailyCap,
    llmToday,
    llmCap: config.llm.dailyBudgetUsd,
    overBudget,
    draftingBlockers: draftingBlockers(rt),
    sendingBlockers: sendingBlockers(rt),
  };
}
