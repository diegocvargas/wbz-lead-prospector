import { auditLog, type DbOrTx } from "@wbz/db";

export type AuditAction =
  | "draft.approve"
  | "draft.edit"
  | "draft.reject"
  | "draft.regenerate"
  | "message.sent"
  | "message.sent_by_hand"
  | "message.cancel"
  | "message.retry"
  | "message.bounced"
  | "message.replied"
  | "lead.export"
  | "lead.delete"
  | "lead.opt_out"
  | "suppression.add"
  | "crm.sent"
  | "crm.send_by_hand"
  | "campaign.cap"
  | "conversation.take_over"
  | "conversation.resume_bot"
  | "conversation.operator_message"
  | "call.booked"
  | "call.cancelled"
  | "call.outcome"
  | "assistant.confirm";

/** Append-only. Keep `details` free of contact data and message text. */
export async function logAction(
  db: DbOrTx,
  action: AuditAction,
  entity: {
    type: "lead" | "draft" | "message" | "campaign" | "suppression" | "conversation" | "call";
    id: string | null;
  },
  details: Record<string, unknown> = {},
  actor: "user" | "system" = "user",
) {
  await db.insert(auditLog).values({ actor, action, entityType: entity.type, entityId: entity.id, details });
}
