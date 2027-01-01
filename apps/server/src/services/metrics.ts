import { dayKeySP, type Stage, startOfDaySP, startOfWeekSP } from "@wbz/core";
import {
  calls,
  campaignCompanies,
  campaigns,
  companies,
  type DbOrTx,
  drafts,
  llmCalls,
  messages,
  placesSpend,
  stageEvents,
  waMessages,
} from "@wbz/db";
import { and, asc, gte, inArray, isNotNull, notInArray, sql } from "drizzle-orm";
import type { Runtime } from "./runtime.ts";

const DAY = 86_400_000;
export const METRIC_RANGES = { "30": 30, "90": 90, "180": 180, all: null } as const;
export type MetricRange = keyof typeof METRIC_RANGES;

/** Below this many, a rate says little. The screen and the assistant both say so. */
export const SMALL_SAMPLE = 20;
const WEEKS_SHOWN = 26;

/** How far a lead got. A later stage implies the ones before it, even when the operator skipped them. */
const RANK: Partial<Record<Stage, number>> = {
  contacted: 0,
  replied: 1,
  qualified: 2,
  call_booked: 3,
  proposal_sent: 4,
  won: 5,
};
const FUNNEL = ["contacted", "replied", "qualified", "call_booked", "proposal_sent", "won"] as const;

export interface Rate {
  key: string;
  sent: number;
  replied: number;
}

export function rates<T>(rows: T[], key: (r: T) => string, replied: (r: T) => boolean): Rate[] {
  const map = new Map<string, Rate>();
  for (const r of rows) {
    const k = key(r);
    const x = map.get(k) ?? { key: k, sent: 0, replied: 0 };
    x.sent++;
    if (replied(r)) x.replied++;
    map.set(k, x);
  }
  return [...map.values()].sort((a, b) => b.sent - a.sent || a.key.localeCompare(b.key));
}

/** Every sent message and what came after it, by lead. Also read by the charts on Today. */
export async function outreachHistory(db: DbOrTx) {
  const [sent, events] = await Promise.all([
    db
      .select({
        companyId: messages.companyId,
        channel: messages.channel,
        status: messages.status,
        sentAt: messages.sentAt,
        variant: drafts.variant,
        step: drafts.step,
        niche: companies.niche,
      })
      .from(messages)
      .innerJoin(drafts, sql`${drafts.id} = ${messages.draftId}`)
      .innerJoin(companies, sql`${companies.id} = ${messages.companyId}`)
      .where(isNotNull(messages.sentAt))
      .orderBy(asc(messages.sentAt)),
    db
      .select({ companyId: stageEvents.companyId, to: stageEvents.toStage, at: stageEvents.createdAt })
      .from(stageEvents)
      .where(inArray(stageEvents.toStage, ["replied", "qualified", "call_booked", "proposal_sent", "won", "opted_out"]))
      .orderBy(asc(stageEvents.createdAt)),
  ]);
  type Sent = (typeof sent)[number] & { sentAt: Date };
  const byLead = Map.groupBy(sent as Sent[], (m) => m.companyId);
  const eventsOf = Map.groupBy(events, (e) => e.companyId);
  const answered = new Set<Sent>();
  const leads = [...byLead].map(([id, msgs]) => {
    const first = msgs[0] as Sent;
    const after = (eventsOf.get(id) ?? []).filter((e) => e.at >= first.sentAt);
    const reply = after.find((e) => RANK[e.to]);
    // The answer belongs to the last message they had received by then.
    const cause = reply && msgs.findLast((m) => m.sentAt <= reply.at);
    if (cause) answered.add(cause);
    return {
      id,
      first,
      repliedAt: reply?.at ?? null,
      rank: Math.max(0, ...after.map((e) => RANK[e.to] ?? 0)),
      optedOut: after.some((e) => e.to === "opted_out"),
    };
  });
  return { sent: sent as Sent[], events, leads, answered };
}

/** Calls that hold a place on the calendar, by the day they were booked. */
export const bookedCalls = (db: DbOrTx) =>
  db
    .select({ at: calls.createdAt })
    .from(calls)
    .where(notInArray(calls.status, ["pending", "failed", "cancelled"]));

/** When each lead qualified, also those who wrote first on WhatsApp: the money was spent on both. */
export function qualifiedDates(events: { companyId: string; to: Stage; at: Date }[]) {
  const first = new Map<string, Date>();
  for (const e of events) if ((RANK[e.to] ?? 0) >= 2 && !first.has(e.companyId)) first.set(e.companyId, e.at);
  return first;
}

/**
 * What the outreach brought in. Everything comes from sent messages and
 * `stage_events`. Leads count from the day of their first message, so a period
 * shows what became of the leads contacted in it, replies that came later included.
 */
