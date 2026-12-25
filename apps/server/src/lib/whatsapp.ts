import { buildWaPayload, type WaContent, type WaIdentity } from "@wbz/core";
import { z } from "zod";
import type { Runtime } from "../services/runtime.ts";

/**
 * - rejected: Meta refused it for good (closed window, bad number).
 * - transient: it certainly did not go out; safe to retry.
 * - unknown: it may have gone out. Never retried automatically.
 */
export class WhatsAppError extends Error {
  constructor(
    readonly kind: "rejected" | "transient" | "unknown",
    message: string,
  ) {
    super(message);
    this.name = "WhatsAppError";
  }
}

const sentSchema = z.object({ messages: z.array(z.object({ id: z.string() })).min(1) });
const errorSchema = z.object({ error: z.object({ code: z.number() }) });

/** Rate limits and Meta's own temporary failures. */
const RETRY_CODES = [1, 2, 4, 80007, 130429, 131000, 131016, 131048, 131056, 131057, 133004];

type Rt = Pick<Runtime, "settings" | "http">;

async function post(rt: Rt, body: unknown): Promise<unknown> {
  const { env, config } = rt.settings;
  if (!env.WHATSAPP_ACCESS_TOKEN) throw new WhatsAppError("rejected", "WhatsApp is not configured");
  const url = `https://graph.facebook.com/${config.whatsapp.graphVersion}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`;
  let res: Response;
  try {
    res = await rt.http(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(config.whatsapp.timeoutMs),
      headers: { Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new WhatsAppError("unknown", "The connection to WhatsApp dropped while sending");
  }
  const answer: unknown = await res.json().catch(() => null);
  if (res.ok) return answer;
  // Only the code: Meta's message can quote the number.
  const code = errorSchema.safeParse(answer).data?.error.code;
  const detail = `HTTP ${res.status}${code == null ? "" : `, code ${code}`}`;
  if (res.status === 401 || code === 190) {
    throw new WhatsAppError("transient", `WhatsApp refused the access token (${detail})`);
  }
  if (res.status === 429 || res.status >= 500 || (code != null && RETRY_CODES.includes(code))) {
    throw new WhatsAppError("transient", `WhatsApp asked to try later (${detail})`);
  }
  throw new WhatsAppError("rejected", `WhatsApp refused the message (${detail})`);
}

/** Send one message and return Meta's id for it. */
export async function sendWhatsApp(rt: Rt, to: WaIdentity, content: WaContent): Promise<string> {
  const answer = sentSchema.safeParse(await post(rt, buildWaPayload(to, content)));
  const id = answer.data?.messages[0]?.id;
  if (!id) throw new WhatsAppError("unknown", "WhatsApp accepted the message but sent no id");
  return id;
}

/** Blue ticks and "typing…" while the reply is written. A courtesy, so failures are ignored. */
export async function markReadAndTyping(rt: Rt, waMessageId: string): Promise<void> {
  await post(rt, {
    messaging_product: "whatsapp",
    status: "read",
    message_id: waMessageId,
    typing_indicator: { type: "text" },
  }).catch(() => {});
}
