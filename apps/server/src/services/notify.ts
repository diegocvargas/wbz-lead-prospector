import { maskContacts, type NotifyEvent, slotLabel } from "@wbz/core";
import { calls, companies, type DbOrTx } from "@wbz/db";
import { eq } from "drizzle-orm";
import { digestLines } from "./digest.ts";
import { enqueue } from "./jobs.ts";
import { inDemo, type Runtime } from "./runtime.ts";

/**
 * Messages to the operator (Telegram or email), never to a lead. They carry
 * the business name, a reason and a link, not the conversation.
 */

const TITLE: Record<NotifyEvent, string> = {
  new_reply: "💬 Nova resposta",
  qualified: "⭐ Lead qualificado",
  call_booked: "📅 Conversa agendada",
  call_changed: "📅 Mudança em uma conversa agendada",
  handoff: "🙋 Precisa de você",
  waiting_message: "💬 Mensagem esperando sua resposta",
  problem: "⚠️ Algo falhou",
  daily_digest: "☀️ Resumo do dia",
};

export interface Notice {
  companyId?: string;
  conversationId?: string;
  callId?: string;
  detail?: string;
}

export function notificationBlockers(rt: Pick<Runtime, "settings" | "email">): string[] {
  if (inDemo(rt)) return [];
  const { env, config } = rt.settings;
  const { channel, email } = config.notifications;
  if (channel === "none") return ["notifications.channel is not set in APP_CONFIG"];
  if (channel === "telegram") {
    return env.TELEGRAM_BOT_TOKEN ? [] : ["TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are not set"];
  }
  return [
    ...(rt.email ? [] : ["SMTP_URL is not set"]),
    ...(config.brand.senderEmail ? [] : ["brand.senderEmail is not set in APP_CONFIG"]),
    ...(email ? [] : ["notifications.email is not set in APP_CONFIG"]),
  ];
}

/** Queue a notice (same key = same notice). Dispatch the returned job after commit. */
export async function queueNotice(
  tx: DbOrTx,
  rt: Pick<Runtime, "settings">,
  event: NotifyEvent,
  key: string,
  notice: Notice,
): Promise<string | null> {
  const { channel, events } = rt.settings.config.notifications;
  if (channel === "none" || !events.includes(event)) return null;
  const job = await enqueue(tx, null, {
    kind: "notify",
    key: `notify:${event}:${key}`,
    payload: { event, ...notice, ...(notice.detail ? { detail: maskContacts(notice.detail).slice(0, 300) } : {}) },
    maxAttempts: rt.settings.config.jobs.maxAttempts,
  });
  return job.id;
}

export async function runNotify(rt: Runtime, payload: Record<string, unknown>) {
  const event = payload.event as NotifyEvent;
  const n = payload as Notice;
  if (event === "daily_digest") return deliver(rt, TITLE[event], await digestLines(rt));
  const [company] = n.companyId
    ? await rt.db.select({ name: companies.name }).from(companies).where(eq(companies.id, n.companyId))
    : [];
  // Deleted since: nothing to say about it any more.
  if (n.companyId && !company) return;
  const [call] = n.callId ? await rt.db.select().from(calls).where(eq(calls.id, n.callId)) : [];
  const base = rt.settings.env.PUBLIC_BASE_URL;
  const path = n.conversationId
    ? `/conversations/${n.conversationId}`
    : n.callId
      ? "/calls"
      : n.companyId
        ? `/leads/${n.companyId}`
        : null;
  await deliver(
    rt,
    TITLE[event],
    [company?.name, call && slotLabel(call.startsAt), n.detail, base && path && `${base}${path}`].filter(
      (l): l is string => Boolean(l),
    ),
  );
}

/** The Settings button. */
export async function sendTestNotice(rt: Runtime): Promise<{ ok: boolean; text: string }> {
  const [blocker] = notificationBlockers(rt);
  if (blocker) return { ok: false, text: `Notifications are off: ${blocker}.` };
  try {
    await deliver(rt, "✅ Teste", ["As notificações do Prospector estão funcionando."]);
    return { ok: true, text: "Test sent. Check your phone or inbox." };
  } catch (err) {
    return { ok: false, text: err instanceof Error ? err.message : "The test failed." };
  }
}

async function deliver(rt: Runtime, title: string, lines: string[]) {
  const [blocker] = notificationBlockers(rt);
  if (blocker) throw new Error(`Notifications are off: ${blocker}`);
  const { env, config } = rt.settings;
  const text = [title, ...lines].join("\n");
  if (config.notifications.channel === "telegram") {
    let status: number;
    try {
      const res = await rt.http(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(config.notifications.timeoutMs),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, link_preview_options: { is_disabled: true } }),
      });
      status = res.status;
      await res.body?.cancel();
    } catch {
      // The original error may carry the URL, and the token is in it.
      throw new Error("Could not reach Telegram");
    }
    if (status !== 200) throw new Error(`Telegram answered HTTP ${status}`);
    return;
  }
  const sender = config.brand.senderEmail as string;
  await rt.email?.send({
    from: { name: "Prospector", address: sender },
    replyTo: sender,
    to: config.notifications.email as string,
    subject: `${title}${lines[0] ? `: ${lines[0]}` : ""}`.replace(/[\r\n]+/g, " ").slice(0, 150),
    text,
    messageId: `<${crypto.randomUUID()}@${sender.split("@")[1]}>`,
    headers: { "Auto-Submitted": "auto-generated" },
  });
}
