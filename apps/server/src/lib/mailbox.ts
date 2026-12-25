import { type MailHeaders, pageText } from "@wbz/core";
import { ImapFlow, type MessageStructureObject } from "imapflow";

export interface MailCursor {
  /** Changes when the server renumbers the folder; the cursor is worthless then. */
  uidValidity: string;
  lastUid: number;
}

export interface IncomingMail extends MailHeaders {
  uid: number;
  /** The body, read only when asked for: most mail in the folder has nothing to do with us. */
  text(): Promise<string>;
  /** The start of the raw message, for delivery reports. */
  source(): Promise<string>;
}

export interface MailboxReader {
  /** Give `each` every message after the cursor, oldest first. Returns the cursor after the last one it accepted. */
  read(
    opts: { cursor: MailCursor | null; since: Date; limit: number },
    each: (mail: IncomingMail) => Promise<void>,
  ): Promise<MailCursor>;
}

const HEADERS = [
  "in-reply-to",
  "references",
  "content-type",
  "return-path",
  "auto-submitted",
  "x-autoreply",
  "x-autorespond",
  "precedence",
];
const MAX_TEXT = 64 * 1024;

/** Any mailbox with IMAP over TLS, on Node and on Workers. Read-only: nothing is marked as read, moved or deleted. */
export function imapReader(url: string, folder: string, timeoutMs: number): MailboxReader {
  const u = new URL(url);
  return {
    async read({ cursor, since, limit }, each) {
      const client = new ImapFlow({
        host: u.hostname,
        port: Number(u.port) || 993,
        secure: true,
        auth: { user: decodeURIComponent(u.username), pass: decodeURIComponent(u.password) },
        // Its log would carry addresses and subjects.
        logger: false,
        disableAutoIdle: true,
        connectionTimeout: timeoutMs,
        greetingTimeout: timeoutMs,
        socketTimeout: timeoutMs,
        maxLiteralSize: 8 * 1024 * 1024,
      });
      // Without a listener a dropped connection would crash the process; the pending command rejects anyway.
      client.on("error", () => {});
      try {
        await client.connect();
        const box = await client.mailboxOpen(folder, { readOnly: true });
        const uidValidity = String(box.uidValidity);
        const known = cursor?.uidValidity === uidValidity ? cursor.lastUid : null;
        const found = await client.search(known == null ? { since } : { uid: `${known + 1}:*` }, { uid: true });
        // "n:*" always includes the newest message, even when it is older than n.
        const uids = (found || []).filter((uid) => uid > (known ?? 0)).sort((a, b) => a - b);
        let lastUid = known ?? Math.max(0, (box.uidNext ?? 1) - 1);
        if (known == null && uids[0]) lastUid = uids[0] - 1;
        const next = (): MailCursor => ({ uidValidity, lastUid });
        for (const uid of uids.slice(0, limit)) {
          const msg = await client.fetchOne(
            String(uid),
            { envelope: true, headers: HEADERS, bodyStructure: true },
            { uid: true },
          );
          if (msg) {
            const part = async (id: string | undefined) => {
              const { content } = await client.download(String(uid), id, { uid: true, maxBytes: MAX_TEXT });
              return content ? await readAll(content) : "";
            };
            await each({
              uid,
              from: msg.envelope?.from?.[0]?.address?.toLowerCase() ?? null,
              subject: (msg.envelope?.subject ?? "").slice(0, 500),
              headers: parseHeaders(msg.headers?.toString("latin1") ?? ""),
              async text() {
                const found = textPart(msg.bodyStructure);
                if (!found) return "";
                const text = await part(found.id);
                return found.html ? pageText(text) : text;
              },
              source: () => part(undefined),
            });
          }
          lastUid = uid;
        }
        return next();
      } finally {
        await client.logout().catch(() => client.close());
      }
    },
  };
}

async function readAll(stream: AsyncIterable<unknown>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** The plain text part, or the HTML one when there is no other. Attachments don't count. */
function textPart(root: MessageStructureObject | undefined): { id: string; html: boolean } | null {
  const all: MessageStructureObject[] = [];
  const walk = (n: MessageStructureObject | undefined) => {
    if (!n || n.disposition === "attachment") return;
    all.push(n);
    n.childNodes?.forEach(walk);
  };
  walk(root);
  const hit = all.find((n) => n.type === "text/plain") ?? all.find((n) => n.type === "text/html");
  // A message with a single part has no number of its own; "1" names its body.
  return hit ? { id: hit.part ?? "1", html: hit.type === "text/html" } : null;
}

/** Header lines to an object, joining the folded ones. */
export function parseHeaders(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at > 0) out[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
  }
  return out;
}
