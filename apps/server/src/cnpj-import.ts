/**
 * `pnpm cnpj:import <folder> [--month=2026-12]`: carries out the selections
 * made on the CNPJ screen, reading the Receita Federal files from a folder.
 * It runs on a computer, not on the server: the files have about 8 GB.
 */
import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createNodeDb } from "@wbz/db/node";
import { loadSettings } from "./lib/env.ts";
import { findZips, readLines, splitRow } from "./lib/receita-files.ts";
import { type CnpjSource, importCnpj } from "./services/cnpj.ts";

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

const envFile = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);
const { values, positionals } = parseArgs({ allowPositionals: true, options: { month: { type: "string" } } });
// pnpm runs this from apps/server; INIT_CWD is where the command was typed.
const folder = positionals[0]
  ? resolve(process.env.INIT_CWD ?? ".", positionals[0])
  : fail("Usage: pnpm cnpj:import <folder with the zips> [--month=2026-12]");
const dataset =
  (values.month ?? basename(folder)).match(/20\d{2}-(0[1-9]|1[0-2])/)?.[0] ??
  fail("Say which month the files are from, e.g. --month=2026-12. It is recorded as the source of the data.");

const [cities, establishments, companies] = await Promise.all([
  findZips(folder, "Municipios"),
  findZips(folder, "Estabelecimentos"),
  findZips(folder, "Empresas"),
]);
if (!cities.length || !establishments.length || !companies.length) {
  fail(`${folder} needs Municipios.zip and the Estabelecimentos and Empresas zips.`);
}
if (establishments.length < 10 || companies.length < 10) {
  console.warn(
    `Only ${establishments.length} of 10 Estabelecimentos and ${companies.length} of 10 Empresas zips are here: companies in the missing ones are not found.`,
  );
}

async function* rows(paths: string[], keep: (line: string) => boolean = () => true) {
  for (const path of paths) {
    console.log(`  ${basename(path)}`);
    for await (const lines of readLines(path)) {
      for (const line of lines) if (keep(line)) yield splitRow(line);
    }
  }
}
const source: CnpjSource = {
  dataset,
  cities: () => rows(cities),
  establishments: (keep) => rows(establishments, keep),
  companies: (keep) => rows(companies, keep),
};

const settings = loadSettings(process.env);
if (settings.env.ENVIRONMENT === "demo") fail("The demo only holds fake data.");
const { db, close } = createNodeDb(settings.env.DATABASE_URL, 2);
try {
  const r = await importCnpj(db, settings, source, console.log);
  console.log(`Done: ${r.runs} selection(s), ${r.enriched} known lead(s) updated.`);
  if (!r.runs) console.log("No selection was waiting. Create one on the CNPJ screen first.");
} finally {
  await close();
}
