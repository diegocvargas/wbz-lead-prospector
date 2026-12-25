import {
  type CnpjFilter,
  type CompanyRecord,
  type Establishment,
  isAccountantEmail,
  isNaturalPerson,
  matchesFilter,
  normalizeEmail,
  normalizePhone,
  normalizeText,
  readCompany,
  readEstablishment,
  titleCase,
  yearsSince,
} from "@wbz/core";
import { cnpjRuns, companies, type Db, type DbOrTx, fieldSources, type Tx } from "@wbz/db";
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import type { Settings } from "../lib/env.ts";
import { runImport } from "./import.ts";
import { enqueue } from "./jobs.ts";

/** Import and enrichment from the Receita Federal open data. ADR-0013. */

export type CnpjRun = typeof cnpjRuns.$inferSelect;
export type NewCnpjRun = Pick<
  CnpjRun,
  "niche" | "cnaes" | "cities" | "headOfficeOnly" | "withContactOnly" | "minYears" | "maxLeads"
>;

export const createRun = (db: Db, input: NewCnpjRun) => db.insert(cnpjRuns).values(input);
export const listRuns = (db: DbOrTx) => db.select().from(cnpjRuns).orderBy(desc(cnpjRuns.createdAt)).limit(100);

/** Only a selection that has not started, or failed, can go: the others say where leads came from. */
export async function deleteRun(db: Db, id: string): Promise<boolean> {
  const rows = await db
    .delete(cnpjRuns)
    .where(and(eq(cnpjRuns.id, id), inArray(cnpjRuns.status, ["pending", "failed"])))
    .returning({ id: cnpjRuns.id });
  return rows.length > 0;
}

/** Reads one kind of file, already split in fields. `keep` sees the raw line, to skip most of them cheaply. */
export interface CnpjSource {
  /** Month of the files, e.g. "2026-12". */
  dataset: string;
  cities(): AsyncIterable<string[]>;
  establishments(keep: (line: string) => boolean): AsyncIterable<string[]>;
  companies(keep: (line: string) => boolean): AsyncIterable<string[]>;
}

interface Selected {
  run: CnpjRun;
  filter: CnpjFilter;
  matches: Establishment[];
}

/** `"11222333";"0001";"81";…` → "11222333000181". */
const cnpjOf = (line: string) => line.slice(1, 9) + line.slice(12, 16) + line.slice(19, 21);

/**
 * Carry out every waiting selection in one pass over the files, and fill in
 * the leads whose CNPJ we already know. Repeating it is safe: a company
 * already imported is matched by its CNPJ.
 */
