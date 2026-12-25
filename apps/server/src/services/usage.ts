import { startOfDaySP } from "@wbz/core";
import { campaigns, companies, type DbOrTx, llmCalls, waMessages } from "@wbz/db";
import { desc, eq, gte, sql } from "drizzle-orm";

const DAYS = 30;

/** Claude spend for the Usage screen. Days are São Paulo days. */
export async function usageReport(db: DbOrTx, now: Date) {
  const today = startOfDaySP(now);
  const since = new Date(today.getTime() - (DAYS - 1) * 86_400_000);
  const usd = sql<number>`coalesce(sum(${llmCalls.costUsd}), 0)::float8`;
  const day = sql<string>`to_char(${llmCalls.createdAt} at time zone 'America/Sao_Paulo', 'YYYY-MM-DD')`;
  const [byDay, byPurpose, perCampaign, recent, whatsappMessages] = await Promise.all([
    db.select({ day, usd }).from(llmCalls).where(gte(llmCalls.createdAt, since)).groupBy(day),
    db
      .select({
        purpose: llmCalls.purpose,
        model: llmCalls.model,
        calls: sql<number>`count(*)::int`,
        rejected: sql<number>`(count(*) filter (where not ${llmCalls.ok}))::int`,
        input: sql<number>`sum(${llmCalls.inputTokens} + ${llmCalls.cacheWriteTokens} + ${llmCalls.cacheReadTokens})::float8`,
        cached: sql<number>`sum(${llmCalls.cacheReadTokens})::float8`,
        output: sql<number>`sum(${llmCalls.outputTokens})::float8`,
        usd,
      })
      .from(llmCalls)
      .where(gte(llmCalls.createdAt, since))
      .groupBy(llmCalls.purpose, llmCalls.model)
      .orderBy(desc(usd)),
    db
      .select({
        id: campaigns.id,
        name: campaigns.name,
        llmUsed: campaigns.llmCostUsd,
        llmCap: campaigns.llmBudgetUsd,
        placesUsed: campaigns.placesRequestsUsed,
        placesCap: campaigns.placesRequestCap,
        placesUsd: campaigns.estCostUsd,
      })
      .from(campaigns)
      .orderBy(desc(campaigns.createdAt))
      .limit(50),
    db
      .select({ call: llmCalls, companyName: companies.name })
      .from(llmCalls)
      .leftJoin(companies, eq(companies.id, llmCalls.companyId))
      .orderBy(desc(llmCalls.createdAt))
      .limit(50),
    db.$count(waMessages, gte(waMessages.sentAt, since)),
  ]);
  const map = new Map(byDay.map((d) => [d.day, d.usd]));
  const days = Array.from({ length: DAYS }, (_, i) => {
    // 12h past the day's start is safely inside it, in UTC as well.
    const key = new Date(since.getTime() + i * 86_400_000 + 43_200_000 - 3 * 3_600_000).toISOString().slice(0, 10);
    return { day: key, usd: map.get(key) ?? 0 };
  });
  return {
    days,
    today: days.at(-1)?.usd ?? 0,
    month: days.reduce((n, d) => n + d.usd, 0),
    byPurpose,
    perCampaign,
    recent,
    whatsappMessages,
  };
}
