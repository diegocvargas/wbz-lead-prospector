import { appState, type DbOrTx } from "@wbz/db";
import { eq } from "drizzle-orm";

/** Small state the app keeps for itself (`app_state`). */
export async function getState<T extends Record<string, unknown>>(db: DbOrTx, key: string): Promise<T | null> {
  const [row] = await db.select({ value: appState.value }).from(appState).where(eq(appState.key, key));
  return (row?.value as T | undefined) ?? null;
}

export async function setState(db: DbOrTx, key: string, value: Record<string, unknown>) {
  await db.insert(appState).values({ key, value }).onConflictDoUpdate({ target: appState.key, set: { value } });
}
