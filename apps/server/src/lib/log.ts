import { maskContacts } from "@wbz/core";
import type { MiddlewareHandler } from "hono";

/**
 * Request log without query strings or bodies: search terms and form fields
 * can carry emails and phones, which must not reach logs.
 */
export const requestLog: MiddlewareHandler = async (c, next) => {
  const start = Date.now();
  await next();
  console.log(
    JSON.stringify({
      msg: "request",
      method: c.req.method,
      path: logPath(c.req.url),
      status: c.res.status,
      ms: Date.now() - start,
    }),
  );
};

/** Path only. The token in an opt-out link is a credential, so it is left out. */
export const logPath = (url: string) => new URL(url).pathname.replace(/^\/o\/.*/, "/o/:token");

export function logError(err: unknown, context: Record<string, unknown> = {}) {
  const e = err instanceof Error ? err : new Error(String(err));
  // Message and stack only; never the request body or row data. A failed query
  // or a mail server's answer quotes the values it was given, so contacts are masked.
  const stack = maskContacts(e.stack ?? "");
  console.error(JSON.stringify({ msg: "error", error: e.name, message: maskContacts(e.message), stack, ...context }));
}
