import { isStopWord } from "./whatsapp.ts";

/** Reading the sending mailbox: what an incoming email is. Pure rules, no text is kept. */

export interface MailHeaders {
  from: string | null;
  subject: string;
  /** Raw values, lowercase names. */
  headers: Record<string, string>;
}

const get = (m: MailHeaders, name: string) => m.headers[name] ?? "";

/** Our Message-ID is `<message uuid@sender domain>`; replies carry it in these two headers. */
export function messageIdsIn(text: string): string[] {
  return [
    ...new Set(
      (text.match(/<([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})@[^>\s]+>/gi) ?? []).map((m) =>
        m.slice(1, 37).toLowerCase(),
      ),
    ),
  ];
}
export const repliedIds = (m: MailHeaders) => messageIdsIn(`${get(m, "in-reply-to")} ${get(m, "references")}`);

export const isBounce = (m: MailHeaders) =>
  /multipart\/report/i.test(get(m, "content-type")) ||
  /^(mailer-daemon|postmaster)@/i.test(m.from ?? "") ||
  (get(m, "return-path").trim() === "<>" &&
    /undeliver|delivery status|returned|n[ãa]o entregue|falha na entrega/i.test(m.subject));

/** "Failed", not "delayed": a server that is still trying has not refused anything. */
export const isHardBounce = (report: string) =>
  /^status:\s*5\./im.test(report) || (/^action:\s*failed/im.test(report) && !/^status:\s*4\./im.test(report));

/** Holiday notices and the like: not an answer. */
export const isAutoReply = (m: MailHeaders) =>
  (get(m, "auto-submitted") !== "" && !/^no\b/i.test(get(m, "auto-submitted").trim())) ||
  Boolean(get(m, "x-autoreply") || get(m, "x-autorespond")) ||
  /auto_reply|bulk|junk|list/i.test(get(m, "precedence")) ||
  /^(resposta autom[áa]tica|automatic reply|auto(matic)?[ -]?reply|out of office|fora do escrit[óo]rio|aus[êe]ncia)/i.test(
    m.subject,
  );

/** What the person typed, without the message they answered (whose footer says "remover"). */
export function newText(text: string): string {
  const lines: string[] = [];
  // Gmail may wrap "Em …, Fulano <a@b> escreveu:" after the address.
  const joined = text.replace(/\r\n?/g, "\n").replace(/>\s*\n\s*(escreveu|wrote):/gi, "> $1:");
  for (const line of joined.split("\n")) {
    if (/^\s*>/.test(line)) break;
    if (/^\s*(em|on)\b.{5,200}\b(escreveu|wrote):?\s*$/i.test(line)) break;
    if (
      /^\s*(-{2,}\s*(mensagem original|original message|forwarded message|mensagem encaminhada)|_{5,}|(de|from):\s.+@)/i.test(
        line,
      )
    )
      break;
    lines.push(line);
  }
  return lines.join("\n").trim();
}

const ASKS_TO_STOP =
  /\b(remov(?:er|a|am|e)|descadastr\w+|unsubscribe|n[ãa]o (?:me )?(?:envi|mand)\w+ mais|par(?:e|em|ar) de (?:me )?(?:enviar|mandar))(?![\wÀ-ú])/i;

/**
 * `yes`: opted out, applied at once. `maybe`: a long message with those words
 * ("remover um plugin"?), so outreach stops as for any reply and the operator
 * is told to look.
 */
export function asksToStop(subject: string, text: string): "yes" | "maybe" | "no" {
  if (/^\s*(remover|unsubscribe|descadastrar)\s*$/i.test(subject)) return "yes";
  const typed = newText(text);
  const first = typed.split("\n").find((l) => l.trim()) ?? "";
  if (isStopWord(first)) return "yes";
  if (!ASKS_TO_STOP.test(typed)) return "no";
  return typed.split(/\s+/).length <= 15 ? "yes" : "maybe";
}
