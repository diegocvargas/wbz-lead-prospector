import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildCrmPush,
  type CrmPushInput,
  crmSuppressionHash,
  hashSuppressionKey,
  stageFromCrm,
  suppressionHashes,
  verifyCrmSignature,
} from "../src/index.ts";

/** The payload both repositories test against (wbzcrm tests/Fixtures/prospector-put-lead.json). */
const contract = JSON.parse(
  readFileSync(new URL("../../../apps/server/test/fixtures/crm-put-lead.json", import.meta.url), "utf8"),
);
const at = new Date("2026-11-20T12:00:00Z");
const src = (field: string, value: string, source: CrmPushInput["sources"][number]["source"] = "website_audit") => ({
  field,
  value,
  source,
  collectedAt: at,
});

const input = (over: Partial<CrmPushInput["company"]> = {}, rest: Partial<CrmPushInput> = {}): CrmPushInput => ({
  company: {
    name: "Clínica Sorriso",
    city: "Passo Fundo",
    state: "RS",
    cnpj: "11222333000181",
    email: "contato@clinicasorriso.com.br",
    phoneE164: "+5554999990000",
    websiteUrl: "https://www.clinicasorriso.com.br",
    instagramHandle: "clinicasorriso",
    niche: "odontologia",
    platform: "wix",
    stage: "qualified",
    ...over,
  },
  contacts: [{ name: "Ana Souza", role: "Sócia", email: "ana@clinicasorriso.com.br", phoneE164: "+5554988887777" }],
  score: { fit: 82, pay: 64, priority: 75, tier: "A" },
  findings: [
    {
      code: "slow_mobile",
      severity: "high",
      text: "Site leva 9,2s para carregar no celular (PageSpeed 23/100)",
    },
  ],
  sources: [src("phoneE164", "+5554999990000"), src("websiteUrl", "https://www.clinicasorriso.com.br")],
  prospectorUrl: "https://prospector.example/leads/9f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f",
  occurredAt: new Date("2026-11-26T18:00:00Z"),
  ...rest,
});

describe("buildCrmPush", () => {
  it("matches the contract's payload", () => {
    const p = buildCrmPush(input());
    const { qualification: _q, scores, field_sources: _f, occurred_at: _o, ...same } = contract;
    const { reasoning: _r, ...numbers } = scores;
    expect(p).toMatchObject({ ...same, scores: numbers });
    expect(p.occurred_at).toBe("2026-11-26T18:00:00.000Z");
    expect(p.field_sources).toContainEqual({
      field: "phone_e164",
      source: "website_audit",
      collected_at: "2026-11-20T12:00:00.000Z",
    });
  });

  it("sends what the WhatsApp bot learned, without the blanks", () => {
    const q = {
      mainPain: "x".repeat(600),
      serviceInterest: "website" as const,
      timeline: null,
      decisionMaker: false,
      budgetRange: null,
    };
    expect(buildCrmPush(input({}, { qualification: q })).qualification).toEqual({
      service_interest: "website",
      decision_maker: false,
      main_pain: "x".repeat(500),
    });
    expect(buildCrmPush(input())).not.toHaveProperty("qualification");
  });

  it("leaves out a phone and a website that only Google told us (ADR-0004)", () => {
    const p = buildCrmPush(
      input(
        {},
        {
          sources: [
            src("phoneE164", "+5554999990000", "google_places"),
            src("websiteUrl", "https://www.clinicasorriso.com.br", "google_places"),
          ],
        },
      ),
    );
    expect(p.company).not.toHaveProperty("phone_e164");
    expect(p.company).not.toHaveProperty("website_url");
    expect(p.company).not.toHaveProperty("domain");
    expect(p.dedupe).toEqual({ cnpj: "11222333000181" });
    expect(p.field_sources).toEqual([]);
  });

  it("prefers the value another source gave over Google's", () => {
    const p = buildCrmPush(
      input(
        { phoneE164: "+5554911112222" },
        { sources: [src("phoneE164", "+5554911112222", "google_places"), src("phoneE164", "+5554999990000")] },
      ),
    );
    expect(p.company.phone_e164).toBe("+5554999990000");
  });

  it("does not send the Google rating quoted by the no_website finding", () => {
    const text = "Não tem site próprio: no Google aparece sem site (nota 4,8 com 120 avaliações).";
    const p = buildCrmPush(input({}, { findings: [{ code: "no_website", severity: "high", text }] }));
    expect(JSON.stringify(p)).not.toContain("4,8");
  });

  it("cuts or drops what the CRM would refuse, instead of losing the lead", () => {
    const p = buildCrmPush(
      input(
        { name: "x".repeat(300), email: "not an email@x", niche: "n".repeat(100) },
        {
          contacts: Array.from({ length: 12 }, (_, i) => ({
            name: `P${i}`,
            role: null,
            email: null,
            phoneE164: "123",
          })),
          prospectorUrl: "http://localhost:8787/leads/x",
          score: null,
        },
      ),
    );
    expect(p.company.name).toHaveLength(160);
    expect(p.company.niche).toHaveLength(80);
    expect(p.company).not.toHaveProperty("email");
    expect(p.contacts).toHaveLength(10);
    expect(p.contacts[0]).toEqual({ name: "P0" });
    expect(p).not.toHaveProperty("prospector_url");
    expect(p).not.toHaveProperty("scores");
  });
});

