import { describe, expect, it } from "vitest";
import {
  availableChannels,
  checkDraft,
  type DraftCheckInput,
  defaultConfig,
  emailFooter,
  hasErrors,
  loadAppConfig,
  newRefCode,
  nextSendTime,
  pageEmails,
  pickBusinessEmail,
  startOfDaySP,
  whatsappLink,
} from "../src/index.ts";

const brand = { ...defaultConfig.brand, whatsappNumber: "+5554999990000" };
const link = whatsappLink(brand, "email", "ABC234");
const check = (over: Partial<DraftCheckInput>) =>
  checkDraft({
    channel: "email",
    subject: "Site da clínica",
    body: `Oi!\n${link}`,
    link,
    brand,
    limits: defaultConfig.outreach,
    ...over,
  });
const messages = (over: Partial<DraftCheckInput>) => check(over).map((i) => `${i.level}: ${i.message}`);

describe("tracking link", () => {
  it("carries the code in a prefilled message", () => {
    const url = new URL(link);
    expect(url.origin + url.pathname).toBe("https://wa.me/5554999990000");
    expect(url.searchParams.get("text")).toBe("Oi! Vim pelo e-mail da Webcraftz [ref:ABC234]");
  });
  it("codes are unambiguous and don't repeat", () => {
    const codes = Array.from({ length: 2000 }, () => newRefCode());
    expect(new Set(codes).size).toBe(2000);
    expect(codes.every((c) => /^[A-HJKMNP-Z2-9]{6}$/.test(c))).toBe(true);
  });
});

describe("checkDraft", () => {
  it("accepts a clean message", () => expect(check({})).toEqual([]));

  it.each([
    ["no link", { body: "Oi!" }, /WhatsApp link/],
    ["another lead's code", { body: `Oi ${whatsappLink(brand, "email", "ZZZ999")}` }, /WhatsApp link/],
    ["an unfilled placeholder", { body: `Oi {{NOME}} ${link}` }, /placeholder/],
    ["no subject", { subject: " " }, /no subject/],
    ["a header injection in the subject", { subject: "Oi\r\nBcc: x@y.test" }, /single line/],
    ["a foreign link", { body: `Veja https://evil.test/a ${link}` }, /Link not allowed/],
    ["a bare foreign domain", { body: `Veja phishing.com.br ${link}` }, /Link not allowed/],
    ["a lookalike of the brand", { body: `Veja https://webcraftz.com.br.evil.com ${link}` }, /Link not allowed/],
    ["a link hidden behind userinfo", { body: `Veja https://webcraftz.com.br@evil.com/x ${link}` }, /Link not allowed/],
  ])("refuses %s", (_name, over, message) => {
    const issues = check(over);
    expect(hasErrors(issues)).toBe(true);
    expect(issues.map((i) => i.message).join()).toMatch(message);
  });

  it("allows the seller's own site", () => {
    expect(check({ body: `Veja webcraftz.com.br e https://www.webcraftz.com.br/cases ${link}` })).toEqual([]);
  });
  it("enforces 300 characters on LinkedIn, link included", () => {
    const li = whatsappLink(brand, "linkedin_note", "ABC234");
    const at = (n: number) =>
      messages({ channel: "linkedin_note", subject: null, link: li, body: `${"a".repeat(n - li.length - 1)} ${li}` });
    expect(at(300)).toEqual([]);
    expect(at(301)[0]).toMatch(/error: LinkedIn note has 301/);
  });
  it("warns about length and about numbers the model was not given", () => {
    const knownText = "Site leva 9,2s";
    expect(messages({ knownText, body: `Seu site leva 9,2s e perde 73% dos clientes. ${link}` })[0]).toMatch(
      /warning.*73/,
    );
    expect(messages({ knownText, body: `Seu site leva 9.2s, 3 ajustes resolvem. ${link}` })).toEqual([]);
    expect(messages({ body: `${"a ".repeat(130)}${link}` })[0]).toMatch(/130 words/);
  });
});

it("every email footer names the sender and carries both ways to opt out", () => {
  const f = emailFooter(brand, "https://app.test/o/abc");
  expect(f).toContain("Diego Vargas · Webcraftz");
  expect(f).toContain("remover");
  expect(f).toContain("https://app.test/o/abc");
});

describe("channels and addresses", () => {
  it("never offers WhatsApp or phone, and needs a real LinkedIn URL", () => {
    expect(
      availableChannels({ email: "a@b.test", instagramHandle: "x", linkedinUrl: "https://www.linkedin.com/in/x" }),
    ).toEqual(["email", "instagram_dm", "linkedin_note"]);
    expect(availableChannels({ email: null, instagramHandle: null, linkedinUrl: "https://evil.test/in/x" })).toEqual(
      [],
    );
  });
  it.each([
    [["dev@agencia.com.br", "ana@sorriso.com.br", "contato@sorriso.com.br"], "contato@sorriso.com.br"],
    [["sorriso@gmail.com", "ana@sorriso.com.br"], "ana@sorriso.com.br"],
    [["dev@agencia.com.br"], null],
    [["dev@agencia.com.br", "sorriso@gmail.com"], "sorriso@gmail.com"],
    [["noreply@sorriso.com.br", "logo@2x.png"], null],
  ])("picks from %j", (emails, want) => {
    expect(pickBusinessEmail(emails, "sorriso.com.br")).toBe(want);
  });
  it("reads addresses from links and visible text, not from scripts", () => {
    const html = `<a href="mailto:Contato@Sorriso.com.br?subject=x">e</a><p>ana@sorriso.com.br</p><script>"k@hidden.com"</script>`;
    expect(pageEmails(html).sort()).toEqual(["ana@sorriso.com.br", "contato@sorriso.com.br"]);
  });
});

describe("sending window (São Paulo)", () => {
  const cfg = defaultConfig.email;
  const idle = { sentToday: 0, lastSentAt: null };
  const at = (iso: string) => new Date(iso);
  // 2026-12-23 is a Wednesday. 12:00Z = 09:00 in São Paulo.
  it("the day starts at 03:00 UTC", () => {
    expect(startOfDaySP(at("2026-12-23T02:59:00Z")).toISOString()).toBe("2026-12-22T03:00:00.000Z");
    expect(startOfDaySP(at("2026-12-23T03:00:00Z")).toISOString()).toBe("2026-12-23T03:00:00.000Z");
  });
  it.each([
    ["inside the window", "2026-12-23T15:00:00Z", idle, "2026-12-23T15:00:00.000Z"],
    ["before it opens", "2026-12-23T10:00:00Z", idle, "2026-12-23T12:00:00.000Z"],
    ["after it closes", "2026-12-23T21:00:00Z", idle, "2026-12-24T12:00:00.000Z"],
    ["Friday night waits for Monday", "2026-12-25T22:00:00Z", idle, "2026-12-28T12:00:00.000Z"],
    ["the cap is used up", "2026-12-23T15:00:00Z", { sentToday: 20, lastSentAt: null }, "2026-12-24T12:00:00.000Z"],
    [
      "too soon after the last one",
      "2026-12-23T15:00:00Z",
      { sentToday: 1, lastSentAt: at("2026-12-23T14:58:00Z") },
      "2026-12-23T15:02:00.000Z",
    ],
  ])("%s", (_n, now, state, want) => {
    expect(nextSendTime(at(now), state, cfg).toISOString()).toBe(want);
  });
  it("the cap can't be configured above 50", () => {
    expect(() => loadAppConfig(JSON.stringify({ email: { dailyCap: 51 } }))).toThrow();
  });
});
