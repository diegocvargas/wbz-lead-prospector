import { CHANNELS, emailFooter, MESSAGE_STATUSES } from "@wbz/core";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { latestAudit } from "../services/audit.ts";
import {
  type ActionResult,
  approvalQueue,
  approveDraft,
  countAwaitingDraft,
  draftBacklog,
  draftingBlockers,
  editDraft,
  getDraft,
  queueDrafts,
  recipients,
  regenerateDraft,
  rejectDraft,
  sentBefore,
} from "../services/drafts.ts";
import {
  actOnMessage,
  handSendList,
  listMessages,
  type MessageAction,
  optOutUrl,
  sendingBlockers,
  sendState,
} from "../services/outbox.ts";
import { inDemo, type Runtime } from "../services/runtime.ts";
import { latestScore, queueScore, scoreBacklog } from "../services/scoring.ts";
import { ApprovalsPage } from "../views/approvals.tsx";
import type { FlashMessage } from "../views/layout.tsx";
import { OutboxPage } from "../views/outbox.tsx";
import { decodeTimeCursor, encodeCursor } from "../views/ui.tsx";
import { type App, definedOnly, idParam, nonEmpty } from "./shared.ts";

const DONE: Record<string, string> = {
  approved: "Approved. It is in the Outbox.",
  saved: "Saved.",
  rejected: "Rejected.",
  regenerating: "New versions are being written. They show up here in about a minute.",
  backlog: "Drafts are being written. They show up here as they finish.",
};

