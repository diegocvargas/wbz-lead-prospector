import { z } from "zod";
import type { AppConfig } from "./config.ts";
import { classifyUrl } from "./normalize.ts";
import type { Channel } from "./stages.ts";

/** Pure rules for outreach text: tracking link, limits, link allowlist, email footer. */

/** The model writes this token; code swaps in the real link, so the model can never alter a URL. */
export const LINK_PLACEHOLDER = "{{WHATSAPP_LINK}}";

/** No 0/O/1/I/L: people may retype it. 31^6 ≈ 887 million codes. */
const REF_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export function newRefCode(length = 6): string {
  let out = "";
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) {
      // Rejection sampling keeps the code uniform.
      if (b < 248 && out.length < length) out += REF_ALPHABET[b % 31];
    }
  }
  return out;
}

const CHANNEL_PHRASE: Record<Channel, string> = {
  email: "pelo e-mail",
  instagram_dm: "pelo Instagram",
  linkedin_note: "pelo LinkedIn",
};

export function whatsappLink(brand: AppConfig["brand"], channel: Channel, refCode: string): string {
  if (!brand.whatsappNumber) throw new Error("brand.whatsappNumber is not set");
  const text = `Oi! Vim ${CHANNEL_PHRASE[channel]} da ${brand.name} [ref:${refCode}]`;
  return `https://wa.me/${brand.whatsappNumber.slice(1)}?text=${encodeURIComponent(text)}`;
}

const variantSchema = z.object({
  subject: z.string().nullable(),
  body: z.string().min(1),
  angle: z.string(),
  findings_used: z.array(z.string()),
  rationale: z.string(),
});
/** What Sonnet returns (prompts/outreach-draft.md): two versions with different angles. */
export const draftOutputSchema = z.object({ version_a: variantSchema, version_b: variantSchema });
export type DraftVariant = z.infer<typeof variantSchema>;

export interface DraftIssue {
  /** `error` blocks approval, `warning` is shown to the operator. */
  level: "error" | "warning";
  message: string;
}

export interface DraftCheckInput {
  channel: Channel;
  subject: string | null;
  body: string;
  /** The exact wa.me link this draft must carry. */
  link: string;
  brand: AppConfig["brand"];
  limits: AppConfig["outreach"];
  /** Text the model was given; numbers outside it are flagged. Omit for text the operator wrote. */
  knownText?: string;
}

