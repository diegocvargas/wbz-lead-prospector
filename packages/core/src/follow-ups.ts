import type { AppConfig } from "./config.ts";
import type { Channel, DraftStatus, MessageStatus } from "./stages.ts";

/**
 * Where a lead is in its follow-up sequence. Pure: the caller decides what to
 * do with it. The sequence runs on one channel only, email first, because the
 * same reminder on two channels feels like being chased.
 */

export interface SequenceMessage {
  channel: Channel;
  step: number;
  status: MessageStatus;
  sentAt: Date | null;
}
export interface SequenceDraft {
  channel: Channel;
  step: number;
  status: DraftStatus;
}

export type FollowUpState =
  /** Nothing was sent on a channel that has follow-ups. */
  | { kind: "none" }
  | { kind: "scheduled" | "due"; step: number; channel: Channel; at: Date }
  /** Written or approved, and not sent yet. */
  | { kind: "in_progress"; step: number; channel: Channel }
  | { kind: "ended"; reason: string };

/** LinkedIn is left out: a second note to the same person is not possible there. */
const SEQUENCE_CHANNELS: readonly Channel[] = ["email", "instagram_dm"];
const DAY_MS = 86_400_000;
/** A follow-up this late (the app was off) no longer reads as one. */
const TOO_LATE_DAYS = 14;

export function followUpState(
  messages: SequenceMessage[],
  drafts: SequenceDraft[],
  cfg: AppConfig["outreach"]["followUps"],
  now: Date,
): FollowUpState {
  const sentOn = (c: Channel) =>
    messages.filter((m) => m.channel === c && m.status === "sent" && m.sentAt).sort((a, b) => a.step - b.step);
  const bounced = (c: Channel) => messages.some((m) => m.channel === c && m.status === "bounced");
  const started = SEQUENCE_CHANNELS.filter((c) =>
    messages.some((m) => m.channel === c && (sentOn(c).length || bounced(c))),
  );
  if (!started.length) return { kind: "none" };
  const channel = started.find((c) => !bounced(c) && sentOn(c)[0]?.step === 0);
  if (!channel) return { kind: "ended", reason: "the email bounced" };

  const sent = sentOn(channel);
  const first = sent[0]?.sentAt as Date;
  const last = sent.at(-1)?.sentAt as Date;
  const step = (sent.at(-1)?.step ?? 0) + 1;
  const day = cfg.days[step - 1];
  if (day == null) return { kind: "ended", reason: step === 1 ? "follow-ups are off" : "every follow-up was sent" };

  const same = drafts.filter((d) => d.channel === channel && d.step === step);
  if (same.some((d) => d.status === "pending")) return { kind: "in_progress", step, channel };
  const message = messages.find((m) => m.channel === channel && m.step === step);
  if (message) {
    return message.status === "queued" || message.status === "sending"
      ? { kind: "in_progress", step, channel }
      : { kind: "ended", reason: `follow-up ${step} was not sent (${message.status})` };
  }
  if (same.some((d) => d.status === "rejected")) return { kind: "ended", reason: `you rejected follow-up ${step}` };
  if (same.length) return { kind: "in_progress", step, channel }; // being written again

  const at = new Date(Math.max(first.getTime() + day * DAY_MS, last.getTime() + cfg.minGapDays * DAY_MS));
  const wait = at.getTime() - now.getTime();
  if (wait > 0) return { kind: "scheduled", step, channel, at };
  if (-wait > TOO_LATE_DAYS * DAY_MS) return { kind: "ended", reason: `follow-up ${step} is too late to send` };
  return { kind: "due", step, channel, at };
}