export async function metricsReport(rt: Pick<Runtime, "db" | "settings">, now: Date, range: MetricRange) {
  const { db } = rt;
  const days = METRIC_RANGES[range];
  const since = days ? new Date(startOfDaySP(now).getTime() - (days - 1) * DAY) : new Date(0);
  const [{ sent, events, leads, answered }, perCampaignLeads, names, llm, places, waSent, booked] = await Promise.all([
    outreachHistory(db),
    db.select().from(campaignCompanies),
    db.select({ id: campaigns.id, name: campaigns.name }).from(campaigns),
    db
      .select({ campaignId: llmCalls.campaignId, usd: sql<number>`sum(${llmCalls.costUsd})::float8` })
      .from(llmCalls)
      .where(gte(llmCalls.createdAt, since))
      .groupBy(llmCalls.campaignId),
    db
      .select({ campaignId: placesSpend.campaignId, usd: sql<number>`sum(${placesSpend.costUsd})::float8` })
      .from(placesSpend)
      .where(gte(placesSpend.day, dayKeySP(since)))
      .groupBy(placesSpend.campaignId),
    db.$count(waMessages, and(isNotNull(waMessages.sentAt), gte(waMessages.sentAt, since))),
    bookedCalls(db),
  ]);

  const cohort = leads.filter((l) => l.first.sentAt >= since);
  const inRange = sent.filter((m) => m.sentAt >= since);
  const replied = (l: (typeof leads)[number]) => l.rank >= 1;
  const hit = (m: (typeof sent)[number]) => answered.has(m);

  const qualifiedAt = qualifiedDates(events);
  const qualifiedIds = new Set([...qualifiedAt].filter(([, at]) => at >= since).map(([id]) => id));

  const sum = (rows: { usd: number }[]) => rows.reduce((n, r) => n + r.usd, 0);
  const cost = {
    claude: sum(llm),
    places: sum(places),
    whatsapp: waSent * rt.settings.config.whatsapp.messageCostUsd,
  };
  const total = cost.claude + cost.places + cost.whatsapp;

  const campaignIds = Map.groupBy(perCampaignLeads, (r) => r.campaignId);
  const cohortById = new Map(cohort.map((l) => [l.id, l]));
  const perCampaign = names
    .map(({ id, name }) => {
      const ids = (campaignIds.get(id) ?? []).map((r) => r.companyId);
      const mine = ids.flatMap((c) => cohortById.get(c) ?? []);
      const usd = sum([...llm, ...places].filter((r) => r.campaignId === id));
      const qualified = ids.filter((c) => qualifiedIds.has(c)).length;
      return { id, name, contacted: mine.length, replied: mine.filter(replied).length, qualified, usd };
    })
    .filter((c) => c.contacted || c.qualified || c.usd)
    .sort((a, b) => b.contacted - a.contacted || b.usd - a.usd);

  return {
    range,
    messages: inRange.length,
    bounced: inRange.filter((m) => m.status === "bounced").length,
    optedOut: cohort.filter((l) => l.optedOut).length,
    funnel: FUNNEL.map((stage, rank) => ({ stage, leads: cohort.filter((l) => l.rank >= rank).length })),
    byNiche: rates(cohort, (l) => l.first.niche ?? "no niche", replied),
    byChannel: rates(inRange, (m) => m.channel, hit),
    byVariant: rates(inRange, (m) => m.variant, hit).sort((a, b) => a.key.localeCompare(b.key)),
    byStep: rates(inRange, (m) => String(m.step), hit).sort((a, b) => a.key.localeCompare(b.key)),
    weeks: callsPerWeek(
      booked.map((b) => b.at),
      now,
      since,
    ),
    cost: { ...cost, total },
    qualified: qualifiedIds.size,
    costPerQualified: qualifiedIds.size ? total / qualifiedIds.size : null,
    perCampaign,
  };
}
export type MetricsReport = Awaited<ReturnType<typeof metricsReport>>;

function callsPerWeek(at: Date[], now: Date, since: Date) {
  const last = startOfWeekSP(now).getTime();
  const first = Math.max(startOfWeekSP(since).getTime(), last - (WEEKS_SHOWN - 1) * 7 * DAY);
  const count = new Map<string, number>();
  for (const d of at) count.set(dayKeySP(startOfWeekSP(d)), (count.get(dayKeySP(startOfWeekSP(d))) ?? 0) + 1);
  const out: { week: string; calls: number }[] = [];
  for (let t = first; t <= last; t += 7 * DAY) {
    const week = dayKeySP(new Date(t));
    out.push({ week, calls: count.get(week) ?? 0 });
  }
  return out;
}