export async function importCnpj(
  db: Db,
  settings: Settings,
  source: CnpjSource,
  log: (line: string) => void,
  now = new Date(),
) {
  const cfg = settings.config.cnpj;
  const waiting = await db
    .select()
    .from(cnpjRuns)
    // `running` here means an import that was interrupted.
    .where(inArray(cnpjRuns.status, ["pending", "running"]))
    .orderBy(asc(cnpjRuns.createdAt));
  const known = await db
    .select({ id: companies.id, cnpj: companies.cnpj })
    .from(companies)
    .where(and(isNotNull(companies.cnpj), ne(companies.stage, "opted_out")));
  const knownIds = new Map(known.map((k) => [k.cnpj as string, k.id]));

  const codes = new Map<string, string[]>();
  for await (const [code, name] of source.cities()) {
    const key = normalizeText(name);
    if (code && key) codes.set(key, [...(codes.get(key) ?? []), code]);
  }
  const selected: Selected[] = [];
  for (const run of waiting) {
    const unknown = run.cities.filter((c) => !codes.has(normalizeText(c.name))).map((c) => c.name);
    if (unknown.length) {
      await finish(db, run.id, { status: "failed", error: `Not in the list of cities: ${unknown.join(", ")}` }, now);
      log(`Selection "${run.niche}" skipped: unknown city ${unknown.join(", ")}`);
      continue;
    }
    await db
      .update(cnpjRuns)
      .set({ status: "running", dataset: source.dataset, startedAt: now, error: null })
      .where(eq(cnpjRuns.id, run.id));
    const cities = run.cities.map((c) => ({ state: c.state, codes: codes.get(normalizeText(c.name)) ?? [] }));
    selected.push({ run, filter: { cnaes: run.cnaes, cities }, matches: [] });
  }
  if (!selected.length && !knownIds.size) return { runs: 0, enriched: 0 };

  // Read every company of the chosen cities, not only the chosen activities: that shows which contacts are shared.
  const places = [
    ...new Set(selected.flatMap((s) => s.filter.cities.flatMap((c) => c.codes.map((x) => [c.state, x])))),
  ].map(([state, code]) => `${state}";"${code}`);
  // One expression instead of a search per city: this runs on some 70 million lines.
  const inPlaces = places.length ? new RegExp(`;"(?:${places.join("|")})";`) : null;
  const contacts = new Map<string, number>();
  const found = new Map<string, Establishment>();
  log("Reading establishments…");
  for await (const row of source.establishments(
    (line) => knownIds.has(cnpjOf(line)) || Boolean(inPlaces?.test(line)),
  )) {
    const e = readEstablishment(row);
    if (!e) continue;
    for (const c of [e.email, ...e.phones]) if (c) contacts.set(c, (contacts.get(c) ?? 0) + 1);
    if (knownIds.has(e.cnpj)) found.set(e.cnpj, e);
    for (const s of selected) if (matchesFilter(e, s.filter)) s.matches.push(e);
  }

  const roots = new Set([...found.values(), ...selected.flatMap((s) => s.matches)].map((e) => e.root));
  const records = new Map<string, CompanyRecord>();
  log(`Reading company names for ${roots.size} businesses…`);
  if (roots.size) {
    for await (const row of source.companies((line) => roots.has(line.slice(1, 9)))) {
      const c = readCompany(row);
      if (c) records.set(c.root, c);
    }
  }

  let enriched = 0;
  for (const [cnpj, e] of found) {
    const id = knownIds.get(cnpj);
    if (!id) continue;
    await db.transaction((tx) => applyRecord(tx, id, e, records.get(e.root), source.dataset));
    enriched++;
  }

  for (const s of selected) {
    try {
      const counts = await importSelection(db, settings, s, records, contacts, source.dataset, now);
      await finish(db, s.run.id, { status: "done", ...counts }, now);
      log(`"${s.run.niche}": ${counts.created} new, ${counts.merged} already known, ${counts.review} to review`);
    } catch (err) {
      await finish(db, s.run.id, { status: "failed", error: err instanceof Error ? err.name : "Error" }, now);
      throw err;
    }
  }
  return {
    runs: selected.length,
    enriched,
    shared: [...contacts.values()].filter((n) => n > cfg.maxSharedContact).length,
  };
}

const finish = (db: Db, id: string, set: Partial<CnpjRun>, now: Date) =>
  db
    .update(cnpjRuns)
    .set({ ...set, finishedAt: now })
    .where(eq(cnpjRuns.id, id));

