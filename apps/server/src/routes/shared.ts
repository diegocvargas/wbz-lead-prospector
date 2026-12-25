import type { Db } from "@wbz/db";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { EmailSender } from "../lib/email.ts";
import type { Settings } from "../lib/env.ts";
import type { MailboxReader } from "../lib/mailbox.ts";
import type { Prompts } from "../lib/prompts.ts";
import type { FetchLike, Resolver } from "../lib/safe-fetch.ts";
import type { JobQueue, Runtime } from "../services/runtime.ts";

export type AppEnv = {
  Variables: {
    db: Db;
    settings: Settings;
    rt: Runtime;
    /** Set by a route whose response streams: when it settles, the database may be closed. */
    streaming?: Promise<unknown>;
  };
};
export type App = Hono<AppEnv>;

/**
 * Per-request dependencies. Node reuses one pool; Workers open a Neon pool
 * per request and close it after the response.
 */
export type ResolveDeps = (c: { executionCtx?: unknown; env?: unknown }) => Promise<{
  db: Db;
  settings: Settings;
  release?: () => Promise<void>;
  queue?: JobQueue;
}>;

/** What the app needs from the outside besides the database; tests pass fixtures. */
export interface AppIo {
  http: FetchLike;
  resolve: Resolver;
  prompts: Prompts;
  email: EmailSender | null;
  mailbox?: MailboxReader | null;
}

const uuid = z.uuid();

export function idParam(value: string): string {
  if (!uuid.safeParse(value).success) throw new HTTPException(404, { message: "Not found" });
  return value;
}

export function nonEmpty(q: Record<string, string>) {
  return Object.fromEntries(Object.entries(q).filter(([, v]) => v !== ""));
}

export function definedOnly(o: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(o).filter((e): e is [string, string] => Boolean(e[1])));
}