/** Approval queue, Outbox and the lead actions that start scoring and drafting. */
export function outreachRoutes(app: App) {
  async function approvalsPage(rt: Runtime, id: string | undefined, flash: FlashMessage, typed?: DraftText) {
    const queue = await approvalQueue(rt.db);
    const wanted = id ? await getDraft(rt.db, id) : null;
    // A decided draft (or none asked for) falls back to the head of the queue.
    let item = wanted?.draft.status === "pending" ? wanted : null;
    if (!item && queue[0]) item = await getDraft(rt.db, queue[0].id);
    const to = item ? ((await recipients(rt.db, item.company))[item.draft.channel] ?? null) : null;
    const [score, audit, undrafted, thread] = await Promise.all([
      item ? latestScore(rt.db, item.company.id) : null,
      item ? latestAudit(rt.db, item.company.id) : null,
      countAwaitingDraft(rt.db),
      item?.draft.step ? sentBefore(rt.db, item.company.id, item.draft.channel, item.draft.step) : [],
    ]);
    if (item && typed) item = { ...item, draft: { ...item.draft, ...typed } };
    const { brand, outreach } = rt.settings.config;
    return (
      <ApprovalsPage
        queue={queue}
        item={item}
        score={score}
        findings={audit?.findings ?? []}
        recipient={to}
        footer={
          item?.draft.channel === "email" && to
            ? emailFooter(brand, (await optOutUrl(rt, item.company.id, to)).replace(/(\/o\/.{6}).*/, "$1…"))
            : null
        }
        limits={outreach}
        thread={thread}
        repliesRead={inDemo(rt) || Boolean(rt.mailbox)}
        draftingBlockers={draftingBlockers(rt)}
        sendingBlockers={sendingBlockers(rt)}
        undrafted={undrafted}
        flash={flash}
      />
    );
  }

  app.get("/approvals", async (c) => {
    const id = z.uuid().optional().catch(undefined).parse(c.req.query("id"));
    const text = DONE[c.req.query("done") ?? ""];
    return c.html(await approvalsPage(c.var.rt, id, text ? { kind: "ok", text } : null));
  });

  app.post("/approvals/backlog", async (c) => {
    await draftBacklog(c.var.rt);
    return c.redirect("/approvals?done=backlog", 303);
  });

  type DraftText = { subject: string | null; body: string };
  const textForm = z.object({
    subject: z
      .string()
      .max(200)
      .optional()
      .transform((v) => v ?? null),
    body: z.string().max(5000),
  });
  const readText = (form: unknown): DraftText => {
    const parsed = textForm.safeParse(form);
    if (!parsed.success) throw new HTTPException(400, { message: "The text is too long." });
    return parsed.data;
  };

  /** Where to go after deciding on a draft: the next message in the queue, not this one's other version. */
  async function nextAfter(rt: Runtime, id: string): Promise<string | null> {
    const queue = await approvalQueue(rt.db);
    const at = queue.findIndex((q) => q.id === id);
    const cur = queue[at];
    if (!cur) return null;
    const other = (q: (typeof queue)[number]) => q.companyId !== cur.companyId || q.channel !== cur.channel;
    return (queue.slice(at + 1).find(other) ?? queue.find(other))?.id ?? null;
  }
  const url = (next: string | null, done: string) => `/approvals?${next ? `id=${next}&` : ""}done=${done}`;

  app.post("/approvals/:id/approve", async (c) => {
    const id = idParam(c.req.param("id"));
    const text = readText(await c.req.parseBody());
    const next = await nextAfter(c.var.rt, id);
    const r = await approveDraft(c.var.rt, id, text);
    if (r.ok) return c.redirect(url(next, "approved"), 303);
    if (r.status === 404) return c.notFound();
    // Show the operator's text again, so an edit is never lost to an error.
    return c.html(await approvalsPage(c.var.rt, id, { kind: "error", text: r.error }, text), r.status);
  });

  app.post("/approvals/:id/save", async (c) => {
    const id = idParam(c.req.param("id"));
    const text = readText(await c.req.parseBody());
    const r = await editDraft(c.var.rt, id, text);
    if (r.ok) return c.redirect(url(id, "saved"), 303);
    if (r.status === 404) return c.notFound();
    return c.html(await approvalsPage(c.var.rt, id, { kind: "error", text: r.error }, text), r.status);
  });

  app.post("/approvals/:id/reject", async (c) => {
    const id = idParam(c.req.param("id"));
    const form = z
      .object({ reason: z.string().trim().min(1).max(300), both: z.literal("1").optional() })
      .safeParse(await c.req.parseBody());
    if (!form.success) throw new HTTPException(400, { message: "Write a reason." });
    const next = await nextAfter(c.var.rt, id);
    const both = form.data.both === "1";
    orThrow(await rejectDraft(c.var.db, id, { reason: form.data.reason, both }));
    const sibling = both ? null : await siblingOf(c.var.rt, id);
    return c.redirect(url(sibling ?? next, "rejected"), 303);
  });

  async function siblingOf(rt: Runtime, id: string) {
    const d = (await getDraft(rt.db, id))?.draft;
    return (
      (await approvalQueue(rt.db)).find((q) => q.companyId === d?.companyId && q.channel === d.channel)?.id ?? null
    );
  }

  app.post("/approvals/:id/regenerate", async (c) => {
    const id = idParam(c.req.param("id"));
    const form = z.object({ note: z.string().trim().min(1).max(500) }).safeParse(await c.req.parseBody());
    if (!form.success) throw new HTTPException(400, { message: "Write what should change." });
    const next = await nextAfter(c.var.rt, id);
    orThrow(await regenerateDraft(c.var.rt, id, form.data.note));
    return c.redirect(url(next, "regenerating"), 303);
  });

  // ---- Outbox ----------------------------------------------------------------

  const outboxQuery = z.object({
    status: z.enum(MESSAGE_STATUSES).optional().catch(undefined),
    channel: z.enum(CHANNELS).optional().catch(undefined),
    after: z.string().max(80).optional().catch(undefined),
  });

  app.get("/outbox", async (c) => {
    const f = outboxQuery.parse(nonEmpty(c.req.query()));
    const { rt, db } = c.var;
    const cursor = decodeTimeCursor(f.after);
    const [list, byHand, state] = await Promise.all([
      listMessages(db, { status: f.status, channel: f.channel, cursor }),
      handSendList(db),
      sendState(db, rt.now()),
    ]);
    const last = list.rows.at(-1)?.message;
    return c.html(
      <OutboxPage
        rows={list.rows}
        byHand={byHand}
        sentToday={state.sentToday}
        email={config(rt).email}
        blockers={sendingBlockers(rt)}
        filters={definedOnly({ status: f.status, channel: f.channel })}
        next={list.hasMore && last ? encodeCursor(last.createdAt.getTime(), last.id) : null}
        isFirst={!cursor}
        flash={c.req.query("done") ? { kind: "ok", text: "Done." } : null}
      />,
    );
  });

  const ACTIONS: Record<string, MessageAction> = {
    sent: "sent",
    cancel: "cancel",
    retry: "retry",
    bounced: "bounced",
    replied: "replied",
    "opt-out": "opt_out",
  };

  app.post("/outbox/:id/:action", async (c) => {
    const action = Object.hasOwn(ACTIONS, c.req.param("action")) ? ACTIONS[c.req.param("action")] : undefined;
    if (!action) return c.notFound();
    orThrow(await actOnMessage(c.var.rt, idParam(c.req.param("id")), action));
    return c.redirect("/outbox?done=1", 303);
  });

  // ---- Lead actions ------------------------------------------------------------

  app.post("/leads/score-backlog", async (c) => {
    await scoreBacklog(c.var.rt);
    return c.redirect("/?done=scoring", 303);
  });

  app.post("/leads/:id/score", async (c) => {
    const id = idParam(c.req.param("id"));
    if (!(await latestAudit(c.var.db, id))) throw new HTTPException(409, { message: "Audit the lead first." });
    // One re-score per minute is plenty; the key makes a double click a no-op.
    await queueScore(c.var.rt, id, `score:manual:${id}:${Math.floor(c.var.rt.now().getTime() / 60_000)}`);
    return c.redirect(`/leads/${id}?tab=scores&added=score`, 303);
  });

  app.post("/leads/:id/drafts", async (c) => {
    const id = idParam(c.req.param("id"));
    const r = await queueDrafts(c.var.rt, id);
    if (!r.ok) throw new HTTPException(409, { message: `No draft written: ${r.reason}.` });
    return c.redirect(`/leads/${id}?tab=drafts&added=drafts`, 303);
  });
}

const config = (rt: Runtime) => rt.settings.config;

function orThrow(r: ActionResult) {
  if (!r.ok) throw new HTTPException(r.status, { message: r.error });
}
