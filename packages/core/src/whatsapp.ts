import { z } from "zod";
import { normalizePhone } from "./normalize.ts";

/** WhatsApp Cloud API: webhook shapes and signature, message payloads and the rules a reply must pass. Pure, no I/O. */

// ---- Webhook ---------------------------------------------------------------

/** `X-Hub-Signature-256: sha256=<hex HMAC of the raw body with the app secret>`. Compared in constant time by Web Crypto. */
export async function verifyMetaSignature(header: string | undefined, rawBody: string, secret: string) {
  const hex = /^sha256=([0-9a-f]{64})$/i.exec(header ?? "")?.[1];
  if (!hex) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "verify",
  ]);
  const signature = Uint8Array.from(hex.match(/../g) ?? [], (h) => Number.parseInt(h, 16));
  return crypto.subtle.verify("HMAC", key, signature, enc.encode(rawBody));
}

/**
 * Who wrote. Since usernames exist, Meta leaves the phone out for some people
 * and always sends a business-scoped user id (BSUID), so either can be missing
 * but never both.
 */
export interface WaIdentity {
  /** Digits as Meta sends them, which is also how a reply must be addressed. */
  waId: string | null;
  /** e.g. "BR.13491208655302741918" */
  userId: string | null;
}

export interface WaInbound {
  kind: "message";
  id: string;
  from: WaIdentity;
  profileName: string | null;
  at: Date;
  text: string;
  /** False for audio, images and anything else the bot can't read. */
  readable: boolean;
  /** What we put behind the button or row the person tapped. */
  tapped: string | null;
}

/** The person's number or user id changed. */
export interface WaIdentityChange {
  kind: "identity";
  previousUserId: string;
  now: WaIdentity;
}

export interface WaStatus {
  id: string;
  status: "sent" | "delivered" | "read" | "failed";
  errorCode: number | null;
}

const id = z.string().min(1).max(256);
const waId = z.string().regex(/^\d{6,20}$/);
const userId = z.string().regex(/^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/);
const reply = z.object({ id, title: z.string().max(200) });
const captioned = z.object({ caption: z.string().max(4096).optional() }).optional();

const messageSchema = z.object({
  id,
  from: waId.optional(),
  from_user_id: userId.optional(),
  timestamp: z.string().regex(/^\d{9,11}$/),
  type: z.string().max(40),
  text: z.object({ body: z.string().max(10_000) }).optional(),
  interactive: z.object({ button_reply: reply.optional(), list_reply: reply.optional() }).optional(),
  /** A quick reply of a template. */
  button: z.object({ payload: z.string().max(256).optional(), text: z.string().max(200) }).optional(),
  image: captioned,
  video: captioned,
  document: captioned,
  system: z
    .object({ user_id: userId.optional(), previous_user_id: userId.optional(), wa_id: waId.optional() })
    .optional(),
});

const statusSchema = z.object({
  id,
  status: z.enum(["sent", "delivered", "read", "failed"]),
  errors: z.array(z.object({ code: z.number().int() })).optional(),
});

const envelopeSchema = z.object({
  object: z.literal("whatsapp_business_account"),
  entry: z.array(
    z.object({
      changes: z.array(
        z.object({
          field: z.string(),
          value: z
            .object({
              metadata: z.object({ phone_number_id: z.string() }).optional(),
              contacts: z.array(z.unknown()).optional(),
              messages: z.array(z.unknown()).optional(),
              statuses: z.array(z.unknown()).optional(),
            })
            .loose(),
        }),
      ),
    }),
  ),
});
const contactSchema = z.object({
  profile: z.object({ name: z.string().max(200).optional() }).optional(),
  wa_id: waId.optional(),
  user_id: userId.optional(),
});

const MEDIA_LABEL: Record<string, string> = {
  audio: "áudio",
  image: "imagem",
  video: "vídeo",
  document: "documento",
  sticker: "figurinha",
  location: "localização",
  contacts: "contato",
};
/** Nothing to answer: a reaction, an edit or a deletion. */
const SILENT_TYPES = ["reaction", "edit", "revoke"];

export interface WaWebhook {
  events: (WaInbound | WaIdentityChange)[];
  statuses: WaStatus[];
  /** Items whose shape we don't know. They are skipped, never an error: Meta would resend them for days. */
  skipped: number;
}

