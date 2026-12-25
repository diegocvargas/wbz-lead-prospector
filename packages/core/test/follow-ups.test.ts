import { describe, expect, it } from "vitest";
import {
  asksToStop,
  defaultConfig,
  followUpState,
  isAutoReply,
  isBounce,
  isHardBounce,
  type MailHeaders,
  newText,
  repliedIds,
  type SequenceDraft,
  type SequenceMessage,
} from "../src/index.ts";

const cfg = defaultConfig.outreach.followUps;
const day = (n: number) => new Date(Date.UTC(2026, 11, 1 + n, 15));
const msg = (step: number, at: number, over: Partial<SequenceMessage> = {}): SequenceMessage => ({
  channel: "email",
  step,
  status: "sent",
  sentAt: day(at),
  ...over,
});
const state = (m: SequenceMessage[], now: number, d: SequenceDraft[] = []) => followUpState(m, d, cfg, day(now));

describe("followUpState", () => {
  it("comes due on day 4 and day 10", () => {
    expect(state([msg(0, 0)], 3)).toEqual({ kind: "scheduled", step: 1, channel: "email", at: day(4) });
    expect(state([msg(0, 0)], 4)).toMatchObject({ kind: "due", step: 1 });
    expect(state([msg(0, 0), msg(1, 4)], 9)).toMatchObject({ kind: "scheduled", step: 2, at: day(10) });
    expect(state([msg(0, 0), msg(1, 4)], 10)).toMatchObject({ kind: "due", step: 2 });
    expect(state([msg(0, 0), msg(1, 4), msg(2, 10)], 20)).toMatchObject({ kind: "ended" });
  });
  it("keeps the gap when a follow-up was approved late", () => {
    expect(state([msg(0, 0), msg(1, 9)], 10)).toMatchObject({ kind: "scheduled", step: 2, at: day(13) });
  });
  it("runs on one channel, and falls back to Instagram when the email bounced", () => {
    const dm = msg(0, 1, { channel: "instagram_dm" });
    expect(state([msg(0, 0), dm], 5)).toMatchObject({ channel: "email" });
    expect(state([msg(0, 0, { status: "bounced" }), dm], 5)).toMatchObject({ kind: "due", channel: "instagram_dm" });
    expect(state([msg(0, 0, { status: "bounced" })], 5)).toMatchObject({ kind: "ended" });
    expect(state([msg(0, 0, { channel: "linkedin_note" })], 5)).toEqual({ kind: "none" });
    expect(state([msg(0, 0, { status: "queued", sentAt: null })], 5)).toEqual({ kind: "none" });
  });
  it("waits for a draft under review and ends when the operator says no", () => {
    const d = (status: SequenceDraft["status"]) => [{ channel: "email" as const, step: 1, status }];
    expect(state([msg(0, 0)], 5, d("pending"))).toMatchObject({ kind: "in_progress", step: 1 });
    expect(state([msg(0, 0)], 5, d("rejected"))).toMatchObject({ kind: "ended" });
    expect(state([msg(0, 0), msg(1, 0, { status: "cancelled", sentAt: null })], 5, d("approved"))).toMatchObject({
      kind: "ended",
    });
  });
  it("lets go of leads contacted long ago", () => {
    expect(state([msg(0, 0)], 30)).toMatchObject({ kind: "ended" });
  });
});

const mail = (headers: Record<string, string>, subject = "Re: Site", from = "contato@sorriso.test"): MailHeaders => ({
  from,
  subject,
  headers,
});

describe("incoming email", () => {
  it("finds our message in the reply headers", () => {
    const id = "0d4a8c36-1111-4222-8333-444455556666";
    expect(repliedIds(mail({ "in-reply-to": `<${id}@mail.test>`, references: `<x@y> <${id}@mail.test>` }))).toEqual([
      id,
    ]);
    expect(repliedIds(mail({ "in-reply-to": "<abc@gmail.com>" }))).toEqual([]);
  });
  it("tells bounces and automatic replies from answers", () => {
    expect(isBounce(mail({ "content-type": "multipart/report; report-type=delivery-status" }))).toBe(true);
    expect(isBounce(mail({}, "Undelivered", "MAILER-DAEMON@mx.test"))).toBe(true);
    expect(isBounce(mail({}))).toBe(false);
    expect(isHardBounce("Action: failed\nStatus: 5.1.1")).toBe(true);
    expect(isHardBounce("Action: delayed\nStatus: 4.4.1")).toBe(false);
    expect(isAutoReply(mail({ "auto-submitted": "auto-replied" }))).toBe(true);
    expect(isAutoReply(mail({}, "Resposta automática: Site"))).toBe(true);
    expect(isAutoReply(mail({ "auto-submitted": "no" }))).toBe(false);
  });
  it("reads only what the person typed", () => {
    const quoted =
      "Tenho interesse!\n\nEm qua., 23 de dez. de 2026 às 12:00, Diego <contato@mail.test>\nescreveu:\n\n> só responder 'remover'";
    expect(newText(quoted)).toBe("Tenho interesse!");
    expect(asksToStop("Re: Site", quoted)).toBe("no");
    expect(newText("Ok\n\nDe: Diego <a@b.test>\nEnviada em: hoje")).toBe("Ok");
  });
  it.each([
    ["remover", "yes"],
    ["Remover.\n\nObrigada", "yes"],
    ["Por favor, não envie mais emails", "yes"],
    ["Me descadastrem dessa lista", "yes"],
    ["Quanto custa?", "no"],
    ["Removemos o site antigo em 2020, dá para refazer?", "no"],
    [
      "Oi Diego, gostei da ideia. Hoje eu queria remover um plugin que deixa o site lento e trocar as fotos da página inicial, você faz?",
      "maybe",
    ],
  ])("%s → %s", (text, want) => expect(asksToStop("Re: x", text)).toBe(want));
  it("honours the unsubscribe button of the mail app", () => {
    expect(asksToStop("remover", "")).toBe("yes");
  });
});
