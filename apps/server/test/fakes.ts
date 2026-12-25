import { readFileSync } from "node:fs";
import { defaultConfig } from "@wbz/core";
import type { Db } from "@wbz/db";
import type { EmailSender, OutgoingEmail } from "../src/lib/email.ts";
import { loadSettings } from "../src/lib/env.ts";
import { loadPrompts } from "../src/lib/prompts-node.ts";
import { TokenBucket } from "../src/lib/rate-limit.ts";
import type { FetchLike, Resolver } from "../src/lib/safe-fetch.ts";
import { JOB_HANDLERS } from "../src/services/handlers.ts";
import { runJob } from "../src/services/jobs.ts";
import { ManualQueue, type Runtime } from "../src/services/runtime.ts";
import { SECRET, TEST_DB_URL } from "./helpers.ts";

export const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

export interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | null;
}

type Route = (call: Call) => Response | Promise<Response>;

/** A fetch that serves recorded fixtures and records every call. Unknown URLs fail loudly. */
export function fakeHttp(routes: [match: string | RegExp, route: Route][]) {
  const calls: Call[] = [];
  const http: FetchLike = async (input, init) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const call: Call = { method: init.method ?? "GET", url: input, headers, body: (init.body as string) ?? null };
    calls.push(call);
    for (const [match, route] of routes) {
      if (typeof match === "string" ? input.startsWith(match) : match.test(input)) return route(call);
    }
    throw new TypeError(`fetch failed: no fixture for ${input}`);
  };
  return { http, calls };
}

export const html = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", ...headers } });
export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Every *.test host is "public" except evil.test, which resolves to a private address. */
export const fakeResolver: Resolver = async (host) => (host === "evil.test" ? ["10.0.0.5"] : ["93.184.216.34"]);

/** The usual Google + website fixtures for one campaign run. */
export function googleAndSites() {
  return fakeHttp([
    [
      "https://places.googleapis.com/v1/places:searchText",
      (c) =>
        json(JSON.parse(fixture(JSON.parse(c.body ?? "{}").pageToken ? "places-page2.json" : "places-page1.json"))),
    ],
    ["https://places.googleapis.com/v1/places/", () => json(JSON.parse(fixture("place-details.json")))],
    ["https://www.googleapis.com/pagespeedonline/", () => json(JSON.parse(fixture("pagespeed.json")))],
    ["https://sorriso.test/pagina-quebrada", () => html("not found", 404)],
    [/^https:\/\/sorriso\.test\/(servicos|contato)$/, () => html("ok")],
    ["https://sorriso.test/", () => html(fixture("site-wordpress.html"))],
    ["https://loja-dental.test/", () => html(fixture("site-shopify.html"), 200, { "x-shopid": "1" })],
    ["https://optout.test/", () => html("<title>x</title>")],
  ]);
}

/** Records outgoing mail. Set `fail` to make the next sends throw. */
export function fakeEmail() {
  const sent: OutgoingEmail[] = [];
  const box: { sent: OutgoingEmail[]; fail: Error | null; sender: EmailSender } = {
    sent,
    fail: null,
    sender: {
      async send(mail) {
        if (box.fail) throw box.fail;
        sent.push(mail);
        return { providerId: "fake-1" };
      },
    },
  };
  return box;
}

export const testPrompts = loadPrompts();

/** What createApp needs besides the database, with no network and no mail server unless given. */
export const testIo = (http: FetchLike = fakeHttp([]).http, email: EmailSender | null = null) => ({
  http,
  resolve: fakeResolver,
  prompts: testPrompts,
  email,
});

