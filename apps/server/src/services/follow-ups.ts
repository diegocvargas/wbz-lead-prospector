import { type FollowUpState, followUpState } from "@wbz/core";
import { companies, type DbOrTx, drafts, messages } from "@wbz/db";
import { and, eq, gte, inArray, isNull } from "drizzle-orm";
import { draftingBlockers } from "./drafts.ts";
import { dispatch, enqueue } from "./jobs.ts";
import { campaignOf } from "./llm.ts";
import type { Runtime } from "./runtime.ts";

/**
 * Follow-ups (ADR-0014). The clock only asks for a draft; it goes through the
 * approval queue like the first message. A reply, a bounce or an opt-out
 * takes the lead out of `contacted` or its address out of use, which ends it.
 */

export async function leadFollowUp(rt: Pick<Runtime, "db" | "settings" | "now">, companyId: string) {
  const states = await sequences(rt.db, [companyId], rt.settings.config.outreach.followUps, rt.now());
  return states.get(companyId) ?? ({ kind: "none" } as const);
}

async function sequences(
  db: DbOrTx,
  ids: string[],
  cfg: Parameters<typeof followUpState>[2],
  now: Date,
): Promise<Map<string, FollowUpState>> {
  if (!ids.length) return new Map();
  const [sent, written] = await Promise.all([
    db
      .select({
        companyId: messages.companyId,
        channel: messages.channel,
        step: drafts.step,
        status: messages.status,
        sentAt: messages.sentAt,
      })
      .from(messages)
      .innerJoin(drafts, eq(drafts.id, messages.draftId))
      .where(inArray(messages.companyId, ids)),
    db
      .select({ companyId: drafts.companyId, channel: drafts.channel, step: drafts.step, status: drafts.status })
      .from(drafts)
      .where(inArray(drafts.companyId, ids)),
  ]);
  const of = <T extends { companyId: string }>(rows: T[], id: string) => rows.filter((r) => r.companyId === id);
  return new Map(ids.map((id) => [id, followUpState(of(sent, id), of(written, id), cfg, now)]));
}

/** Every few minutes: ask for the follow-ups that came due. */
export async function followUpsTick(rt: Runtime): Promise<number> {
  const cfg = rt.settings.config.outreach.followUps;
  if (!cfg.days.length || draftingBlockers(rt).length) return 0;
  const now = rt.now();
  const recent = new Date(now.getTime() - 60 * 86_400_000);
  const waiting = await rt.db
    .selectDistinct({ id: companies.id })
    .from(companies)
    .innerJoin(messages, eq(messages.companyId, companies.id))
    .where(
      and(
        eq(companies.stage, "contacted"),
        isNull(companies.groupId),
        eq(messages.status, "sent"),
        gte(messages.sentAt, recent),
      ),
    );
  const states = await sequences(
    rt.db,
    waiting.map((w) => w.id),
    cfg,
    now,
  );
  const jobs: (string | null)[] = [];
  for (const [companyId, s] of states) {
    if (s.kind !== "due") continue;
    const job = await enqueue(rt.db, null, {
      kind: "draft_outreach",
      // One request per step, however often the clock runs.
      key: `follow-up:${companyId}:${s.channel}:${s.step}`,
      payload: { companyId, channel: s.channel, step: s.step, campaignId: await campaignOf(rt.db, companyId) },
      maxAttempts: rt.settings.config.jobs.maxAttempts,
    });
    jobs.push(job.id);
  }
  await dispatch(rt.queue, jobs);
  return jobs.filter(Boolean).length;
}