/** Null when the body is not a WhatsApp webhook at all. Events of other phone numbers are left out. */
export function parseWhatsAppWebhook(body: unknown, phoneNumberId: string): WaWebhook | null {
  const envelope = envelopeSchema.safeParse(body);
  if (!envelope.success) return null;
  const out: WaWebhook = { events: [], statuses: [], skipped: 0 };
  for (const change of envelope.data.entry.flatMap((e) => e.changes)) {
    const v = change.value;
    if (change.field !== "messages" || v.metadata?.phone_number_id !== phoneNumberId) continue;
    const people = (v.contacts ?? []).flatMap((c) => {
      const p = contactSchema.safeParse(c);
      return p.success ? [p.data] : [];
    });
    for (const raw of v.messages ?? []) {
      const parsed = messageSchema.safeParse(raw);
      if (!parsed.success) {
        out.skipped++;
        continue;
      }
      const m = parsed.data;
      if (SILENT_TYPES.includes(m.type)) continue;
      if (m.type === "system") {
        const s = m.system;
        if (s?.previous_user_id && (s.user_id || s.wa_id)) {
          out.events.push({
            kind: "identity",
            previousUserId: s.previous_user_id,
            now: { waId: s.wa_id ?? null, userId: s.user_id ?? null },
          });
        }
        continue;
      }
      const person =
        people.find((p) => (m.from && p.wa_id === m.from) || (m.from_user_id && p.user_id === m.from_user_id)) ??
        (people.length === 1 ? people[0] : undefined);
      const from = { waId: m.from ?? person?.wa_id ?? null, userId: m.from_user_id ?? person?.user_id ?? null };
      if (!from.waId && !from.userId) {
        out.skipped++;
        continue;
      }
      out.events.push({
        kind: "message",
        id: m.id,
        from,
        profileName: person?.profile?.name?.trim() || null,
        at: new Date(Number(m.timestamp) * 1000),
        ...contentOf(m),
      });
    }
    for (const raw of v.statuses ?? []) {
      const s = statusSchema.safeParse(raw);
      if (s.success)
        out.statuses.push({ id: s.data.id, status: s.data.status, errorCode: s.data.errors?.[0]?.code ?? null });
    }
  }
  return out;
}

function contentOf(m: z.infer<typeof messageSchema>): Pick<WaInbound, "text" | "readable" | "tapped"> {
  const tap = m.interactive?.button_reply ?? m.interactive?.list_reply;
  if (tap) return { text: tap.title, readable: true, tapped: tap.id };
  if (m.button) return { text: m.button.text, readable: true, tapped: m.button.payload ?? null };
  if (m.text?.body.trim()) return { text: m.text.body.trim(), readable: true, tapped: null };
  const caption = (m.image ?? m.video ?? m.document)?.caption?.trim();
  const label = `[${MEDIA_LABEL[m.type] ?? "mensagem não suportada"}]`;
  return { text: caption ? `${label} ${caption}` : label, readable: Boolean(caption), tapped: null };
}

/**
 * E.164 of a wa_id. Older Brazilian accounts come without the ninth digit
 * (55 54 9999-0000), so it is put back: leads and opt-outs hold the full number.
 */
export function waIdToE164(waIdDigits: string | null): string | null {
  if (!waIdDigits) return null;
  const old = /^55(\d{2})([6-9]\d{7})$/.exec(waIdDigits);
  return normalizePhone(old ? `+55${old[1]}9${old[2]}` : `+${waIdDigits}`);
}

/** Tracking code of our wa.me links: "[ref:A7K2BC]". */
export function findRefCode(text: string): string | null {
  return /\bref:\s*([A-Z0-9]{4,12})\b/i.exec(text)?.[1]?.toUpperCase() ?? null;
}

/**
 * A message that is only a stop word opts out without asking the model.
 * Anything less clear ("não quero", which can answer a question) is the model's call.
 */
export function isStopWord(text: string): boolean {
  return /^(pare|parar|sair|stop|remover|remova|descadastrar|descadastre)$/.test(
    text
      .trim()
      .toLowerCase()
      .replace(/[.!\s]+$/, ""),
  );
}

// ---- Window ----------------------------------------------------------------

const WINDOW_MS = 24 * 3_600_000;
/** When the 24h customer service window closes. Outside it only approved templates may go. */
export const windowClosesAt = (lastInboundAt: Date | null) =>
  lastInboundAt ? new Date(lastInboundAt.getTime() + WINDOW_MS) : null;
