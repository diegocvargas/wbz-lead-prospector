import { BOT_STAGES } from "@wbz/core";
import { calls, qualifications } from "@wbz/db";
import { desc, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { bookingBlockers } from "../services/calendar.ts";
import { cancelCall, listCalls, setCallOutcome } from "../services/calls.ts";
import {
  getConversation,
  listConversations,
  markSeen,
  operatorReply,
  setMode,
  TRANSCRIPT_LIMIT,
} from "../services/conversations.ts";
import type { ActionResult } from "../services/drafts.ts";
import { changeStage } from "../services/leads.ts";
import { inDemo } from "../services/runtime.ts";
import { botBlockers, whatsappBlockers } from "../services/wa-outbox.ts";
import { CallsPage, ConversationPage, ConversationsPage, OUTCOMES } from "../views/inbound.tsx";
import { decodeTimeCursor, encodeCursor } from "../views/ui.tsx";
import { type App, definedOnly, idParam, nonEmpty } from "./shared.ts";

/** Conversations and Calls. */
export function inboundRoutes(app: App) {
  const listQuery = z.object({
    mode: z.enum(["bot", "human"]).optional().catch(undefined),
    after: z.string().max(80).optional().catch(undefined),
  });

  app.get("/conversations", async (c) => {
    const f = listQuery.parse(nonEmpty(c.req.query()));
    const { rt, db } = c.var;
    const cursor = decodeTimeCursor(f.after);
    const list = await listConversations(db, { mode: f.mode, cursor });
    const last = list.rows.at(-1)?.conversation;
    return c.html(
      <ConversationsPage
        rows={list.rows}
        filters={definedOnly({ mode: f.mode })}
        next={list.hasMore && last ? encodeCursor(last.lastMessageAt.getTime(), last.id) : null}
        isFirst={!cursor}
        blockers={botBlockers(rt)}
        now={rt.now()}
      />,
    );
  });

  app.get("/conversations/:id", async (c) => {
    const id = idParam(c.req.param("id"));
    const { rt, db } = c.var;
    const found = await getConversation(db, id);
    if (!found) return c.notFound();
    const companyId = found.company.id;
    const [[qualification], leadCalls] = await Promise.all([
      db.select().from(qualifications).where(eq(qualifications.companyId, companyId)),
      db.select().from(calls).where(eq(calls.companyId, companyId)).orderBy(desc(calls.startsAt)),
      inDemo(rt) ? null : markSeen(rt, id),
    ]);
    return c.html(
      <ConversationPage
        {...found}
        limit={TRANSCRIPT_LIMIT}
        qualification={qualification ?? null}
        calls={leadCalls}
        sendBlockers={whatsappBlockers(rt)}
        botBlockers={botBlockers(rt)}
        canResume={BOT_STAGES.includes(found.company.stage)}
        now={rt.now()}
      />,
    );
  });

  app.post("/conversations/:id/reply", async (c) => {
    const id = idParam(c.req.param("id"));
    const form = z.object({ text: z.string().trim().min(1).max(4000) }).safeParse(await c.req.parseBody());
    if (!form.success) throw new HTTPException(400, { message: "Write a reply of up to 4,000 characters." });
    orThrow(await operatorReply(c.var.rt, id, form.data.text));
    return c.redirect(`/conversations/${id}`, 303);
  });

  for (const [path, mode] of [
    ["take-over", "human"],
    ["resume", "bot"],
  ] as const) {
    app.post(`/conversations/:id/${path}`, async (c) => {
      const id = idParam(c.req.param("id"));
      orThrow(await setMode(c.var.rt, id, mode));
      return c.redirect(`/conversations/${id}`, 303);
    });
  }

  app.get("/calls", async (c) => {
    const { rt, db } = c.var;
    return c.html(
      <CallsPage
        {...(await listCalls(db, rt.now()))}
        blockers={bookingBlockers(rt)}
        flash={c.req.query("done") ? { kind: "ok", text: "Done." } : null}
      />,
    );
  });

  app.post("/calls/:id/cancel", async (c) => {
    const r = await cancelCall(c.var.rt, idParam(c.req.param("id")), "user");
    if (!r.ok) throw new HTTPException(409, { message: r.error });
    return c.redirect("/calls?done=1", 303);
  });

  app.post("/calls/:id/outcome", async (c) => {
    const id = idParam(c.req.param("id"));
    const form = z
      .object({ outcome: z.enum(Object.keys(OUTCOMES) as (keyof typeof OUTCOMES)[]) })
      .safeParse(await c.req.parseBody());
    if (!form.success) throw new HTTPException(400, { message: "Choose an outcome." });
    const { outcome } = form.data;
    const { rt, db } = c.var;
    const r = await setCallOutcome(rt, id, outcome === "no_show" ? "no_show" : "done");
    if (!r.ok) throw new HTTPException(409, { message: r.error });
    if (outcome !== "done" && outcome !== "no_show") {
      const [call] = await db.select({ companyId: calls.companyId }).from(calls).where(eq(calls.id, id));
      const moved =
        call && (await changeStage(db, call.companyId, outcome, "after the call", rt.settings.env.SUPPRESSION_SECRET));
      if (moved === "opted_out") throw new HTTPException(409, { message: "This lead opted out." });
    }
    return c.redirect("/calls?done=1", 303);
  });
}

function orThrow(r: ActionResult) {
  if (!r.ok) throw new HTTPException(r.status, { message: r.error });
}
