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

export const optOutKey = (externalRef: string) => `crm_opt_out:${externalRef}`;
