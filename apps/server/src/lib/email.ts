import nodemailer from "nodemailer";

export interface OutgoingEmail {
  from: { name: string; address: string };
  replyTo: string;
  to: string;
  subject: string;
  text: string;
  messageId: string;
  /** Message-IDs of the emails this one follows, oldest first. */
  references?: string[];
  headers: Record<string, string>;
}

export interface EmailSender {
  send(mail: OutgoingEmail): Promise<{ providerId: string | null }>;
}

/**
 * - rejected: the server refused this recipient or message for good (5xx).
 * - transient: it certainly did not go out; safe to retry.
 * - unknown: it may have gone out. Never retried automatically.
 */
export class EmailError extends Error {
  constructor(
    readonly kind: "rejected" | "transient" | "unknown",
    message: string,
  ) {
    super(message);
    this.name = "EmailError";
  }
}

/** Plain SMTP: any mailbox provider works, on Node and on Workers (ADR-0007). */
export function smtpSender(url: string, timeoutMs: number): EmailSender {
  const u = new URL(url);
  const secure = u.protocol === "smtps:";
  const hostname = u.hostname.replace(/^\[|\]$/g, "");
  const local = ["localhost", "127.0.0.1", "::1"].includes(hostname);
  return {
    async send(mail) {
      const transport = nodemailer.createTransport({
        host: hostname,
        port: Number(u.port) || (secure ? 465 : 587),
        secure,
        // Credentials and content never travel in clear text, except to a local test server.
        requireTLS: !secure && !local,
        ignoreTLS: !secure && local,
        ...(u.username ? { auth: { user: decodeURIComponent(u.username), pass: decodeURIComponent(u.password) } } : {}),
        connectionTimeout: timeoutMs,
        greetingTimeout: timeoutMs,
        socketTimeout: timeoutMs,
        disableFileAccess: true,
        disableUrlAccess: true,
      });
      try {
        const info = await transport.sendMail({
          from: mail.from,
          // As an object, so it is never parsed as a list of addresses.
          to: { name: "", address: mail.to },
          replyTo: mail.replyTo,
          subject: mail.subject,
          text: mail.text,
          messageId: mail.messageId,
          ...(mail.references?.length ? { inReplyTo: mail.references.at(-1), references: mail.references } : {}),
          headers: mail.headers,
        });
        return { providerId: info.messageId ?? null };
      } catch (err) {
        throw classifySmtpError(err);
      } finally {
        transport.close();
      }
    },
  };
}

/** Only the SMTP code and phase are kept: server replies can echo the address. */
export function classifySmtpError(err: unknown): EmailError {
  const e = err as { code?: string; command?: string; responseCode?: number };
  const code = e.responseCode;
  const command = String(e.command ?? "");
  const detail = [e.code, command, code].filter(Boolean).join(" ") || "SMTP error";
  if (e.code === "EAUTH") return new EmailError("transient", `SMTP login refused (${detail})`);
  // A numeric reply is a definite answer from the server.
  if (code && code >= 500) {
    return /RCPT|DATA/i.test(command) || e.code === "EENVELOPE" || e.code === "EMESSAGE"
      ? new EmailError("rejected", `Refused by the mail server (${detail})`)
      : new EmailError("transient", `SMTP server error (${detail})`);
  }
  if (code && code >= 400) return new EmailError("transient", `Mail server asked to retry (${detail})`);
  if (/^(CONN|EHLO|HELO|STARTTLS|AUTH|MAIL FROM|RCPT TO)/i.test(command) || e.code === "EDNS" || e.code === "ETLS") {
    return new EmailError("transient", `Could not reach the mail server (${detail})`);
  }
  return new EmailError("unknown", `The connection dropped while sending (${detail})`);
}
