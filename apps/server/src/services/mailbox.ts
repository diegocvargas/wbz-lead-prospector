import {
  asksToStop,
  hashSuppressionKey,
  isAutoReply,
  isBounce,
  isHardBounce,
  messageIdsIn,
  repliedIds,
} from "@wbz/core";
import { companies, messages, suppressions } from "@wbz/db";
import { and, desc, eq, gte, inArray } from "drizzle-orm";
import { logError } from "../lib/log.ts";
import type { IncomingMail, MailCursor } from "../lib/mailbox.ts";
import { dispatch } from "./jobs.ts";
import { queueNotice } from "./notify.ts";
import { markBounced, markReplied } from "./outbox.ts";
import type { Runtime } from "./runtime.ts";
import { getState, setState } from "./state.ts";
import { optOutLead } from "./suppression.ts";

/**
 * Replies and bounces, read from the sending mailbox (ADR-0014). It decides
 * three things about a message, "replied", "bounced" or "asked to stop", and
 * stores no text: the conversation stays in the mailbox.
 */

const KEY = "mailbox";
const DAY_MS = 86_400_000;
/** Someone may answer from the address we wrote to without quoting us. Older mail than this is not about it. */
const FROM_MATCH_DAYS = 60;

interface MailboxState extends Record<string, unknown> {
  cursor?: MailCursor | null;
  /** When the current or last read started. */
  startedAt?: string;
  readAt?: string;
  failures?: number;
  lastError?: string | null;
}
export const mailboxState = (rt: Pick<Runtime, "db">) => getState<MailboxState>(rt.db, KEY);

/** Why replies are not being read, for the dashboard. Empty = they are. */
export function mailboxProblems(rt: Pick<Runtime, "settings">, state: MailboxState | null): string[] {
  if (!rt.settings.env.IMAP_URL) return ["IMAP_URL is not set, so you mark replies and bounces in the Outbox"];
  return state?.lastError ? [`the last read failed (${state.lastError})`] : [];
}

export async function mailboxTick(rt: Runtime) {
  if (!rt.mailbox) return;
  const cfg = rt.settings.config.mailbox;
  const now = rt.now();
  const state = (await mailboxState(rt)) ?? {};
  if (state.startedAt && now.getTime() - new Date(state.startedAt).getTime() < cfg.pollMinutes * 60_000 - 5_000) return;
  const started = { ...state, startedAt: now.toISOString() };
  await setState(rt.db, KEY, started);

  // A read that fails starts over from the old cursor: handling a message twice changes nothing.
  let cursor = state.cursor ?? null;
  try {
    cursor = await rt.mailbox.read(
      { cursor, since: new Date(now.getTime() - cfg.firstReadDays * DAY_MS), limit: cfg.maxMessagesPerRead },
      (mail) => handleMail(rt, mail),
    );
    await setState(rt.db, KEY, { ...started, cursor, readAt: rt.now().toISOString(), failures: 0, lastError: null });
  } catch (err) {
    const failures = (state.failures ?? 0) + 1;
    logError(err, { step: "mailbox" });
    // The class only: a server's answer can echo the address.
    const e = err as { code?: string; name?: string; authenticationFailed?: boolean } | null;
    const lastError = e?.authenticationFailed ? "login refused" : (e?.code ?? e?.name ?? "Error");
    await setState(rt.db, KEY, { ...started, failures, lastError });
    // One failure is a hiccup. Three in a row, once a day, is worth a message.
    if (failures >= 3) {
      const id = await queueNotice(rt.db, rt, "problem", `mailbox:${now.toISOString().slice(0, 10)}`, {
        detail: "Não consigo ler a caixa de e-mail: respostas e pedidos de remoção podem estar passando.",
      });
      await dispatch(rt.queue, [id], { urgent: true });
    }
  }
}

/** Safe to repeat for the same message: every change checks the current state first. */
async function handleMail(rt: Runtime, mail: IncomingMail) {
  const own = rt.settings.config.brand.senderEmail;
  if (own && mail.from === own) return;
  if (isBounce(mail)) {
    const report = await mail.source();
    if (!isHardBounce(report)) return;
    const msg = await findMessage(rt, [...repliedIds(mail), ...messageIdsIn(report)], null);
    if (msg?.status !== "sent") return;
    await rt.db.transaction((tx) => markBounced(tx, msg, "The address does not exist or refused the email"));
    return;
  }
  const msg = await findMessage(rt, repliedIds(mail), mail.from);
  if (!msg) return;
  const auto = isAutoReply(mail);
  // The mail app's own "unsubscribe" button may send its message marked as automatic.
  const stop = asksToStop(mail.subject, auto ? "" : await mail.text().catch(() => ""));
  if (auto && stop !== "yes") return;

  const secret = rt.settings.env.SUPPRESSION_SECRET;
  const noticeId = await rt.db.transaction(async (tx) => {
    const [company] = await tx.select().from(companies).where(eq(companies.id, msg.companyId)).for("update");
    if (!company) return null;
    if (stop === "yes") {
      const reason = "asked to stop (email)";
      // They may answer from another address than the one we wrote to.
      for (const value of new Set([msg.recipient, mail.from ?? msg.recipient])) {
        const valueHash = await hashSuppressionKey({ kind: "email", value }, secret);
        await tx.insert(suppressions).values({ kind: "email", valueHash, reason }).onConflictDoNothing();
      }
      await optOutLead(tx, company.id, { secret, reason, actor: "system" });
      return null;
    }
    if (company.stage === "opted_out") return null;
    await markReplied(tx, company, msg, "system");
    return queueNotice(tx, rt, "new_reply", `email:${msg.id}:${mail.uid}`, {
      companyId: company.id,
      detail:
        stop === "maybe"
          ? "Respondeu o e-mail e pode estar pedindo para não receber mais. Leia na sua caixa."
          : "Respondeu o e-mail. A mensagem está na sua caixa.",
    });
  });
  await dispatch(rt.queue, [noticeId], { urgent: true });
}

async function findMessage(rt: Runtime, ids: string[], from: string | null) {
  if (ids.length) {
    const [byId] = await rt.db
      .select()
      .from(messages)
      .where(and(eq(messages.channel, "email"), inArray(messages.id, ids)))
      .orderBy(desc(messages.sentAt))
      .limit(1);
    if (byId) return byId;
  }
  if (!from) return null;
  const since = new Date(rt.now().getTime() - FROM_MATCH_DAYS * DAY_MS);
  const [byFrom] = await rt.db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.channel, "email"),
        eq(messages.recipient, from),
        eq(messages.status, "sent"),
        gte(messages.sentAt, since),
      ),
    )
    .orderBy(desc(messages.sentAt))
    .limit(1);
  return byFrom ?? null;
}
