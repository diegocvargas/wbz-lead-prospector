import { computeProgress, type Habit, type HabitEvent, OUTCOMES, type Progress } from "@wbz/core";
import { auditLog, calls, type DbOrTx, stageEvents } from "@wbz/db";
import { and, eq, inArray, lt, or } from "drizzle-orm";
import type { AuditAction } from "./audit-log.ts";
import type { Runtime } from "./runtime.ts";

/** Which logged actions are a habit. Sending is left out on purpose. */
const HABIT_OF: Partial<Record<AuditAction, Habit>> = {
  "draft.approve": "draft_reviewed",
  "draft.reject": "draft_reviewed",
  "draft.regenerate": "draft_reviewed",
  "conversation.operator_message": "conversation_answered",
  "call.outcome": "call_recorded",
  "lead.opt_out": "opt_out_honored",
};

/** Points, level, streak and badges, from `stage_events` and the audit log. Null when turned off. */
export async function progressReport(rt: Pick<Runtime, "db" | "settings" | "now">): Promise<Progress | null> {
  const cfg = rt.settings.config.gamification;
  if (!cfg.enabled) return null;
  const [moves, actions] = await Promise.all([
    rt.db
      .select({
        companyId: stageEvents.companyId,
        from: stageEvents.fromStage,
        to: stageEvents.toStage,
        at: stageEvents.createdAt,
      })
      .from(stageEvents)
      .where(or(inArray(stageEvents.toStage, [...OUTCOMES]), inArray(stageEvents.fromStage, [...OUTCOMES]))),
    rt.db
      .select({
        action: auditLog.action,
        entityId: auditLog.entityId,
        details: auditLog.details,
        at: auditLog.createdAt,
      })
      .from(auditLog)
      .where(and(eq(auditLog.actor, "user"), inArray(auditLog.action, Object.keys(HABIT_OF)))),
  ]);
  const habits = actions.flatMap((a): HabitEvent[] => {
    const habit = HABIT_OF[a.action as AuditAction];
    if (!habit || !a.entityId) return [];
    const improved = a.action === "draft.regenerate" || (a.action === "draft.approve" && a.details.edited === true);
    return [{ habit, entityId: a.entityId, at: a.at, improved }];
  });
  return computeProgress({ moves, habits }, cfg, rt.now());
}

/** Calls that are over and have no outcome yet. */
export const callsToRecord = (db: DbOrTx, now: Date) =>
  db.$count(calls, and(eq(calls.status, "booked"), lt(calls.endsAt, now)));
