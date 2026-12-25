import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildWaPayload,
  checkReply,
  crmIdentifiers,
  defaultConfig,
  findRefCode,
  isQualified,
  isStopWord,
  maskContacts,
  openSlots,
  parseWhatsAppWebhook,
  pickSlots,
  qualificationSchema,
  slotAllowed,
  slotLabel,
  verifyMetaSignature,
  waIdToE164,
  windowOpen,
} from "../src/index.ts";

const NUMBER = "123456789012345";
const at = (iso: string) => new Date(iso);
const wrap = (value: Record<string, unknown>, number = NUMBER) => ({
  object: "whatsapp_business_account",
  entry: [{ id: "1", changes: [{ field: "messages", value: { metadata: { phone_number_id: number }, ...value } }] }],
});
const message = (over: Record<string, unknown>) => ({ id: "wamid.1", timestamp: "1766500000", ...over });

describe("webhook signature", () => {
  const body = '{"a":"ção"}';
  const sign = (secret: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  it("accepts only the HMAC of the exact body", async () => {
    expect(await verifyMetaSignature(sign("s3cret"), body, "s3cret")).toBe(true);
    expect(await verifyMetaSignature(sign("other"), body, "s3cret")).toBe(false);
    expect(await verifyMetaSignature(sign("s3cret"), `${body} `, "s3cret")).toBe(false);
    for (const bad of [undefined, "", "sha256=", "sha256=zz", sign("s3cret").replace("sha256=", "sha1=")]) {
      expect(await verifyMetaSignature(bad, body, "s3cret")).toBe(false);
    }
  });
});

describe("webhook parsing", () => {
  it("reads text, taps, captions, media and people without a phone", () => {
    const hook = parseWhatsAppWebhook(
      wrap({
        contacts: [
          { wa_id: "555499990000", profile: { name: " Ana " } },
          { user_id: "BR.123abc", profile: { name: "Beto" } },
        ],
        messages: [
          message({ from: "555499990000", type: "text", text: { body: " Oi " } }),
          message({
            id: "2",
            from_user_id: "BR.123abc",
            type: "interactive",
            interactive: { type: "button_reply", button_reply: { id: "v1", title: "Urgente" } },
          }),
          message({ id: "3", from: "555499990000", type: "image", image: { caption: "meu site" } }),
          message({ id: "4", from: "555499990000", type: "audio", audio: { id: "x" } }),
          message({ id: "5", from: "555499990000", type: "reaction", reaction: { emoji: "👍" } }),
          message({ id: "6", from: "555499990000", type: "button", button: { payload: "p", text: "Remarcar" } }),
        ],
      }),
      NUMBER,
    );
    expect(hook?.events).toMatchObject([
      { from: { waId: "555499990000", userId: null }, profileName: "Ana", text: "Oi", readable: true, tapped: null },
      { from: { waId: null, userId: "BR.123abc" }, profileName: "Beto", text: "Urgente", tapped: "v1" },
      { text: "[imagem] meu site", readable: true },
      { text: "[áudio]", readable: false },
      { text: "Remarcar", tapped: "p" },
    ]);
    expect(hook?.skipped).toBe(0);
  });

  it("skips what it can't read instead of failing, and ignores other numbers", () => {
    const odd = wrap({ messages: [{ nope: 1 }, message({ type: "text", text: { body: "x" } })] });
    expect(parseWhatsAppWebhook(odd, NUMBER)).toMatchObject({ events: [], skipped: 2 });
    const other = wrap({ messages: [message({ from: "555499990000", type: "text", text: { body: "x" } })] }, "999");
    expect(parseWhatsAppWebhook(other, NUMBER)?.events).toEqual([]);
    for (const bad of [null, 1, {}, { object: "page", entry: [] }])
      expect(parseWhatsAppWebhook(bad, NUMBER)).toBeNull();
  });

  it("reads statuses and identity changes", () => {
    const hook = parseWhatsAppWebhook(
      wrap({
        statuses: [
          { id: "w1", status: "failed", errors: [{ code: 131047 }] },
          { id: "w2", status: "deleted" },
        ],
        messages: [
          message({
            type: "system",
            system: { user_id: "BR.new", previous_user_id: "BR.old", wa_id: "5554999990000" },
          }),
        ],
      }),
      NUMBER,
    );
    expect(hook?.statuses).toEqual([{ id: "w1", status: "failed", errorCode: 131047 }]);
    expect(hook?.events).toEqual([
      { kind: "identity", previousUserId: "BR.old", now: { waId: "5554999990000", userId: "BR.new" } },
    ]);
  });
});

describe("text rules", () => {
  it("puts the ninth digit back in old Brazilian ids only", () => {
    expect(waIdToE164("555499990000")).toBe("+5554999990000");
    expect(waIdToE164("5554999990000")).toBe("+5554999990000");
    expect(waIdToE164("555433110000")).toBe("+555433110000");
    expect(waIdToE164("351912345678")).toBe("+351912345678");
    expect(waIdToE164(null)).toBeNull();
  });
  it("finds the tracking code", () => {
    expect(findRefCode("Oi! Vim pelo e-mail [ref:a7k2bc]")).toBe("A7K2BC");
    expect(findRefCode("preferência: site")).toBeNull();
  });
  it.each(["Pare", "PARAR!", " stop ", "sair.", "Descadastrar"])("%s is a stop word", (t) =>
    expect(isStopWord(t)).toBe(true),
  );
  it.each(["não quero", "pare de mandar", "não", "quero sair do Wix"])("%s is left to the model", (t) =>
    expect(isStopWord(t)).toBe(false),
  );
  it("masks phones and emails", () => {
    expect(maskContacts("me liga (54) 99999-0000 ou ana@x.com.br, dia 28/12 às 14h30")).toBe(
      "me liga ([número] ou [e-mail], dia 28/12 às 14h30",
    );
  });
  it("the window closes a minute before 24h", () => {
    const last = at("2026-12-22T12:00:00Z");
    expect(windowOpen(last, at("2026-12-23T11:58:00Z"))).toBe(true);
    expect(windowOpen(last, at("2026-12-23T11:59:30Z"))).toBe(false);
    expect(windowOpen(null, last)).toBe(false);
  });
});

describe("replies", () => {
  const choice = (n: number, title = `Opção ${n}`) => ({ title, value: `v${n}` });
  it("checks length, choices and links", () => {
    const ok = checkReply({ text: "Veja https://www.site.test/x", choices: [choice(1)] }, ["site.test"]);
    expect(ok).toEqual([]);
    const of = (text: string, choices = [] as ReturnType<typeof choice>[]) =>
      checkReply({ text, choices }, ["site.test"]);
    expect(of(" ")).toHaveLength(1);
    expect(of("x".repeat(1201))).toHaveLength(1);
    expect(of("a", [choice(1, "x".repeat(25))])).toHaveLength(1);
    expect(of("a", [choice(1), choice(1)])).toHaveLength(1);
    expect(
      of(
        "a",
        Array.from({ length: 11 }, (_, i) => choice(i)),
      ),
    ).toHaveLength(1);
    expect(of("https://evil.test/a")).toHaveLength(1);
    expect(of("https://site.test@evil.test/a")).toHaveLength(1);
    expect(of("www.evil.test")).toHaveLength(1);
  });
  it("uses buttons when they fit, a list when they don't, and the user id when there is no phone", () => {
    const send = (n: number, title?: string) =>
      buildWaPayload(
        { waId: "5554999990000", userId: "BR.1" },
        {
          type: "choices",
          text: "Quando?",
          choices: Array.from({ length: n }, (_, i) => choice(i, title && `${title}${i}`)),
        },
      );
    expect(send(3)).toMatchObject({ to: "5554999990000", interactive: { type: "button" } });
    expect(send(4)).toMatchObject({ interactive: { type: "list" } });
    expect(send(2, "x".repeat(21))).toMatchObject({ interactive: { type: "list" } });
    const byId = buildWaPayload({ waId: null, userId: "BR.1" }, { type: "text", text: "oi" });
    expect(byId).toMatchObject({ recipient: "BR.1" });
    expect(byId).not.toHaveProperty("to");
  });
});

describe("call times", () => {
  const cfg = defaultConfig.booking;
  const now = at("2026-12-23T15:00:00Z"); // Wednesday, noon in São Paulo
  it("labels fit a WhatsApp button", () => {
    expect(slotLabel(at("2026-12-28T17:30:00Z"))).toBe("seg 28/12 às 14h30");
    expect(slotLabel(at("2026-12-28T12:00:00Z"))).toBe("seg 28/12 às 9h");
  });
  it.each([
    ["with enough notice", "2026-12-23T18:00:00Z", true],
    ["too soon", "2026-12-23T17:30:00Z", false],
    ["before opening", "2026-12-24T11:30:00Z", false],
    ["ending after closing", "2026-12-24T20:50:00Z", false],
    ["the last one of the day", "2026-12-24T20:40:00Z", true],
    ["on a Saturday", "2026-12-26T15:00:00Z", false],
    ["too far ahead", "2027-01-08T15:00:00Z", false],
  ])("%s", (_n, start, ok) => expect(slotAllowed(at(start), now, cfg)).toBe(ok));

  it("leaves out busy times and their buffer, and spreads what it offers", () => {
    const busy = [{ start: at("2026-12-24T13:00:00Z"), end: at("2026-12-24T14:00:00Z") }];
    const open = openSlots(now, busy, cfg).map((s) => s.toISOString());
    expect(open).toContain("2026-12-24T12:30:00.000Z");
    expect(open).not.toContain("2026-12-24T13:00:00.000Z");
    expect(open).not.toContain("2026-12-24T14:00:00.000Z");
    expect(open).toContain("2026-12-24T14:30:00.000Z");
    const offered = pickSlots(openSlots(now, busy, cfg), {});
    expect(offered.length).toBeGreaterThanOrEqual(3);
    expect(new Set(offered.map((s) => s.toISOString().slice(0, 10))).size).toBeGreaterThan(1);
    const mornings = pickSlots(openSlots(now, [], cfg), { from_date: "2026-12-28", period: "morning" });
    expect(mornings.length).toBeGreaterThan(0);
    for (const s of mornings) {
      expect(s.getTime()).toBeGreaterThan(at("2026-12-28T03:00:00Z").getTime());
      expect(s.getUTCHours()).toBeLessThan(15);
    }
  });
});

describe("qualification", () => {
  const none = { mainPain: null, serviceInterest: null, timeline: null, decisionMaker: null, budgetRange: null };
  it("needs a pain, a service and a near timeline or an engaged decision maker", () => {
    const base = { ...none, mainPain: "perde clientes", serviceInterest: "website" as const };
    expect(isQualified(none)).toBe(false);
    expect(isQualified(base)).toBe(false);
    expect(isQualified({ ...base, decisionMaker: true })).toBe(true);
    expect(isQualified({ ...none, decisionMaker: true })).toBe(false);
  });
  it("refuses values that are not on the list", () => {
    expect(qualificationSchema.safeParse({ budget_range: "muito" }).success).toBe(false);
  });
  it("Meta user ids are not sent to the CRM", async () => {
    expect(await crmIdentifiers([{ kind: "whatsapp", value: "BR.1" }])).toEqual([]);
  });
});
