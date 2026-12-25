import { dayKeySP, startOfDaySP } from "@wbz/core";
import { companies, scores } from "@wbz/db";
import { and, desc, eq, gte, isNull, sql } from "drizzle-orm";
import { dispatch } from "./jobs.ts";
import { queueNotice } from "./notify.ts";
import type { Runtime } from "./runtime.ts";
import { todayData } from "./today.ts";

/** If the app was down at the digest's hour it still goes out, up to this much later. */
const GRACE_HOURS = 4;

export async function digestTick(rt: Runtime) {
  const now = rt.now();
  const hour = (now.getTime() - startOfDaySP(now).getTime()) / 3_600_000;
  const { digestHour } = rt.settings.config.notifications;
  if (hour < digestHour || hour >= digestHour + GRACE_HOURS) return;
  // Keyed by day, so the clock asking every minute sends it once.
  const id = await queueNotice(rt.db, rt, "daily_digest", dayKeySP(now), {});
  await dispatch(rt.queue, [id], { urgent: true });
}

const time = (d: Date) =>
  d.toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" });
const list = (names: string[], total: number) =>
  names.length ? `: ${names.join(", ")}${total > names.length ? "…" : ""}` : "";

/** The Today page in a few lines, written when the notice is delivered. Names and counts, no messages or contacts. */
export async function digestLines(rt: Runtime): Promise<string[]> {
  const d = await todayData(rt);
  const since = new Date(rt.now().getTime() - 86_400_000);
  const fresh = await rt.db
    .select({ name: companies.name })
    .from(companies)
    .where(
      and(
        eq(companies.tier, "A"),
        isNull(companies.groupId),
        gte(companies.scoredAt, since),
        // New to tier A: an old lead scored again is not news.
        sql`not exists (select 1 from ${scores} s where s.company_id = ${companies.id} and s.created_at < ${since})`,
      ),
    )
    .orderBy(desc(companies.priority));
  const replies = d.replies.filter((r) => r.at >= since);
  const lines = [
    d.todaysCalls.length > 0 &&
      `📅 Conversas hoje: ${d.todaysCalls.map((c) => `${time(c.call.startsAt)} ${c.name}`).join(", ")}`,
    d.waiting.length > 0 && `🙋 Esperando você no WhatsApp: ${d.waiting.length}`,
    replies.length > 0 &&
      `💬 Responderam desde ontem: ${replies.length}${list(
        replies.slice(0, 3).map((r) => r.name),
        replies.length,
      )}`,
    d.pendingDrafts > 0 && `✍️ Rascunhos para aprovar: ${d.pendingDrafts}`,
    d.byHand > 0 && `📤 Mensagens aprovadas para enviar à mão: ${d.byHand}`,
    fresh.length > 0 &&
      `⭐ Novos leads A: ${fresh.length}${list(
        fresh.slice(0, 5).map((f) => f.name),
        fresh.length,
      )}`,
    d.failed > 0 && `⚠️ E-mails com falha: ${d.failed}`,
    d.dead > 0 && `⚠️ Tarefas que pararam: ${d.dead}`,
    d.overBudget.length > 0 && `⚠️ Campanhas no limite de gasto: ${d.overBudget.map((c) => c.name).join(", ")}`,
  ].filter((l): l is string => Boolean(l));
  const base = rt.settings.env.PUBLIC_BASE_URL;
  return [...(lines.length ? lines : ["Nada pendente hoje."]), ...(base ? [`${base}/`] : [])];
}
