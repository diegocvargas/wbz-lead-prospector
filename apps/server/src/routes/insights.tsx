import { companies, type Db } from "@wbz/db";
import { inArray } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { logError } from "../lib/log.ts";
import { ask, decideProposal, deleteChat, getChat, listChats } from "../services/assistant.ts";
import { llmSpentToday } from "../services/llm.ts";
import { metricsReport } from "../services/metrics.ts";
import { OVERVIEW_DAYS, overviewReport } from "../services/overview.ts";
import { callsToRecord, progressReport } from "../services/progress.ts";
import { inDemo, type Runtime } from "../services/runtime.ts";
import { todayData } from "../services/today.ts";
import { usageReport } from "../services/usage.ts";
import { AssistantPage } from "../views/assistant.tsx";
import type { FlashMessage } from "../views/layout.tsx";
import { MetricsPage } from "../views/metrics.tsx";
import { ProgressPage } from "../views/progress.tsx";
import { TodayPage } from "../views/today.tsx";
import { UsagePage } from "../views/usage.tsx";
import { type App, idParam } from "./shared.ts";

/** Today, Metrics, Usage and costs, and the Assistant. */
export function insightRoutes(app: App) {
  app.get("/", async (c) => {
    const { rt } = c.var;
    const flash =
      c.req.query("done") === "scoring" ? { kind: "ok" as const, text: "Scoring queued. Refresh in a minute." } : null;
    const days = z.enum(OVERVIEW_DAYS).catch("30").parse(c.req.query("days"));
    const [data, progress, overview] = await Promise.all([
      todayData(rt),
      progressReport(rt),
      overviewReport(rt, rt.now(), Number(days)),
    ]);
    return c.html(<TodayPage data={data} overview={overview} progress={progress} now={rt.now()} flash={flash} />);
  });

  app.get("/metrics", async (c) => {
    const { rt } = c.var;
    const range = z.enum(["30", "90", "180", "all"]).catch("90").parse(c.req.query("range"));
    return c.html(<MetricsPage report={await metricsReport(rt, rt.now(), range)} />);
  });

  app.get("/progress", async (c) => {
    const { rt, db } = c.var;
    const [progress, today, toRecord] = await Promise.all([
      progressReport(rt),
      todayData(rt),
      callsToRecord(db, rt.now()),
    ]);
    const next = { waiting: today.waiting.length, drafts: today.pendingDrafts, calls: toRecord };
    return c.html(<ProgressPage progress={progress} next={next} rules={rt.settings.config.gamification} />);
  });

  app.get("/usage", async (c) => {
    const { rt, db } = c.var;
    const cfg = rt.settings.config.llm;
    const now = rt.now();
    const [report, today, assistant, agent] = await Promise.all([
      usageReport(db, now),
      llmSpentToday(db, now),
      llmSpentToday(db, now, "assistant"),
      llmSpentToday(db, now, "whatsapp"),
    ]);
    return c.html(
      <UsagePage
        report={report}
        today={today}
        dailyBudgetUsd={cfg.dailyBudgetUsd}
        agent={{ used: agent, cap: cfg.agentDailyBudgetUsd }}
        whatsappMessageUsd={rt.settings.config.whatsapp.messageCostUsd}
        assistant={{ used: assistant, cap: cfg.assistantDailyBudgetUsd }}
      />,
    );
  });

  async function assistantPage(rt: Runtime, chatId: string | null, extra: { question?: string; flash?: FlashMessage }) {
    const [chat, chats] = await Promise.all([chatId ? getChat(rt.db, chatId) : null, listChats(rt.db)]);
    return (
      <AssistantPage
        chat={chat}
        chats={chats}
        leads={await leadNames(rt.db, chat?.messages.flatMap((m) => m.leadIds) ?? [])}
        enabled={inDemo(rt) || Boolean(rt.settings.env.ANTHROPIC_API_KEY)}
        retentionDays={rt.settings.config.assistant.retentionDays}
        {...extra}
      />
    );
  }

  app.get("/assistant", async (c) => {
    const id = z
      .uuid()
      .nullable()
      .catch(null)
      .parse(c.req.query("chat") ?? null);
    return c.html(await assistantPage(c.var.rt, id, {}));
  });

  const questionForm = z.object({
    question: z.string().trim().min(1).max(2000),
    chatId: z.uuid().optional(),
    leadId: z.uuid().optional(),
  });

  app.post("/assistant", async (c) => {
    const form = questionForm.safeParse(await c.req.parseBody());
    if (!form.success) throw new HTTPException(400, { message: "Write a question of up to 2,000 characters." });
    const { question, chatId = null, leadId = null } = form.data;
    const r = await ask(c.var.rt, { question, chatId, leadId });
    if (r.ok) return c.redirect(`/assistant?chat=${r.chatId}`, 303);
    return c.html(await assistantPage(c.var.rt, r.chatId, { question, flash: { kind: "error", text: r.error } }), 409);
  });

  /** The same question, answered as server-sent events. app.js uses it; without scripts the form posts above. */
  app.post("/assistant/stream", async (c) => {
    const form = questionForm.safeParse(await c.req.parseBody());
    if (!form.success) throw new HTTPException(400, { message: "Write a question of up to 2,000 characters." });
    const { question, chatId = null, leadId = null } = form.data;
    const { rt } = c.var;
    let settle = () => {};
    c.set("streaming", new Promise<void>((resolve) => (settle = resolve)));
    return streamSSE(c, async (stream) => {
      // Written one after the other, so the pieces arrive in order.
      let last: Promise<unknown> = Promise.resolve();
      const send = (event: string, data: unknown) => {
        last = last.then(() => stream.writeSSE({ event, data: JSON.stringify(data) })).catch(() => {});
      };
      try {
        const r = await ask(rt, { question, chatId, leadId }, (delta) =>
          delta === null ? send("reset", {}) : send("text", { delta }),
        );
        send(r.ok ? "done" : "failed", r.ok ? { url: `/assistant?chat=${r.chatId}` } : { error: r.error });
      } catch (err) {
        logError(err, { route: "assistant/stream" });
        send("failed", { error: "Something went wrong. It has been logged." });
      } finally {
        await last;
        settle();
      }
    });
  });

  app.post("/assistant/messages/:id/proposals/:index", async (c) => {
    const id = idParam(c.req.param("id"));
    const form = z
      .object({ index: z.coerce.number().int().min(0).max(9), action: z.enum(["confirm", "dismiss"]) })
      .safeParse({ index: c.req.param("index"), action: (await c.req.parseBody()).action });
    if (!form.success) throw new HTTPException(400, { message: "Invalid action" });
    const r = await decideProposal(c.var.rt, id, form.data.index, form.data.action === "confirm");
    if (!r.ok) throw new HTTPException(r.status, { message: r.error });
    return c.redirect(`/assistant?chat=${r.chatId}`, 303);
  });

  app.post("/assistant/:id/delete", async (c) => {
    await deleteChat(c.var.db, idParam(c.req.param("id")));
    return c.redirect("/assistant", 303);
  });
}

async function leadNames(db: Db, ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)].slice(0, 500);
  if (!unique.length) return new Map();
  const rows = await db
    .select({ id: companies.id, name: companies.name })
    .from(companies)
    .where(inArray(companies.id, unique));
  return new Map(rows.map((r) => [r.id, r.name]));
}
