import { assistantMessages, auditLog, companies, drafts, stageEvents } from "@wbz/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { runTool } from "../src/services/assistant.ts";
import { useTestDb } from "./helpers.ts";
import { contacted, ORIGIN, use, world } from "./wa-world.ts";

const db = useTestDb();
const toolRt = () => world(db).rt;
const text = (t: string) => ({ type: "text", text: t });

/** Ask, with the model proposing `input`. Returns the chat and the message that holds the proposal. */
async function proposed(name: string, input: Record<string, unknown>) {
  const w = world(db);
  w.script.push([use(name, input)], [text("Sugeri a mudança, falta você confirmar.")]);
  const res = await w.post("/assistant", { question: "Muda pra mim?" });
  const chat = res.headers.get("location") as string;
  const message = (await db.select().from(assistantMessages)).find((m) => m.role === "assistant");
  const decide = (action: string, index = 0) =>
    w.post(`/assistant/messages/${message?.id}/proposals/${index}`, { action });
  return { w, chat, message, decide };
}

describe("proposals", () => {
  it("nothing changes until the button is pressed, and it acts once", async () => {
    const id = await contacted(db);
    const { w, chat, decide } = await proposed("propose_stage_change", {
      lead_id: id,
      stage: "qualified",
      note: "falei por telefone",
    });
    expect((await w.lead(id))?.stage).toBe("contacted");
    const html = await w.page(chat);
    expect(html).toContain("falei por telefone");
    expect(html).toContain("Confirm");
    expect((await decide("confirm")).headers.get("location")).toBe(chat);
    expect((await decide("confirm")).status).toBe(409);
    expect((await w.lead(id))?.stage).toBe("qualified");
    const events = await db.select().from(stageEvents).where(eq(stageEvents.companyId, id));
    expect(events).toMatchObject([{ actor: "user", note: "falei por telefone" }]);
    expect((await db.select().from(auditLog)).map((l) => l.action)).toContain("assistant.confirm");
    expect(await w.page(chat)).toContain("Done.");
  });

  it("a dismissed one stays undone", async () => {
    const id = await contacted(db);
    const { w, chat, decide } = await proposed("propose_note", { lead_id: id, note: "Ligar <b>hoje</b>" });
    expect(await w.page(chat)).toContain("Ligar &lt;b&gt;hoje&lt;/b&gt;");
    expect((await decide("dismiss")).status).toBe(303);
    expect((await decide("confirm")).status).toBe(409);
    expect(await db.select().from(stageEvents)).toHaveLength(0);
  });

  it("a note lands on the timeline without moving the lead", async () => {
    const id = await contacted(db);
    const { w, decide } = await proposed("propose_note", { lead_id: id, note: "Ligar segunda" });
    await decide("confirm");
    expect(await w.page(`/leads/${id}`)).toContain("Ligar segunda");
    expect((await w.lead(id))?.stage).toBe("contacted");
  });

  it("rewriting works only on a pending draft, and a failed confirmation can be tried again", async () => {
    const id = await contacted(db, { stage: "draft_ready" });
    const [d] = await db.update(drafts).set({ status: "pending" }).where(eq(drafts.companyId, id)).returning();
    const { w, decide } = await proposed("propose_regenerate_draft", { draft_id: d?.id, note: "mais curto" });
    await db.update(drafts).set({ status: "approved" }).where(eq(drafts.companyId, id));
    expect((await decide("confirm")).status).toBe(409);
    await db.update(drafts).set({ status: "pending" }).where(eq(drafts.companyId, id));
    expect((await decide("confirm")).status).toBe(303);
    expect(await w.jobs("draft_outreach")).toHaveLength(1);
  });

  it("can't propose an opt-out, or anything for a lead that opted out", async () => {
    const id = await contacted(db);
    expect(await runTool(toolRt(), "propose_stage_change", { lead_id: id, stage: "opted_out" })).toMatchObject({
      isError: true,
    });
    await db.update(companies).set({ stage: "opted_out" }).where(eq(companies.id, id));
    const r = await runTool(toolRt(), "propose_stage_change", { lead_id: id, stage: "won" });
    expect(r.proposal).toBeUndefined();
  });

  it("refuses an index that does not exist and other actions", async () => {
    const id = await contacted(db);
    const { decide } = await proposed("propose_note", { lead_id: id, note: "x" });
    expect((await decide("confirm", 5)).status).toBe(409);
    expect((await decide("delete")).status).toBe(400);
  });
});

describe("summarize_conversation", () => {
  it("returns the thread with phones and emails hidden", async () => {
    const id = await contacted(db);
    const w = world(db);
    await w.talk("Me liga 54 99999-1234 ou ana@x.test, o site está lento [ref:A7K2BC]");
    const r = await runTool(toolRt(), "summarize_conversation", { lead_id: id });
    expect(r.content).toContain("o site está lento");
    expect(r.content).not.toMatch(/99999-1234|ana@x|5554999990000/);
    expect(r.leads).toEqual([id]);
  });
});

describe("streaming", () => {
  it("answers as server-sent events and points to the saved chat", async () => {
    const w = world(db);
    w.script.push(() => {
      const sse = (type: string, data: Record<string, unknown>) =>
        `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
      const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
      const msg = { id: "m", type: "message", role: "assistant", model: "t", content: [], stop_reason: null, usage };
      return new Response(
        sse("message_start", { message: msg }) +
          sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
          sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Há " } }) +
          sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "3 leads." } }) +
          sse("content_block_stop", { index: 0 }) +
          sse("message_delta", {
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { output_tokens: 5 },
          }) +
          sse("message_stop", {}),
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    const res = await w.post("/assistant/stream", { question: "Quantos leads?" });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const body = await res.text();
    expect(body).toContain('{"delta":"Há "}');
    const url = /"url":"([^"]+)"/.exec(body)?.[1] as string;
    expect(await w.page(url)).toContain("Há 3 leads.");
  });

  it("reports a failure in the stream, and refuses another site", async () => {
    const w = world(db, { env: { ANTHROPIC_API_KEY: undefined } });
    expect(await (await w.post("/assistant/stream", { question: "Oi" })).text()).toContain("event: failed");
    const res = await w.app.request(`${ORIGIN}/assistant/stream`, {
      method: "POST",
      body: new URLSearchParams({ question: "Oi" }),
      headers: { Authorization: `Basic ${btoa("diego:correct-horse-battery")}`, Origin: "https://evil.test" },
    });
    expect(res.status).toBe(403);
  });
});
