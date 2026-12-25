import { crmIdentifiers, type SuppressionKey } from "@wbz/core";
import { type companies, crmLinks, type DbOrTx } from "@wbz/db";
import { asc, eq, sql } from "drizzle-orm";
import { enqueue } from "./jobs.ts";

export type CrmLink = typeof crmLinks.$inferSelect;

/** About 4 days of retries, so an opt-out outlives a long CRM outage. */
const MAX_ATTEMPTS = 20;

/** The lead's own reference first; the others came with duplicates merged into it. */
export async function linksOf(db: DbOrTx, companyId: string): Promise<CrmLink[]> {
  return db
    .select()
    .from(crmLinks)
    .where(eq(crmLinks.companyId, companyId))
    .orderBy(sql`${crmLinks.externalRef} = ${companyId} desc`, asc(crmLinks.createdAt));
}

/** Queue this version of the lead for the CRM. Dispatch the returned job after commit. */
export async function queueCrmPush(
  tx: DbOrTx,
  company: Pick<typeof companies.$inferSelect, "id">,
  version: Date,
  /** Set when the operator asks: the same version goes again. */
  again?: string,
): Promise<string | null> {
  const externalRef = (await linksOf(tx, company.id))[0]?.externalRef ?? company.id;
  await tx
    .insert(crmLinks)
    .values({ externalRef, companyId: company.id, queuedVersion: version })
    .onConflictDoUpdate({ target: crmLinks.externalRef, set: { queuedVersion: version } });
  const job = await enqueue(tx, null, {
    kind: "crm_push",
    key: `crm_push:${externalRef}:${version.getTime()}${again ? `:${again}` : ""}`,
    payload: { externalRef },
    maxAttempts: MAX_ATTEMPTS,
  });
  return job.id;
}

/** Tell the CRM that these leads opted out. Works for leads deleted here in the same transaction. */
export async function queueCrmOptOuts(tx: DbOrTx, externalRefs: string[]): Promise<(string | null)[]> {
  const ids: (string | null)[] = [];
  for (const externalRef of externalRefs) {
    const job = await enqueue(tx, null, {
      kind: "crm_opt_out",
      key: optOutKey(externalRef),
      payload: { externalRef },
      maxAttempts: MAX_ATTEMPTS,
    });
    ids.push(job.id);
  }
  return ids;
}

/** The CRM takes at most this many in one request. */
const IDENTIFIERS_PER_JOB = 100;

/**
 * Tell the CRM about an opt-out by its values, so clients added there by hand
 * are blocked too. Only for opt-outs recorded here: one that came from the CRM
 * is already known there, and sent back with a later time it could block a
 * client who has since returned. The hashes leave the job once they are sent.
 */
export async function queueCrmSuppressions(tx: DbOrTx, keys: SuppressionKey[]): Promise<void> {
  const identifiers = await crmIdentifiers(keys);
  const optedOutAt = new Date().toISOString();
  for (let i = 0; i < identifiers.length; i += IDENTIFIERS_PER_JOB) {
    await enqueue(tx, null, {
      kind: "crm_opt_out",
      key: `crm_suppress:${crypto.randomUUID()}`,
      payload: { optedOutAt, identifiers: identifiers.slice(i, i + IDENTIFIERS_PER_JOB) },
      maxAttempts: MAX_ATTEMPTS,
    });
  }
}

export const optOutKey = (externalRef: string) => `crm_opt_out:${externalRef}`;
