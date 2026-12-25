import { createHmac } from "node:crypto";
import type { Db } from "@wbz/db";
import { calls, companies, conversations, drafts, jobs, waMessages } from "@wbz/db";
import { asc, eq } from "drizzle-orm";
import { createApp } from "../src/app.tsx";
import { sweepJobs } from "../src/services/jobs.ts";
import { ManualQueue } from "../src/services/runtime.ts";
import { type Call, type ClaudeRequest, claudeMessage, drain, fakeHttp, json, makeRuntime, testIo } from "./fakes.ts";

/** WhatsApp, Google Calendar, Cal.com, Telegram and Claude, faked and stateful, around the real app. */

export const ORIGIN = "http://localhost";
export const NUMBER_ID = "123456789012345";
export const APP_SECRET = "meta-app-secret-0123456789";
export const VERIFY = "verify-token-0123456789";
export const ANA = "555499990000";
export const ANA_E164 = "+5554999990000";
export const auth = { Authorization: `Basic ${btoa("diego:correct-horse-battery")}` };

export const CONFIG = {
  brand: { whatsappNumber: "+5554988880000", websiteUrl: "https://studio.test" },
  whatsapp: { replyDelaySeconds: 0, reminderTemplate: { name: "lembrete" } },
  booking: { provider: "google" },
  notifications: { channel: "telegram" },
  portfolio: [{ service: "website", title: "Clínica Exemplo", url: "https://exemplo.test/" }],
};
export const WA_ENV = {
  ANTHROPIC_API_KEY: "sk-ant-test-0123456789abcdef",
  OUTBOUND_ENABLED: "true",
  PUBLIC_BASE_URL: "https://app.test",
  WHATSAPP_PHONE_NUMBER_ID: NUMBER_ID,
  WHATSAPP_ACCESS_TOKEN: "EAAG-test-access-token-0123456789",
  WHATSAPP_APP_SECRET: APP_SECRET,
  WHATSAPP_VERIFY_TOKEN: VERIFY,
  GOOGLE_CALENDAR_CLIENT_ID: "client.apps.googleusercontent.com",
  GOOGLE_CALENDAR_CLIENT_SECRET: "google-secret-0123456789",
  GOOGLE_CALENDAR_REFRESH_TOKEN: "1//refresh-token-0123456789",
  TELEGRAM_BOT_TOKEN: `123456789:${"A".repeat(35)}`,
  TELEGRAM_CHAT_ID: "42",
};

export const use = (name: string, input: unknown = {}, id = `t_${name}_${Math.random()}`) => ({
  type: "tool_use",
  id,
  name,
  input,
});
export const say = (text: string, choices?: { title: string; value: string }[]) =>
  use("reply", { text, ...(choices ? { choices } : {}) });
type Turn = unknown[] | ((req: ClaudeRequest) => unknown[] | Response);

interface GoogleEvent {
  id: string;
  status: string;
  hangoutLink: string;
  htmlLink: string;
  start: { dateTime: string };
  end: { dateTime: string };
  [k: string]: unknown;
}

