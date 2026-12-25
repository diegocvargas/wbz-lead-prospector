import { companies, type Db } from "@wbz/db";
import { inArray } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { ask, deleteChat, getChat, listChats } from "../services/assistant.ts";
import { llmSpentToday } from "../services/llm.ts";
import type { Runtime } from "../services/runtime.ts";
import { todayData } from "../services/today.ts";
import { usageReport } from "../services/usage.ts";
import { AssistantPage } from "../views/assistant.tsx";
import type { FlashMessage } from "../views/layout.tsx";
import { TodayPage } from "../views/today.tsx";
import { UsagePage } from "../views/usage.tsx";
import { type App, idParam } from "./shared.ts";

/** Today, Usage and costs, and the Assistant. */
export function insightRoutes(app: App) {
  app.get("/", async (c) => {
    const { rt } = c.var;
    const flash =
      c.req.query("done") === "scoring" ? { kind: "ok" as const, text: "Scoring queued. Refresh in a minute." } : null;
    return c.html(<TodayPage data={await todayData(rt)} now={rt.now()} flash={flash} />);
  });

  app.get("/usage", async (c) => {
    const { rt, db } = c.var;
    const cfg = rt.settings.config.llm;
    const [report, assistant] = await Promise.all([
      usageReport(db, rt.now()),
      llmSpentToday(db, rt.now(), "assistant"),
    ]);
    return c.html(
      <UsagePage
        report={report}
        dailyBudgetUsd={cfg.dailyBudgetUsd}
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
        enabled={Boolean(rt.settings.env.ANTHROPIC_API_KEY)}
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
