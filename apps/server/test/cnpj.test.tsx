import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { hashSuppressionKey } from "@wbz/core";
import { cnpjRuns, companies, fieldSources, jobs, suppressions } from "@wbz/db";
import { asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.tsx";
import { loadSettings } from "../src/lib/env.ts";
import { findZips, readLines, splitRow } from "../src/lib/receita-files.ts";
import { type CnpjSource, importCnpj } from "../src/services/cnpj.ts";
import { drain, fakeHttp, html, json, makeRuntime, testIo } from "./fakes.ts";
import { countRows, SECRET, TEST_DB_URL, useTestDb } from "./helpers.ts";

const db = useTestDb();
const settings = loadSettings({
  DATABASE_URL: TEST_DB_URL,
  SUPPRESSION_SECRET: SECRET,
  ENVIRONMENT: "test",
  AUTH_MODE: "none",
});

const digits = (base: string) => {
  const one = (s: string) => {
    let sum = 0;
    let w = 2;
    for (let i = s.length - 1; i >= 0; i--) {
      sum += (s.charCodeAt(i) - 48) * w;
      w = w === 9 ? 2 : w + 1;
    }
    return sum % 11 < 2 ? 0 : 11 - (sum % 11);
  };
  const a = one(base);
  return `${a}${one(base + a)}`;
};

/** One line of ESTABELECIMENTOS. */
function est(root: string, over: Record<number, string> = {}) {
  const c = Array<string>(30).fill("");
  const all = {
    0: root,
    1: "0001",
    3: "1",
    4: `SORRISO ${root}`,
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
    22: `3311${root.slice(-4)}`,
    27: `CONTATO@S${root}.TEST`,
    ...over,
  };
  Object.assign(c, all);
  c[2] ||= digits(`${c[0]}${c[1]}`);
  return c;
}
const emp = (root: string, nature = "2062", size = "03") => [
  root,
  `CLINICA ${root} LTDA`,
  nature,
  "49",
  "1,00",
  size,
  "",
];
const line = (c: string[]) => c.map((f) => `"${f.replaceAll('"', '""')}"`).join(";");

function source(ests: string[][], emps: string[][]): CnpjSource {
  const from = (rows: string[][]) =>
    async function* (keep: (l: string) => boolean = () => true) {
      for (const r of rows) if (keep(line(r))) yield splitRow(line(r));
    };
  return {
    dataset: "2026-12",
    cities: from([
      ["8785", "PASSO FUNDO"],
      ["8081", "CHAPECO"],
    ]),
    establishments: from(ests),
    companies: from(emps),
  };
}
const run = (over: Partial<typeof cnpjRuns.$inferInsert> = {}) =>
  db.insert(cnpjRuns).values({
    niche: "clínica odontológica",
    cnaes: ["8630504"],
    cities: [{ name: "Passo Fundo", state: "RS" }],
    ...over,
  });
const go = (s: CnpjSource) => importCnpj(db, settings, s, () => {});

describe("Receita Federal import", () => {
  it("brings in matching companies with their source, and queues their audit", async () => {
    await run();
    await go(
      source(
        [
          est("11111111"),
          est("22222222", { 11: "4774100" }), // other activity
          est("33333333", { 20: "8081", 19: "SC" }), // other city
          est("44444444", { 5: "08" }), // closed
        ],
        ["11111111", "22222222", "33333333", "44444444"].map((r) => emp(r)),
      ),
    );
    const [c, ...others] = await db.select().from(companies);
    expect(others).toHaveLength(0);
    expect(c).toMatchObject({
      name: "Sorriso 11111111",
      legalName: "Clinica 11111111 Ltda",
      cnpj: `111111110001${digits("111111110001")}`,
      city: "Passo Fundo",
      state: "RS",
      email: "contato@s11111111.test",
      phoneE164: "+555433111111",
      companySize: "small",
      openedOn: "2015-03-10",
      cnae: "8630504",
      source: "cnpj",
    });
    const src = await db.select().from(fieldSources);
    expect(src.every((s) => s.source === "cnpj" && s.sourceRef === "cnpj:2026-12")).toBe(true);
    expect(src.map((s) => s.field)).toEqual(expect.arrayContaining(["cnpj", "legalName", "openedOn", "email"]));
    expect((await db.select().from(jobs)).map((j) => j.kind)).toEqual(["audit_lead"]);
    expect((await db.select().from(cnpjRuns))[0]).toMatchObject({
      status: "done",
      dataset: "2026-12",
      matched: 1,
      created: 1,
    });
  });

  it("leaves out sole traders, branches and companies with no contact of their own", async () => {
    await run();
    const shared = "ESCRITORIO@CONTADORA.TEST";
    await go(
      source(
        [
          est("11111111"), // MEI
          est("22222222", { 1: "0002", 3: "2" }), // branch
          est("33333333", { 22: "", 27: shared }),
          est("44444444", { 22: "", 27: shared, 11: "9602501" }),
          est("55555555", { 22: "", 27: shared, 11: "4774100" }),
          est("66666666", { 22: "", 27: "JOAO.CONTABILIDADE@GMAIL.COM" }),
          est("77777777"), // not in EMPRESAS: can't tell what it is
          est("88888888"),
        ],
        [emp("11111111", "2135"), ...["22222222", "33333333", "66666666", "88888888"].map((r) => emp(r))],
      ),
    );
    expect((await db.select().from(companies)).map((c) => c.name)).toEqual(["Sorriso 88888888"]);
    expect((await db.select().from(cnpjRuns))[0]).toMatchObject({ matched: 6, skipped: 5, created: 1 });
  });

  it("honours opt-outs and the limit", async () => {
    await db.insert(suppressions).values({
      kind: "cnpj",
      valueHash: await hashSuppressionKey({ kind: "cnpj", value: `111111110001${digits("111111110001")}` }, SECRET),
      reason: "asked",
    });
    await run({ maxLeads: 2 });
    const roots = ["11111111", "22222222", "33333333"];
    await go(
      source(
        roots.map((r, i) => est(r, { 10: `201${i}0101` })),
        roots.map((r) => emp(r)),
      ),
    );
    expect((await db.select().from(companies)).map((c) => c.name)).toEqual(["Sorriso 22222222"]);
    expect((await db.select().from(cnpjRuns))[0]).toMatchObject({ suppressed: 1, created: 1, skipped: 1 });
  });

  it("is safe to repeat, and handles the alphanumeric CNPJ", async () => {
    const s = source([est("12ABC345", { 1: "01DE" })], [emp("12ABC345")]);
    await run();
    await go(s);
    await run();
    await go(s);
    expect((await db.select().from(companies)).map((c) => c.cnpj)).toEqual(["12ABC34501DE35"]);
    const runs = await db.select().from(cnpjRuns).orderBy(asc(cnpjRuns.createdAt));
    expect(runs.map((r) => [r.created, r.merged])).toEqual([
      [1, 0],
      [0, 1],
    ]);
    expect(await db.$count(fieldSources, eq(fieldSources.field, "legalName"))).toBe(1);
  });

  it("updates leads whose CNPJ is known, without a sole trader's name", async () => {
    const values = { normalizedName: "x", matchName: "x", source: "google_places" as const };
    await db.insert(companies).values([
      { ...values, name: "A", cnpj: `111111110001${digits("111111110001")}` },
      { ...values, name: "B", cnpj: `222222220001${digits("222222220001")}` },
    ]);
    const r = await go(source([est("11111111"), est("22222222")], [emp("11111111", "2135", "01"), emp("22222222")]));
    expect(r).toMatchObject({ runs: 0, enriched: 2 });
    const rows = await db.select().from(companies).orderBy(companies.name);
    expect(rows.map((c) => [c.name, c.legalName, c.companySize])).toEqual([
      ["A", null, "micro"],
      ["B", "Clinica 22222222 Ltda", "small"],
    ]);
  });

  it("fails a selection with a city the files don't have", async () => {
    await run({ cities: [{ name: "Passo Findo", state: "RS" }] });
    await go(source([], []));
    expect((await db.select().from(cnpjRuns))[0]).toMatchObject({ status: "failed" });
  });

  it("finds the company's site from its own email domain only when the page is theirs", async () => {
    const { http } = fakeHttp([
      ["https://s11111111.test", () => html("<title>x</title><p>Fale com a Sorriso 11111111</p>")],
      ["https://contadora.test", () => html("<title>Contadora</title>")],
      ["https://www.googleapis.com/pagespeedonline/", () => json({})],
    ]);
    const { rt, queue } = makeRuntime(db, http);
    await run();
    await go(
      source(
        [est("11111111"), est("22222222", { 4: "PAMPA ODONTO", 27: "SAC@CONTADORA.TEST" })],
        [emp("11111111"), emp("22222222")],
      ),
    );
    for (const j of await db.select().from(jobs)) await queue.send(j.id);
    await drain(rt, queue);
    const sites = Object.fromEntries((await db.select().from(companies)).map((c) => [c.name, c.websiteUrl]));
    expect(sites).toEqual({ "Sorriso 11111111": "https://s11111111.test", "Pampa Odonto": null });
  });

  it("reads the official zips as a stream", async () => {
    const dir = await mkdtemp(join(tmpdir(), "receita-"));
    const text = `${line(["8785", 'SÃO JOSÉ; "X"'])}\r\n${line(["8081", "CHAPECO"])}\n`;
    const name = Buffer.from("F.K03200$Z.D61214.MUNICCSV");
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(name.length, 26);
    const trailer = Buffer.from("PK\u0001\u0002 the central directory");
    await writeFile(
      join(dir, "Municipios.zip"),
      Buffer.concat([header, name, deflateRawSync(Buffer.from(text, "latin1")), trailer]),
    );
    const [zip] = await findZips(dir, "Municipios");
    const rows: string[][] = [];
    for await (const lines of readLines(zip as string)) rows.push(...lines.map(splitRow));
    expect(rows).toEqual([
      ["8785", 'SÃO JOSÉ; "X"'],
      ["8081", "CHAPECO"],
    ]);
  });
});

describe("CNPJ screen", () => {
  const app = createApp(settings, async () => ({ db, settings }), testIo());
  const post = (body: Record<string, string>) =>
    app.request("/cnpj", {
      method: "POST",
      body: new URLSearchParams(body),
      headers: { Origin: "http://localhost", "Content-Type": "application/x-www-form-urlencoded" },
    });

  it("saves a selection and says what it can't read", async () => {
    const good = { niche: "dentistas", cnaes: "8630-5/04", cities: "Passo Fundo/RS\nChapecó - SC", maxLeads: "100" };
    const bad = await post({ ...good, cnaes: "dentista", cities: "Passo Fundo" });
    expect(bad.status).toBe(422);
    expect(await bad.text()).toContain("not a CNAE code (like 8630-5/04): dentista");
    expect(await countRows(db, "cnpj_runs")).toBe(0);
    expect((await post(good)).status).toBe(303);
    expect((await db.select().from(cnpjRuns))[0]).toMatchObject({
      cnaes: ["8630504"],
      cities: [
        { name: "Passo Fundo", state: "RS" },
        { name: "Chapecó", state: "SC" },
      ],
      withContactOnly: false,
    });
    expect(await (await app.request("/cnpj")).text()).toContain("8630-5/04");
  });
});