export function world(
  db: Db,
  over: { env?: Record<string, string | undefined>; config?: Record<string, unknown> } = {},
) {
  /** What the bot does, one entry per Claude call. When it runs out, it says "Certo!". */
  const script: Turn[] = [];
  const claude: ClaudeRequest[] = [];
  const sent: Record<string, unknown>[] = [];
  const notices: string[] = [];
  const events = new Map<string, GoogleEvent>();
  const google: Call[] = [];
  const state = {
    /** Answers of the WhatsApp API that replace a success, in order. */
    waFailures: [] as (() => Response)[],
    busy: [] as { start: string; end: string }[],
    calendarDown: false,
  };
  let n = 0;

  const { http, calls: requests } = fakeHttp([
    [
      "https://api.anthropic.com/v1/messages",
      (c) => {
        const req = JSON.parse(c.body ?? "{}") as ClaudeRequest;
        claude.push(req);
        const turn = script.shift() ?? [say("Certo!")];
        const out = typeof turn === "function" ? turn(req) : turn;
        if (out instanceof Response) return out;
        return claudeMessage(
          out,
          out.some((b) => (b as { type: string }).type === "tool_use") ? "tool_use" : "end_turn",
        );
      },
    ],
    [
      "https://graph.facebook.com/",
      (c) => {
        const body = JSON.parse(c.body ?? "{}");
        if (body.status === "read") return json({ success: true });
        const fail = state.waFailures.shift();
        if (fail) return fail();
        sent.push(body);
        return json({ messages: [{ id: `wamid.out.${++n}` }] });
      },
    ],
    ["https://oauth2.googleapis.com/token", () => json({ access_token: "at", expires_in: 3600 })],
    [
      "https://www.googleapis.com/calendar/v3/",
      (c) => {
        google.push(c);
        if (state.calendarDown) throw new TypeError("network");
        if (c.url.endsWith("/freeBusy")) return json({ calendars: { primary: { busy: state.busy } } });
        const id = decodeURIComponent(/\/events\/([^?]+)/.exec(c.url)?.[1] ?? "");
        const body = JSON.parse(c.body ?? "{}");
        if (c.method === "POST") {
          if (events.has(body.id)) return json({}, 409);
          const e = {
            ...body,
            status: "confirmed",
            hangoutLink: "https://meet.test/abc",
            htmlLink: "https://cal.test/e",
          };
          events.set(body.id, e);
          return json(e);
        }
        const e = events.get(id);
        if (!e) return json({}, 404);
        if (c.method === "PATCH") Object.assign(e, body);
        if (c.method === "DELETE") {
          events.delete(id);
          return new Response(null, { status: 204 });
        }
        return json(e);
      },
    ],
    [
      "https://api.telegram.org/",
      (c) => {
        notices.push(JSON.parse(c.body ?? "{}").text);
        return json({ ok: true });
      },
    ],
  ]);

  const all = { ...WA_ENV, APP_CONFIG: JSON.stringify({ ...CONFIG, ...over.config }), ...over.env };
  const env = Object.fromEntries(Object.entries(all).filter((e): e is [string, string] => e[1] !== undefined));
  const base = makeRuntime(db, http, env).rt;
  const queue = new ManualQueue();
  const rt = { ...base, queue };
  const app = createApp(rt.settings, async () => ({ db, settings: rt.settings, queue }), testIo(http));
  const get = (path: string) => app.request(`${ORIGIN}${path}`, { headers: auth });
  const post = (path: string, body: Record<string, string> = {}) =>
    app.request(`${ORIGIN}${path}`, {
      method: "POST",
      body: new URLSearchParams(body),
      headers: { ...auth, Origin: ORIGIN },
    });
  const run = () => drain(rt, queue);

  const deliver = (body: unknown, secret = APP_SECRET) => {
    const raw = JSON.stringify(body);
    const signature = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
    return app.request(`${ORIGIN}/webhooks/whatsapp`, {
      method: "POST",
      body: raw,
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": signature },
    });
  };
  const envelope = (value: Record<string, unknown>) => ({
    object: "whatsapp_business_account",
    entry: [
      { id: "1", changes: [{ field: "messages", value: { metadata: { phone_number_id: NUMBER_ID }, ...value } }] },
    ],
  });
  let m = 0;
  /** The person writes. Returns the message's id. */
  const write = async (
    text: string,
    o: { from?: string | null; userId?: string; name?: string; id?: string; at?: Date; tapped?: string } = {},
  ) => {
    const id = o.id ?? `wamid.in.${++m}`;
    const from = o.from === undefined ? ANA : o.from;
    const who = { ...(from ? { from } : {}), ...(o.userId ? { from_user_id: o.userId } : {}) };
    const res = await deliver(
      envelope({
        contacts: [
          {
            ...(from ? { wa_id: from } : {}),
            ...(o.userId ? { user_id: o.userId } : {}),
            profile: { name: o.name ?? "Ana" },
          },
        ],
        messages: [
          {
            ...who,
            id,
            timestamp: String(Math.floor((o.at ?? new Date()).getTime() / 1000)),
            ...(o.tapped
              ? {
                  type: "interactive",
                  interactive: { type: "button_reply", button_reply: { id: o.tapped, title: text } },
                }
              : { type: "text", text: { body: text } }),
          },
        ],
      }),
    );
    if (res.status !== 200) throw new Error(`webhook answered ${res.status}`);
    return id;
  };
  /** The person writes and every job runs. */
  const talk = async (text: string, o?: Parameters<typeof write>[1]) => {
    await write(text, o);
    await run();
  };

  return {
    app,
    rt,
    queue,
    get,
    post,
    run,
    script,
    claude,
    sent,
    notices,
    events,
    google,
    requests,
    state,
    deliver,
    envelope,
    write,
    talk,
    page: async (path: string) => (await get(path)).text(),
    /** The clock reached this time: the sweep hands out what is due. */
    sweep: async () => {
      await sweepJobs(rt);
      await run();
    },
    texts: () => sent.map((s) => textOf(s)),
    thread: async () => (await db.select().from(conversations).orderBy(asc(conversations.createdAt)))[0],
    messages: () => db.select().from(waMessages).orderBy(asc(waMessages.seq)),
    calls: () => db.select().from(calls).orderBy(asc(calls.startsAt)),
    jobs: (kind: (typeof jobs.$inferSelect)["kind"]) => db.select().from(jobs).where(eq(jobs.kind, kind)),
    lead: async (id: string) => (await db.select().from(companies).where(eq(companies.id, id)))[0],
  };
}

function textOf(p: Record<string, unknown>): string {
  const x = p as {
    text?: { body: string };
    interactive?: { body: { text: string } };
    template?: { name: string };
  };
  return x.text?.body ?? x.interactive?.body.text ?? `template:${x.template?.name}`;
}

/** A lead we contacted by email, with a tracking code. */
export async function contacted(db: Db, over: Partial<typeof companies.$inferInsert> = {}, ref = "A7K2BC") {
  const [c] = await db
    .insert(companies)
    .values({
      name: "Clínica Sorriso",
      normalizedName: "clinica sorriso",
      matchName: "sorriso",
      source: "manual_form",
      city: "Chapecó",
      domain: "sorriso.test",
      websiteUrl: "https://sorriso.test/",
      email: "contato@sorriso.test",
      stage: "contacted",
      ...over,
    })
    .returning();
  const companyId = c?.id as string;
  await db.insert(drafts).values({
    companyId,
    generationId: crypto.randomUUID(),
    channel: "email",
    variant: "A",
    subject: "Oi",
    body: "Oi",
    originalSubject: "Oi",
    originalBody: "Oi",
    angle: "x",
    rationale: "x",
    findingsUsed: [],
    refCode: ref,
    model: "test",
    status: "approved",
  });
  return companyId;
}
