import { z } from "zod";

/** What the WhatsApp agent learns about a lead, and the rule that makes it `qualified`. */

export const SERVICE_INTERESTS = ["website", "ecommerce", "automation"] as const;
export type ServiceInterest = (typeof SERVICE_INTERESTS)[number];
export const TIMELINES = ["urgent", "one_to_three_months", "researching"] as const;
export const BUDGET_RANGES = ["up_to_2k", "2k_to_5k", "5k_to_15k", "over_15k", "unknown"] as const;

export const SERVICE_LABEL: Record<ServiceInterest, string> = {
  website: "Site ou landing page",
  ecommerce: "Loja virtual",
  automation: "Automação ou bot",
};
export const TIMELINE_LABEL: Record<(typeof TIMELINES)[number], string> = {
  urgent: "Urgente",
  one_to_three_months: "1 a 3 meses",
  researching: "Só pesquisando",
};
export const BUDGET_LABEL: Record<(typeof BUDGET_RANGES)[number], string> = {
  up_to_2k: "Até R$ 2 mil",
  "2k_to_5k": "R$ 2 a 5 mil",
  "5k_to_15k": "R$ 5 a 15 mil",
  over_15k: "Acima de R$ 15 mil",
  unknown: "Ainda não sabe",
};

export const qualificationSchema = z.object({
  main_pain: z.string().trim().min(3).max(500).optional().describe("In the lead's words, one sentence, in Portuguese"),
  service_interest: z.enum(SERVICE_INTERESTS).optional(),
  timeline: z.enum(TIMELINES).optional(),
  decision_maker: z.boolean().optional().describe("true when the person decides, alone or with a partner"),
  budget_range: z.enum(BUDGET_RANGES).optional(),
});
export type QualificationInput = z.infer<typeof qualificationSchema>;

export interface Qualification {
  mainPain: string | null;
  serviceInterest: ServiceInterest | null;
  timeline: (typeof TIMELINES)[number] | null;
  decisionMaker: boolean | null;
  budgetRange: (typeof BUDGET_RANGES)[number] | null;
}

/** A real pain that a service fits, and either a timeline within 3 months or the person who decides. */
export function isQualified(q: Qualification): boolean {
  if (!q.mainPain || !q.serviceInterest) return false;
  return q.timeline === "urgent" || q.timeline === "one_to_three_months" || q.decisionMaker === true;
}