async function importSelection(
  db: Db,
  settings: Settings,
  s: Selected,
  records: Map<string, CompanyRecord>,
  contacts: Map<string, number>,
  dataset: string,
  now: Date,
) {
  const { run } = s;
  const { batchSize, maxSharedContact } = settings.config.cnpj;
  const own = (v: string) => (contacts.get(v) ?? 0) <= maxSharedContact;
  const candidates = s.matches.flatMap((e) => {
    const record = records.get(e.root);
    // No record means we can't tell a company from a person, so it stays out.
    if (!record || isNaturalPerson(record)) return [];
    if (run.headOfficeOnly && !e.headOffice) return [];
    if ((yearsSince(e.openedOn, now) ?? 0) < run.minYears) return [];
    const mail = normalizeEmail(e.email);
    const email = mail && own(mail) && !isAccountantEmail(mail, e.cnae) ? mail : null;
    const phone = e.phones.filter(own).find((p) => normalizePhone(p)) ?? null;
    if (run.withContactOnly && !email && !phone) return [];
    return [{ e, record, email, phone }];
  });
  // Over the limit, the ones we can write to come first, then the oldest businesses.
  candidates.sort(
    (a, b) =>
      Number(Boolean(b.email)) - Number(Boolean(a.email)) ||
      (a.e.openedOn ?? "9999").localeCompare(b.e.openedOn ?? "9999") ||
      a.e.cnpj.localeCompare(b.e.cnpj),
  );
  const chosen = candidates.slice(0, run.maxLeads);
  const totals = {
    matched: s.matches.length,
    skipped: s.matches.length - chosen.length,
    created: 0,
    merged: 0,
    review: 0,
    suppressed: 0,
  };
  const cityName = new Map(
    s.filter.cities.flatMap((c, i) => c.codes.map((code) => [`${c.state}${code}`, run.cities[i]?.name ?? ""])),
  );
  for (let at = 0; at < chosen.length; at += batchSize) {
    const batch = chosen.slice(at, at + batchSize);
    const report = await runImport(
      db,
      { config: settings.config, suppressionSecret: settings.env.SUPPRESSION_SECRET },
      {
        source: "cnpj",
        filename: `Receita Federal ${dataset}: ${run.niche}`.slice(0, 200),
        content: `${dataset}:${batch.map((b) => b.e.cnpj).join()}`,
        rows: batch.map(({ e, record, email, phone }) => ({
          company: titleCase(e.tradeName ?? record.legalName).slice(0, 200),
          niche: run.niche,
          city: cityName.get(`${e.state}${e.cityCode}`) ?? "",
          state: e.state,
          cnpj: e.cnpj,
          ...(email ? { email } : {}),
          ...(phone ? { phone } : {}),
        })),
        sourceRefs: batch.map(() => `cnpj:${dataset}`),
        afterRow: async (tx, index, row) => {
          const hit = batch[index];
          if (!hit || !row.companyId) return;
          await applyRecord(tx, row.companyId, hit.e, hit.record, dataset);
          if (row.outcome === "merged") return;
          // The app runs it: its next sweep finds the job in the table.
          await enqueue(tx, null, {
            kind: "audit_lead",
            key: `audit:cnpj:${row.companyId}`,
            payload: { companyId: row.companyId },
            maxAttempts: settings.config.jobs.maxAttempts,
          });
        },
      },
      { dryRun: false },
    );
    totals.created += report.counts.created;
    totals.merged += report.counts.merged;
    totals.review += report.counts.review;
    totals.suppressed += report.counts.suppressed;
  }
  return totals;
}

/** What only the Receita knows. It is the official record, so a newer file replaces an older value. */
async function applyRecord(
  tx: Tx,
  companyId: string,
  e: Establishment,
  record: CompanyRecord | undefined,
  dataset: string,
) {
  const values = {
    // A sole trader's legal name is the person's own, often with their CPF.
    legalName: record && !isNaturalPerson(record) ? titleCase(record.legalName) : null,
    cnae: e.cnae || null,
    companySize: record?.size ?? null,
    openedOn: e.openedOn,
  };
  const known = Object.entries(values).filter((v): v is [string, string] => v[1] != null);
  if (!known.length) return;
  // A lead waiting for the duplicates review may be shown with someone else's number: only its own is updated.
  const [updated] = await tx
    .update(companies)
    .set(Object.fromEntries(known))
    .where(and(eq(companies.id, companyId), or(eq(companies.cnpj, e.cnpj), isNull(companies.cnpj))))
    .returning({ id: companies.id });
  if (!updated) return;
  const sourceRef = `cnpj:${dataset}`;
  await tx.delete(fieldSources).where(
    and(
      eq(fieldSources.companyId, companyId),
      eq(fieldSources.source, "cnpj"),
      inArray(
        fieldSources.field,
        known.map(([field]) => field),
      ),
    ),
  );
  const row = { companyId, entityType: "company" as const, entityId: companyId, source: "cnpj" as const, sourceRef };
  const address = e.address ? titleCase(e.address) : null;
  await tx.insert(fieldSources).values(known.map(([field, value]) => ({ ...row, field, value })));
  if (address) {
    const [set] = await tx
      .update(companies)
      .set({ address })
      .where(and(eq(companies.id, companyId), isNull(companies.address)))
      .returning({ id: companies.id });
    if (set) await tx.insert(fieldSources).values({ ...row, field: "address", value: address });
  }
}