/** Closed a minute early, so a message never arrives late. */
export const windowOpen = (lastInboundAt: Date | null, now: Date) =>
  (windowClosesAt(lastInboundAt)?.getTime() ?? 0) - 60_000 > now.getTime();

// ---- Outgoing messages -----------------------------------------------------

export interface WaChoice {
  title: string;
  /** Comes back when it is tapped, e.g. the slot's time. */
  value: string;
}

export type WaContent =
  | { type: "text"; text: string }
  | { type: "choices"; text: string; choices: WaChoice[] }
  | {
      type: "template";
      /** What the dashboard shows; the approved template holds the real text. */
      text: string;
      name: string;
      language: string;
      params: string[];
      /** Payload of the template's first quick reply button. */
      buttonPayload: string | null;
    };

export const WA_LIMITS = {
  text: 4096,
  choicesText: 1024,
  buttons: 3,
  buttonTitle: 20,
  rows: 10,
  rowTitle: 24,
} as const;

const fitsButtons = (choices: WaChoice[]) =>
  choices.length <= WA_LIMITS.buttons && choices.every((c) => c.title.length <= WA_LIMITS.buttonTitle);

/** Body of POST /{phone-number-id}/messages. The phone wins when both identities are known, as Meta does. */
export function buildWaPayload(to: WaIdentity, content: WaContent) {
  const address = to.waId ? { to: to.waId } : { recipient: to.userId };
  const base = { messaging_product: "whatsapp", recipient_type: "individual", ...address };
  if (content.type === "text") return { ...base, type: "text", text: { body: content.text, preview_url: true } };
  if (content.type === "template") {
    return {
      ...base,
      type: "template",
      template: {
        name: content.name,
        language: { code: content.language },
        components: [
          { type: "body", parameters: content.params.map((text) => ({ type: "text", text })) },
          ...(content.buttonPayload
            ? [
                {
                  type: "button",
                  sub_type: "quick_reply",
                  index: "0",
                  parameters: [{ type: "payload", payload: content.buttonPayload }],
                },
              ]
            : []),
        ],
      },
    };
  }
  const body = { text: content.text };
  return {
    ...base,
    type: "interactive",
    interactive: fitsButtons(content.choices)
      ? {
          type: "button",
          body,
          action: { buttons: content.choices.map((c) => ({ type: "reply", reply: { id: c.value, title: c.title } })) },
        }
      : {
          type: "list",
          body,
          action: {
            button: "Ver opções",
            sections: [{ title: "Opções", rows: content.choices.map((c) => ({ id: c.value, title: c.title })) }],
          },
        },
  };
}

const URL_LIKE = /(?:https?:\/\/|www\.)[^\s<>()"']+/gi;

/** Rules for a reply the bot wrote. Returns problems for the model to fix, or an empty list. */
export function checkReply(r: { text: string; choices: WaChoice[] }, allowedHosts: string[]): string[] {
  const problems: string[] = [];
  const max = r.choices.length ? WA_LIMITS.choicesText : 1200;
  if (!r.text.trim()) problems.push("text is empty");
  if (r.text.length > max) problems.push(`text is longer than ${max} characters`);
  if (r.choices.length > WA_LIMITS.rows) problems.push(`more than ${WA_LIMITS.rows} choices`);
  if (r.choices.some((c) => !c.title.trim() || c.title.length > WA_LIMITS.rowTitle)) {
    problems.push(`a choice title is empty or longer than ${WA_LIMITS.rowTitle} characters`);
  }
  if (r.choices.some((c) => c.value.length > 200)) problems.push("a choice value is longer than 200 characters");
  const unique = (key: "title" | "value") => new Set(r.choices.map((c) => c[key])).size === r.choices.length;
  if (!unique("title") || !unique("value")) problems.push("choices repeat a title or a value");
  for (const url of r.text.match(URL_LIKE) ?? []) {
    const full = /^https?:/i.test(url) ? url : `https://${url}`;
    const host = URL.canParse(full) ? new URL(full).hostname.replace(/^www\./, "").toLowerCase() : "";
    if (!allowedHosts.includes(host)) problems.push(`link not allowed: ${url.slice(0, 80)}`);
  }
  return problems;
}

/** Hide phones and emails inside free text, e.g. a transcript that goes to the dashboard assistant. */
export const maskContacts = (text: string) =>
  text.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[e-mail]").replace(/\+?\d[\d\s().-]{7,}\d/g, "[número]");
