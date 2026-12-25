import type { JobKind } from "@wbz/core";
import { runAudit } from "./audit.ts";
import { runCrmOptOut, runCrmPush } from "./crm.ts";
import { runDiscoveryQuery } from "./discovery.ts";
import { runDraft } from "./drafts.ts";
import type { JobHandler } from "./jobs.ts";
import { runSendEmail } from "./outbox.ts";
import { runPrune } from "./prune.ts";
import { runScore } from "./scoring.ts";

export const JOB_HANDLERS: Record<JobKind, JobHandler> = {
  discover_query: runDiscoveryQuery,
  audit_lead: runAudit,
  prune_expired: (rt) => runPrune(rt),
  score_lead: runScore,
  draft_outreach: runDraft,
  send_email: runSendEmail,
  crm_push: runCrmPush,
  crm_opt_out: runCrmOptOut,
};
