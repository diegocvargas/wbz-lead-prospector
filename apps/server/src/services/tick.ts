import { logError } from "../lib/log.ts";
import { callsTick } from "./calls.ts";
import { crmTick } from "./crm.ts";
import { digestTick } from "./digest.ts";
import { followUpsTick } from "./follow-ups.ts";
import { sweepJobs } from "./jobs.ts";
import { mailboxTick } from "./mailbox.ts";
import type { Runtime } from "./runtime.ts";

/** The work of every minute, on Node and on Workers. One part failing never stops the others. */
export async function minuteTick(rt: Runtime) {
  const parts: [string, (rt: Runtime) => Promise<unknown>][] = [
    ["sweep", sweepJobs],
    ["crm", crmTick],
    ["calls", callsTick],
    // Replies before follow-ups, so an answer that just came in stops the next one.
    ["mailbox", mailboxTick],
    ["follow-ups", followUpsTick],
    ["digest", digestTick],
  ];
  for (const [step, run] of parts) {
    try {
      await run(rt);
    } catch (err) {
      logError(err, { step: `tick ${step}` });
    }
  }
}
