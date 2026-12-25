import { describe, expect, it } from "vitest";
import {
  buildFindings,
  defaultConfig,
  discoverySchema,
  discoveryUrl,
  extractHtmlChecks,
  isNaturalPerson,
  linkPageHost,
  matchesFilter,
  normalizeCnae,
  normalizeCnpj,
  parseCityUf,
  readCompany,
  readEstablishment,
  readProfile,
  siteFromProfile,
  soleCnpjIn,
  titleCase,
} from "../src/index.ts";

const NOW = new Date("2026-12-20T12:00:00Z");

describe("normalizeCnpj", () => {
  it("accepts the numeric and the alphanumeric format", () => {
    expect(normalizeCnpj("11.222.333/0001-81")).toBe("11222333000181");
    expect(normalizeCnpj("12.ABC.345/01DE-35")).toBe("12ABC34501DE35"); // Receita's published example
    expect(normalizeCnpj("12.abc.345/01de-35")).toBe("12ABC34501DE35");
  });
  it("refuses a wrong check digit, repeated characters and other lengths", () => {
    expect(normalizeCnpj("11.222.333/0001-82")).toBeNull();
    expect(normalizeCnpj("12ABC34501DE36")).toBeNull();
    expect(normalizeCnpj("00000000000000")).toBeNull();
    expect(normalizeCnpj("1122233300018")).toBeNull();
    expect(normalizeCnpj("112223330001A1")).toBeNull();
  });
  it("reads the one CNPJ of a footer, and nothing when there are two", () => {
    expect(soleCnpjIn("Sorriso Ltda CNPJ 11.222.333/0001-81. CNPJ: 11.222.333/0001-81")).toBe("11222333000181");
    expect(soleCnpjIn("11.222.333/0001-81 e 12.ABC.345/01DE-35")).toBeNull();
    const html = "<body><footer>CNPJ 11.222.333/0001-81</footer></body>";
    expect(extractHtmlChecks(html, "https://x.com.br/").cnpj).toBe("11222333000181");
  });
});

const profile = (over: Record<string, unknown> = {}) =>
  readProfile(
    discoverySchema.parse({
      business_discovery: {
        username: "Clinica.Sorriso",
        biography: "Dentista",
        website: "https://linktr.ee/sorriso",
        followers_count: 3200,
        media_count: 90,
        media: {
          data: [
            { timestamp: "2026-12-18T10:00:00+0000" },
            { timestamp: "2026-12-01T10:00:00+0000" },
            { timestamp: "2026-10-01T10:00:00+0000" },
          ],
        },
        ...over,
      },
    }),
    NOW,
  );

describe("Instagram profile", () => {
  it("asks for one handle and never lets it change the query", () => {
    const url = discoveryUrl("v26.0", "178", "@Sorriso");
    expect(url).toContain("/v26.0/178?fields=business_discovery.username%28sorriso%29");
    expect(url).not.toContain("caption");
    expect(() => discoveryUrl("v26.0", "178", "a){id}")).toThrow();
  });
  it("counts the posts of the last 30 days", () => {
    expect(profile()).toMatchObject({ handle: "clinica.sorriso", posts30d: 2, followers: 3200 });
  });
  it("tells a link page from the company's site", () => {
    expect(linkPageHost("https://linktr.ee/x")).toBe("linktr.ee");
    expect(siteFromProfile(profile())).toBeNull();
    expect(siteFromProfile(profile({ website: "https://wa.me/55" }))).toBeNull();
    expect(siteFromProfile(profile({ website: "http://sorriso.com.br" }))).toBe("http://sorriso.com.br");
    expect(siteFromProfile(profile({ website: "javascript:alert(1)" }))).toBeNull();
  });

  const facts = {
    status: "no_website" as const,
    url: null,
    niche: null,
    html: null,
    pagespeed: null,
    brokenLinks: null,
    reviews: null,
    place: null,
  };
  const codes = (f: Parameters<typeof buildFindings>[0]) => buildFindings(f, defaultConfig, NOW).map((x) => x.code);
  it("turns an active profile with no site into findings with the numbers", () => {
    const found = buildFindings({ ...facts, instagram: profile() }, defaultConfig, NOW);
    expect(found.map((f) => f.code)).toEqual(["instagram_active_no_site", "instagram_link_page", "no_website"]);
    expect(found[0]?.text).toBe(
      "Instagram ativo (@clinica.sorriso: 3.200 seguidores, 2 posts em 30 dias), mas sem site próprio para onde levar as pessoas.",
    );
  });
  it("says nothing about a quiet profile with no link", () => {
    expect(codes({ ...facts, instagram: profile({ website: null, media: { data: [] } }) })).toEqual(["no_website"]);
  });
  it("does not claim a company has no site when no source would say so", () => {
    expect(codes({ ...facts, siteUnknown: true })).toEqual(["site_not_found"]);
  });
});

const row = (over: Record<number, string> = {}) => {
  const c = Array<string>(30).fill("");
  Object.assign(c, {
    0: "11222333",
    1: "0001",
    2: "81",
    3: "1",
    4: "SORRISO; ODONTO",
    5: "02",
    10: "20150310",
    11: "8630504",
    13: "RUA",
    14: "MORON",
    15: "100",
    17: "CENTRO",
    19: "RS",
    20: "8785",
    21: "54",
    22: "33110000",
    27: "CONTATO@SORRISO.TEST",
    ...over,
  });
  return c;
};

describe("Receita Federal rows", () => {
  it("reads an active establishment", () => {
    expect(readEstablishment(row())).toMatchObject({
      cnpj: "11222333000181",
      openedOn: "2015-03-10",
      phones: ["5433110000"],
      email: "contato@sorriso.test",
      address: "RUA MORON, 100, CENTRO",
    });
  });
  it("leaves out closed companies, broken numbers and impossible dates", () => {
    expect(readEstablishment(row({ 5: "08" }))).toBeNull();
    expect(readEstablishment(row({ 2: "82" }))).toBeNull();
    expect(readEstablishment(row({ 10: "20150231" }))?.openedOn).toBeNull();
  });
  it("matches the main activity and the city", () => {
    const e = readEstablishment(row({ 12: "4774100" }));
    if (!e) throw new Error("row should parse");
    const cities = [{ state: "RS", codes: ["8785"] }];
    expect(matchesFilter(e, { cnaes: ["8630"], cities })).toBe(true);
    expect(matchesFilter(e, { cnaes: ["4774100"], cities })).toBe(false);
    expect(matchesFilter(e, { cnaes: ["8630"], cities: [{ state: "SC", codes: ["8785"] }] })).toBe(false);
  });
  it("knows a sole trader from a company", () => {
    const c = (nature: string) => readCompany(["11222333", "SORRISO LTDA", nature, "49", "1000,00", "03", ""]);
    expect(isNaturalPerson(c("2135") as never)).toBe(true);
    expect(c("2062")).toMatchObject({ size: "small" });
  });
  it("reads what the operator types", () => {
    expect(normalizeCnae("8630-5/04")).toBe("8630504");
    expect(normalizeCnae("dentista")).toBeNull();
    expect(parseCityUf("Passo Fundo/rs")).toEqual({ name: "Passo Fundo", state: "RS" });
    expect(parseCityUf("Embu-Guaçu - SP")).toEqual({ name: "Embu-Guaçu", state: "SP" });
    expect(parseCityUf("Passo Fundo")).toBeNull();
    expect(titleCase("CLINICA SORRISO DE PASSO FUNDO LTDA")).toBe("Clinica Sorriso de Passo Fundo Ltda");
  });
});
