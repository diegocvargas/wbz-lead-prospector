import { logError } from "../lib/log.ts";
import { callsTick } from "./calls.ts";
import { crmTick } from "./crm.ts";
import { demoTick } from "./demo-seed.ts";
import { digestTick } from "./digest.ts";
import { followUpsTick } from "./follow-ups.ts";
import { sweepJobs } from "./jobs.ts";
import { mailboxTick } from "./mailbox.ts";
import { inDemo, type Runtime } from "./runtime.ts";

/** The work of every minute, on Node and on Workers. One part failing never stops the others. */
export async function minuteTick(rt: Runtime) {
  if (inDemo(rt)) {
    // The demo has one job: fresh dates every day.
    await demoTick(rt).catch((err) => logError(err, { step: "tick demo" }));
    return;
  }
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