const URL_LIKE =
  /(?:https?:\/\/|www\.)[^\s<>()"']+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|br|io|me|ly|app|dev|site|online|link)(?:\/[^\s<>()"']*)?\b/gi;
/** An address on its own, not the "user@" part of a URL. */
const PLAIN_EMAIL = /(?<![\w./:@+-])[\w.+-]+@[\w.-]+/g;
export const countWords = (s: string) => s.split(/\s+/).filter(Boolean).length;
const host = (u: string) => {
  try {
    return new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
};

/** Rules every outgoing text must pass. Run on the model's output, on operator edits, and again before sending. */
export function checkDraft(d: DraftCheckInput): DraftIssue[] {
  const issues: DraftIssue[] = [];
  const error = (message: string) => issues.push({ level: "error", message });
  const warn = (message: string) => issues.push({ level: "warning", message });

  const body = d.body.trim();
  if (!body) {
    error("The message is empty.");
    return issues;
  }
  if (/\{\{|\}\}/.test(body + (d.subject ?? ""))) error("There is an unfilled {{placeholder}} in the text.");
  if (!body.includes(d.link)) error("The WhatsApp link with this draft's tracking code is missing.");
  const rest = body.split(d.link).join(" ");
  const brandHost = host(d.brand.websiteUrl);
  for (const url of `${d.subject ?? ""} ${rest}`.replace(PLAIN_EMAIL, " ").match(URL_LIKE) ?? []) {
    if (host(url) !== brandHost)
      error(`Link not allowed: ${url.slice(0, 80)}. Only the WhatsApp link and ${brandHost} are.`);
  }

  const words = countWords(rest);
  if (d.channel === "email") {
    if (!d.subject?.trim()) error("The email has no subject.");
    else {
      if (/[\r\n]/.test(d.subject)) error("The subject must be a single line.");
      if (countWords(d.subject.replace(/^re:\s*/i, "")) > d.limits.subjectMaxWords)
        warn(`Subject has more than ${d.limits.subjectMaxWords} words.`);
    }
    if (words > d.limits.emailMaxWords) warn(`Email has ${words} words (limit ${d.limits.emailMaxWords}).`);
  } else if (d.channel === "instagram_dm") {
    if (words > d.limits.dmMaxWords) warn(`DM has ${words} words (limit ${d.limits.dmMaxWords}).`);
  } else if (body.length > d.limits.linkedinMaxChars) {
    error(`LinkedIn note has ${body.length} characters (limit ${d.limits.linkedinMaxChars}).`);
  }

  if (d.knownText != null) {
    const known = new Set(numbersIn(d.knownText));
    const invented = [...new Set(numbersIn(rest))].filter(
      (n) => !known.has(n) && !(Number(n) <= 10 && !n.includes(".")),
    );
    if (invented.length) warn(`Numbers not found in the lead's data: ${invented.join(", ")}. Check them.`);
  }
  return issues;
}

const numbersIn = (s: string) => (s.match(/\d+(?:[.,]\d+)*/g) ?? []).map((n) => n.replace(",", "."));
export const hasErrors = (issues: DraftIssue[]) => issues.some((i) => i.level === "error");

const OPT_OUT_LINE = "Se não fizer sentido, é só responder 'remover' que não envio mais nada.";

/** The signature and opt-out are added by code to every email, so no edit can drop them. */
export function emailFooter(brand: AppConfig["brand"], optOutUrl: string): string {
  return [
    "--",
    `${brand.operatorName} · ${brand.name}`,
    brand.websiteUrl,
    "",
    OPT_OUT_LINE,
    `Ou clique para não receber mais: ${optOutUrl}`,
  ].join("\n");
}

/** Where a lead can be reached. No phone or WhatsApp here on purpose: cold WhatsApp is not allowed. */
export function availableChannels(l: {
  email: string | null;
  instagramHandle: string | null;
  linkedinUrl: string | null;
}): Channel[] {
  const out: Channel[] = [];
  if (l.email) out.push("email");
  if (l.instagramHandle) out.push("instagram_dm");
  if (l.linkedinUrl && classifyUrl(l.linkedinUrl) === "linkedin") out.push("linkedin_note");
  return out;
}

const GENERIC_MAILBOX =
  /^(contato|atendimento|comercial|vendas|recepcao|secretaria|agendamento|agenda|clinica|consultorio|escritorio|loja|sac|info|hello|oi|ola|falecom|faleconosco|adm|administrativo|financeiro|contact)\b/;
const FREE_MAIL =
  /@(gmail|hotmail|outlook|yahoo|live|icloud|uol|bol|terra|ig|globo|msn|me|proton|protonmail|zipmail|r7)\./;
export const isFreeMail = (email: string) => FREE_MAIL.test(email);
const JUNK_MAIL =
  /@(example|exemplo|domain|dominio|email|sentry|wixpress|wix)\.|@.*\.(png|jpe?g|gif|webp|svg)$|^(no-?reply|exemplo|seuemail|email)@/;

/**
 * The business address to use among those published on its own site: a generic
 * mailbox on its domain, then any on its domain, then a free-mail one. An
 * address on someone else's domain (the web agency, a plugin) is never used.
 */
export function pickBusinessEmail(emails: string[], domain: string | null): string | null {
  const rank = (e: string) => {
    if (JUNK_MAIL.test(e)) return 0;
    const own = domain != null && (e.endsWith(`@${domain}`) || e.endsWith(`.${domain}`));
    if (own) return GENERIC_MAILBOX.test(e) ? 3 : 2;
    return FREE_MAIL.test(e) ? 1 : 0;
  };
  const best = emails.map((e) => ({ e, r: rank(e) })).sort((a, b) => b.r - a.r)[0];
  return best && best.r > 0 ? best.e : null;
}