export function makeRuntime(db: Db, http: FetchLike, extraEnv: Record<string, string> = {}) {
  const settings = loadSettings({
    DATABASE_URL: TEST_DB_URL,
    SUPPRESSION_SECRET: SECRET,
    ENVIRONMENT: "test",
    AUTH_MODE: "basic",
    BASIC_AUTH_USER: "diego",
    BASIC_AUTH_PASSWORD: "correct-horse-battery",
    GOOGLE_API_KEY: "test-google-key-0123456789",
    ...extraEnv,
  });
  const queue = new ManualQueue();
  const rt: Runtime = {
    db,
    settings: { ...settings, config: settings.config ?? defaultConfig },
    queue,
    http,
    resolve: fakeResolver,
    now: () => new Date(),
    placesLimiter: new TokenBucket(1000),
    prompts: testPrompts,
    email: null,
  };
  return { rt, queue };
}

/** Run queued jobs (and the jobs they queue) until nothing is left. Delayed retries are run too. */
export async function drain(rt: Runtime, queue: ManualQueue, maxRounds = 50) {
  for (let i = 0; i < maxRounds; i++) {
    const batch = queue.take();
    if (batch.length === 0) return;
    for (const { jobId } of batch) await runJob(rt, jobId, JOB_HANDLERS);
  }
  throw new Error("queue did not drain");
}

const API = "https://api.anthropic.com/v1/messages";
export const usage = {
  input_tokens: 1000,
  output_tokens: 200,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 500,
};

/** One Messages API answer. */
export const claudeMessage = (content: unknown[], stop_reason = "end_turn") =>
  json({ id: "msg_test", type: "message", role: "assistant", model: "test", content, stop_reason, usage });
export const claudeText = (value: unknown) =>
  claudeMessage([{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }]);

export interface ClaudeRequest {
  model: string;
  system: { text: string }[];
  messages: { role: string; content: unknown }[];
  tools?: { name: string }[];
  tool_choice?: { type: string };
  output_config?: { format?: { schema?: { properties?: Record<string, unknown> } } };
}

/** A fake Claude: `answer` gets the parsed request and its position. Other hosts still fail loudly. */
export function fakeClaude(answer: (req: ClaudeRequest, n: number) => Response) {
  const requests: ClaudeRequest[] = [];
  const { http, calls } = fakeHttp([
    [
      API,
      (c) => {
        const req = JSON.parse(c.body ?? "{}") as ClaudeRequest;
        requests.push(req);
        return answer(req, requests.length - 1);
      },
    ],
  ]);
  return { http, calls, requests };
}

export const wants = (req: ClaudeRequest, field: string) =>
  Boolean(req.output_config?.format?.schema?.properties?.[field]);

export const SCORE_ANSWER = {
  fit_adjust: 5,
  pay_adjust: -3,
  tier: "A",
  best_offer: "automation",
  one_line_reason: "Clínica com muitas avaliações e site lento.",
};

const version = (over: Record<string, unknown> = {}) => ({
  subject: "Agendamentos da Sorriso",
  body: "Oi! Vi que o site leva 9,2s para abrir no celular. Posso te mandar um vídeo de 2 minutos com 3 ajustes?\n\n{{WHATSAPP_LINK}}",
  angle: "velocidade",
  findings_used: ["slow_mobile"],
  rationale: "Problema concreto.",
  ...over,
});
export const draftAnswer = (a: Record<string, unknown> = {}, b: Record<string, unknown> = {}) => ({
  version_a: version(a),
  version_b: version({ subject: "Site no celular", angle: "clientes perdidos", ...b }),
});

/** Env that turns drafting and sending on. */
export const OUTREACH_ENV = {
  ANTHROPIC_API_KEY: "sk-ant-test-0123456789abcdef",
  OUTBOUND_ENABLED: "true",
  SMTP_URL: "smtps://user:secret-pass@smtp.test:465",
  PUBLIC_BASE_URL: "https://app.test",
  APP_CONFIG: JSON.stringify({
    brand: { whatsappNumber: "+5554999990000", senderEmail: "contato@mail.webcraftz.test" },
  }),
};
/** A Wednesday, noon in São Paulo: inside the sending window. */
export const NOON = new Date("2026-12-23T15:00:00Z");
