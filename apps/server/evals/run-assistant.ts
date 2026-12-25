/**
 * Runs the assistant eval set against the real model. It costs a few cents.
 *
 *   ANTHROPIC_API_KEY=... pnpm eval:assistant
 *
 * It EMPTIES the database in DATABASE_URL_TEST and fills it with fake leads.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { companies } from "@wbz/db";
import { createNodeDb } from "@wbz/db/node";
import { sql } from "drizzle-orm";
import { loadSettings } from "../src/lib/env.ts";
import { loadPrompts } from "../src/lib/prompts-node.ts";
import { ask, getChat } from "../src/services/assistant.ts";
import { llmSpentToday } from "../src/services/llm.ts";
import { ManualQueue, placesLimiter, type Runtime } from "../src/services/runtime.ts";
import { CASES, grade, seedEvalData } from "./assistant-cases.ts";

const envFile = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);
const url = process.env.DATABASE_URL_TEST;
if (!url || url === process.env.DATABASE_URL) {
  console.error("Set DATABASE_URL_TEST to a disposable database, different from DATABASE_URL.");
  process.exit(1);
}
const settings = loadSettings({ ...process.env, DATABASE_URL: url });
if (!settings.env.ANTHROPIC_API_KEY) {
  console.error("Set ANTHROPIC_API_KEY.");
  process.exit(1);
}

const { db, close } = createNodeDb(url, 2);
const rt: Runtime = {
  db,
  settings,
  queue: new ManualQueue(),
  http: fetch,
  resolve: async () => [],
  now: () => new Date(),
  placesLimiter: placesLimiter(1),
  prompts: loadPrompts(),
  email: null,
};
let failed = 0;
try {
  await db.execute(sql`truncate ${companies}, llm_calls, assistant_chats cascade`);
  await seedEvalData(db);
  for (const c of CASES) {
    const r = await ask(rt, { question: c.question, chatId: null, leadId: null });
    const last = r.ok ? (await getChat(db, r.chatId))?.messages.at(-1) : null;
    const problems = r.ok ? grade(c, last?.text ?? "") : [r.error];
    if (problems.length) failed++;
    console.log(`${problems.length ? "FAIL" : "ok  "} ${c.question}  [${last?.tools.join(", ") ?? ""}]`);
    if (problems.length) console.log(`     ${problems.join("; ")}\n     ${last?.text ?? ""}`);
  }
  console.log(
    `\n${CASES.length - failed}/${CASES.length} passed, US$ ${(await llmSpentToday(db, new Date())).toFixed(4)}`,
  );
} finally {
  await close();
}
process.exit(failed ? 1 : 0);