describe("verifyCrmSignature", () => {
  const secret = `whsec_${"a".repeat(40)}`;
  const now = new Date("2026-12-25T12:00:00Z");
  const t = now.getTime() / 1000;
  const body = '{"type":"client.opted_out","nome":"Ação"}';
  const sign = (ts: number, b = body, s = secret) =>
    `t=${ts},v1=${createHmac("sha256", s).update(`${ts}.${b}`).digest("hex")}`;

  it("accepts the CRM's signature within 5 minutes", async () => {
    expect(await verifyCrmSignature(sign(t), body, secret, now)).toBe(true);
    expect(await verifyCrmSignature(sign(t - 300), body, secret, now)).toBe(true);
  });
  it.each([
    ["old", sign(t - 301)],
    ["from the future", sign(t + 301)],
    ["other body", sign(t, "{}")],
    ["other secret", sign(t, body, "x".repeat(40))],
    ["time changed", sign(t - 10).replace(`t=${t - 10}`, `t=${t}`)],
    ["malformed", "v1=abc"],
    ["missing", undefined],
  ])("refuses: %s", async (_name, header) => {
    expect(await verifyCrmSignature(header, body, secret, now)).toBe(false);
  });
});

describe("stageFromCrm", () => {
  it.each([
    ["replied", "qualified", "qualified"],
    ["call_booked", "qualified", null],
    ["call_booked", "proposal_sent", "proposal_sent"],
    ["proposal_sent", "qualified", "qualified"],
    ["won", "won", null],
    ["opted_out", "won", null],
    ["replied", null, null],
  ] as const)("%s with a deal at %s goes to %s", (current, target, want) => {
    expect(stageFromCrm(current, target)).toBe(want);
  });
});

describe("opt-outs shared with the CRM", () => {
  it("hashes values as the CRM does, and never stores that hash as it is", async () => {
    const plain = createHash("sha256").update("contato@sorriso.test").digest("hex");
    expect(await crmSuppressionHash(" Contato@Sorriso.test")).toBe(plain);
    const secret = "s".repeat(32);
    const hashes = await suppressionHashes({ kind: "email", value: "contato@sorriso.test" }, secret);
    expect(hashes).not.toContain(plain);
    expect(hashes).toContain(await hashSuppressionKey({ kind: "email", value: plain }, secret));
    expect(hashes).toContain(await hashSuppressionKey({ kind: "email", value: "contato@sorriso.test" }, secret));
  });
});
