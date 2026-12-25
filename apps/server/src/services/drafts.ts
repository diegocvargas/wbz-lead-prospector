import {
  availableChannels,
  type Channel,
  checkDraft,
  type DraftIssue,
  type DraftVariant,
  draftOutputSchema,
  hasErrors,
  LINK_PLACEHOLDER,
  newRefCode,
  whatsappLink,
} from "@wbz/core";
import { companies, contacts, type Db, type DbOrTx, drafts, jobs, messages, stageEvents } from "@wbz/db";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { latestAudit } from "./audit.ts";
import { logAction } from "./audit-log.ts";
import { DeferJobError, dispatch, enqueue } from "./jobs.ts";
import { asData, askStructured, campaignOf, LlmBudgetError, LlmOutputError, sellerBlock } from "./llm.ts";
import { inDemo, type Runtime } from "./runtime.ts";
import { checkContactable, groupMembers } from "./suppression.ts";

type Company = typeof companies.$inferSelect;
export type Draft = typeof drafts.$inferSelect;

/** What is missing before anything can be drafted, for the UI and the jobs. */
export function draftingBlockers(rt: Pick<Runtime, "settings">): string[] {
  if (inDemo(rt)) return [];
  const out: string[] = [];
  if (!rt.settings.env.ANTHROPIC_API_KEY) out.push("ANTHROPIC_API_KEY is not set");
  if (!rt.settings.config.brand.whatsappNumber) out.push("brand.whatsappNumber is not set in APP_CONFIG");
  return out;
}

/** The address, handle or profile each channel would use for this lead. */
export async function recipients(db: DbOrTx, company: Company): Promise<Partial<Record<Channel, string>>> {
  const people = await db
    .select()
    .from(contacts)
    .where(eq(contacts.companyId, company.id))
    .orderBy(asc(contacts.createdAt));
  const email = company.email ?? people.find((p) => p.email)?.email ?? null;
  const linkedinUrl = people.find((p) => p.linkedinUrl)?.linkedinUrl ?? null;
  const channels = availableChannels({ email, instagramHandle: company.instagramHandle, linkedinUrl });
  const to: Record<Channel, string | null> = {
    email,
    instagram_dm: company.instagramHandle,
    linkedin_note: linkedinUrl,
  };
  return Object.fromEntries(channels.map((c) => [c, to[c]]));
}

export type QueueDraftsResult = { ok: true; queued: Channel[] } | { ok: false; reason: string };

/** Queue one drafting job per channel the lead has. Branches never get drafts: the main lead does (ADR-0006). */
export async function queueDrafts(
  rt: Runtime,
  companyId: string,
  opts: { onlyIfNone?: boolean } = {},
): Promise<QueueDraftsResult> {
  const [blocker] = draftingBlockers(rt);
  if (blocker) return { ok: false, reason: blocker };
  const [company] = await rt.db.select().from(companies).where(eq(companies.id, companyId));
  if (!company) return { ok: false, reason: "lead not found" };
  if (company.groupId) return { ok: false, reason: "this is a branch; outreach goes to the main lead" };
  const contactable = await checkContactable(rt.db, company, rt.settings.env.SUPPRESSION_SECRET);
  if (!contactable.ok) return contactable;

  // One conversation per channel: skip channels already contacted, waiting for review or being written.
  const existing = await rt.db
    .select({ channel: drafts.channel, status: drafts.status })
    .from(drafts)
    .where(eq(drafts.companyId, companyId));
  if (opts.onlyIfNone && existing.length) return { ok: false, reason: "drafts already exist" };
  const busy = new Set<Channel>(
    existing.filter((d) => d.status === "pending" || d.status === "approved").map((d) => d.channel),
  );
  const running = await rt.db
    .select({ channel: sql<Channel>`${jobs.payload}->>'channel'` })
    .from(jobs)
    .where(
      and(
        eq(jobs.kind, "draft_outreach"),
        inArray(jobs.status, ["pending", "running", "failed"]),
        sql`${jobs.payload}->>'companyId' = ${companyId}`,
      ),
    );
  for (const r of running) busy.add(r.channel);

  const channels = Object.keys(await recipients(rt.db, company)) as Channel[];
  if (!channels.length) return { ok: false, reason: "no email, Instagram or LinkedIn on record" };
  const todo = channels.filter((c) => !busy.has(c));
  if (!todo.length) return { ok: false, reason: "every channel already has a draft" };

  const campaignId = await campaignOf(rt.db, companyId);
  const ids: (string | null)[] = [];
  for (const channel of todo) {
    const job = await enqueue(rt.db, null, {
      kind: "draft_outreach",
      key: `draft:${companyId}:${channel}:${rt.now().getTime()}`,
      payload: { companyId, channel, campaignId },
      maxAttempts: rt.settings.config.jobs.maxAttempts,
    });
    ids.push(job.id);
  }
  await dispatch(rt.queue, ids);
  return { ok: true, queued: todo };
}

/** Job: write versions A and B of the first message for one channel, or of a follow-up (`step` 1 or 2). */
export async function runDraft(rt: Runtime, payload: Record<string, unknown>, job: { id: string }) {
  const { config, env } = rt.settings;
  const companyId = String(payload.companyId);
  const channel = payload.channel as Channel;
  const note = typeof payload.note === "string" ? payload.note : null;
  const previous = typeof payload.previousDraftId === "string" ? payload.previousDraftId : null;
  const step = typeof payload.step === "number" ? payload.step : 0;
  if (draftingBlockers(rt).length) return;

  // The job id is the generation id, so a repeated job cannot write a second pair.
  const [done] = await rt.db.select({ id: drafts.id }).from(drafts).where(eq(drafts.generationId, job.id)).limit(1);
  if (done) return;

  const [company] = await rt.db.select().from(companies).where(eq(companies.id, companyId));
  if (!company || company.groupId) return;
  if (!(await checkContactable(rt.db, company, env.SUPPRESSION_SECRET)).ok) return;
  if (!(await recipients(rt.db, company))[channel]) return;
  // A follow-up only makes sense after the message before it, while nobody answered.
  const thread = step ? await sentBefore(rt.db, companyId, channel, step) : [];
  if (step && (company.stage !== "contacted" || thread.length !== step)) return;
  const threadSubject = thread[0]?.subject ? `Re: ${thread[0].subject.replace(/^re:\s*/i, "")}` : null;
  const limits = step
    ? { ...config.outreach, emailMaxWords: config.outreach.followUps.emailMaxWords }
    : config.outreach;

  const audit = await latestAudit(rt.db, companyId);
  const found = audit?.findings ?? [];
  const members = await groupMembers(rt.db, company);
  const [person] = await rt.db
    .select({ name: contacts.name, role: contacts.role })
    .from(contacts)
    .where(eq(contacts.companyId, companyId))
    .orderBy(asc(contacts.createdAt))
    .limit(1);

  const refs = { A: newRefCode(), B: newRefCode() };
  const links = {
    A: whatsappLink(config.brand, channel, refs.A),
    B: whatsappLink(config.brand, channel, refs.B),
  };
  const lead = {
    business: company.name,
    niche: company.niche,
    city: company.city,
    contact: person ?? null,
    units: members.length > 1 ? members.map((m) => ({ name: m.name, city: m.city })) : undefined,
    findings: found.map((f) => ({ id: f.code, severity: f.severity, text: f.text })),
  };
  const ids = new Set(found.map((f) => f.code));
  const user = [
    `Channel: ${channel}`,
    step
      ? [
          `This is follow-up ${step} of ${config.outreach.followUps.days.length}. Follow the FOLLOW-UPS rules. Email limit: ${limits.emailMaxWords} words.`,
          asData(
            "messages_already_sent",
            thread.map((m) => ({ sent_on: m.sentAt?.toISOString().slice(0, 10), text: m.body.replace(WA_LINK, "") })),
          ),
        ].join("\n")
      : null,
    channel === "linkedin_note"
      ? `Hard limit: ${config.outreach.linkedinMaxChars - links.A.length} characters, not counting ${LINK_PLACEHOLDER}.`
      : null,
    asData("lead", lead),
    `Free things you may offer (pick one):\n${config.outreach.offers.map((o) => `- ${o}`).join("\n")}`,
    await feedbackBlock(rt, channel),
    previous ? await previousBlock(rt.db, previous) : null,
    note
      ? `The operator asked for a new version with this note, which takes priority over style rules:\n${note}`
      : null,
  ]
    .filter(Boolean)
    .join("\n\n");

  const fill = (text: string, link: string) => text.replaceAll(LINK_PLACEHOLDER, link).trim();
  /** A follow-up answers in the same thread, so its subject is not the model's to choose. */
  const subjectOf = (v: DraftVariant | null) =>
    channel === "email" ? (step ? threadSubject : (v?.subject?.trim() ?? "")) : null;
  const issuesOf = (v: DraftVariant, link: string): DraftIssue[] => {
    const issues = checkDraft({
      channel,
      subject: subjectOf(v),
      body: fill(v.body, link),
      link,
      brand: config.brand,
      limits,
      knownText: user,
    });
    const used = v.findings_used.filter((id) => ids.has(id));
    if (!step && ids.size && (used.length === 0 || used.length > 2 || used.length !== v.findings_used.length)) {
      issues.push({ level: "warning", message: "It should cite 1 or 2 findings from the audit." });
    }
    return issues;
  };

  let output: { version_a: DraftVariant; version_b: DraftVariant } | null = null;
  try {
    const { value } = await askStructured(
      rt,
      {
        purpose: "draft",
        model: config.models.drafting,
        companyId,
        campaignId: typeof payload.campaignId === "string" ? payload.campaignId : null,
      },
      {
        system: `${rt.prompts.outreach}\n\n${sellerBlock(rt)}`,
        user,
        schema: draftOutputSchema,
        maxTokens: 8000,
        effort: "medium",
        check: (v) => [
          ...issuesOf(v.version_a, links.A).map((i) => `version_a: ${i.message}`),
          ...issuesOf(v.version_b, links.B).map((i) => `version_b: ${i.message}`),
        ],
      },
    );
    output = value;
  } catch (err) {
    if (err instanceof LlmBudgetError) throw new DeferJobError(err.retryAt, err.message);
    if (!(err instanceof LlmOutputError)) throw err;
  }

  const row = (variant: "A" | "B", v: DraftVariant | null) => {
    const link = links[variant];
    const subject = subjectOf(v);
    const body = v ? fill(v.body, link) : link;
    return {
      companyId,
      generationId: job.id,
      channel,
      variant,
      step,
      subject,
      body,
      originalSubject: v ? subject : null,
      originalBody: v ? body : null,
      angle: v?.angle.slice(0, 200) ?? null,
      rationale: v?.rationale.slice(0, 1000) ?? null,
      findingsUsed: found.filter((f) => v?.findings_used.includes(f.code)).map((f) => ({ code: f.code, text: f.text })),
      issues: v
        ? issuesOf(v, link)
        : [
            {
              level: "error" as const,
              message: "The model gave no usable text twice. Write it by hand or regenerate.",
            },
          ],
      refCode: refs[variant],
      model: config.models.drafting,
      operatorNote: note,
    };
  };

  await rt.db.transaction(async (tx) => {
    const [current] = await tx.select().from(companies).where(eq(companies.id, companyId)).for("update");
    // The lead may have opted out while the model was writing.
    if (!current || !(await checkContactable(tx, current, env.SUPPRESSION_SECRET)).ok) return;
    if (step && current.stage !== "contacted") return;
    await tx
      .insert(drafts)
      .values(output ? [row("A", output.version_a), row("B", output.version_b)] : [row("A", null)]);
    if (["discovered", "audited", "scored"].includes(current.stage)) {
      await tx.update(companies).set({ stage: "draft_ready" }).where(eq(companies.id, companyId));
      await tx.insert(stageEvents).values({
        companyId,
        fromStage: current.stage,
        toStage: "draft_ready",
        actor: "system",
        note: `${channel} draft ready for review`,
      });
    }
  });
}

/** The operator's recent corrections for this channel, so the same mistake is not repeated. */
async function feedbackBlock(rt: Runtime, channel: Channel): Promise<string | null> {
  const n = rt.settings.config.outreach.feedbackExamples;
  if (!n) return null;
  const rows = await rt.db
    .select({ reject: drafts.rejectReason, note: drafts.operatorNote })
    .from(drafts)
    .where(and(eq(drafts.channel, channel), or(isNotNull(drafts.rejectReason), isNotNull(drafts.operatorNote))))
    .orderBy(desc(drafts.updatedAt))
    .limit(n * 4);
  const notes = [...new Set(rows.flatMap((r) => [r.reject, r.note]).filter((x): x is string => Boolean(x)))].slice(
    0,
    n,
  );
  return notes.length
    ? `Corrections the operator made to other drafts. Follow the general lesson, not details about other leads:\n${notes.map((x) => `- ${x}`).join("\n")}`
    : null;
}

async function previousBlock(db: DbOrTx, draftId: string): Promise<string | null> {
  const [d] = await db.select().from(drafts).where(eq(drafts.id, draftId));
  if (!d) return null;
  return asData("previous_draft", `${d.subject ?? ""}\n${d.body.replace(WA_LINK, LINK_PLACEHOLDER)}`);
}

const WA_LINK = /https:\/\/wa\.me\/\S+/g;

/** What this lead already received on a channel before a step, oldest first. */
export async function sentBefore(db: DbOrTx, companyId: string, channel: Channel, step: number) {
  return db
    .select({ id: messages.id, subject: messages.subject, body: messages.body, sentAt: messages.sentAt })
    .from(messages)
    .innerJoin(drafts, eq(drafts.id, messages.draftId))
    .where(
      and(
        eq(messages.companyId, companyId),
        eq(messages.channel, channel),
        eq(messages.status, "sent"),
        lt(drafts.step, step),
      ),
    )
    .orderBy(asc(drafts.step));
}

// ---- Approval queue --------------------------------------------------------

export interface QueueItem {
  id: string;
  companyId: string;
  companyName: string;
  channel: Channel;
  variant: "A" | "B";
  step: number;
  tier: Company["tier"];
  priority: number | null;
}

/** Pending drafts, best leads first. Versions A and B of one message are next to each other. */
export async function approvalQueue(db: DbOrTx, limit = 200): Promise<QueueItem[]> {
  return db
    .select({
      id: drafts.id,
      companyId: drafts.companyId,
      companyName: companies.name,
      channel: drafts.channel,
      variant: drafts.variant,
      step: drafts.step,
      tier: companies.tier,
      priority: companies.priority,
    })
    .from(drafts)
    .innerJoin(companies, eq(companies.id, drafts.companyId))
    .where(eq(drafts.status, "pending"))
    .orderBy(
      sql`${companies.priority} desc nulls last`,
      companies.id,
      drafts.step,
      drafts.channel,
      drafts.generationId,
      drafts.variant,
    )
    .limit(limit);
}

export async function getDraft(db: DbOrTx, id: string) {
  const [row] = await db
    .select({ draft: drafts, company: companies })
    .from(drafts)
    .innerJoin(companies, eq(companies.id, drafts.companyId))
    .where(eq(drafts.id, id));
  return row ?? null;
}

export const leadDrafts = (db: DbOrTx, companyId: string) =>
  db.select().from(drafts).where(eq(drafts.companyId, companyId)).orderBy(desc(drafts.createdAt), drafts.variant);

export type ActionResult = { ok: true; messageId?: string } | { ok: false; status: 404 | 409 | 422; error: string };
const gone: ActionResult = { ok: false, status: 409, error: "This draft was already decided." };

const issuesFor = (rt: Pick<Runtime, "settings">, d: Draft, subject: string | null, body: string) => {
  const { brand, outreach: base } = rt.settings.config;
  const outreach = d.step ? { ...base, emailMaxWords: base.followUps.emailMaxWords } : base;
  return checkDraft({
    channel: d.channel,
    subject,
    body,
    link: whatsappLink(brand, d.channel, d.refCode),
    brand,
    limits: outreach,
  });
};

/** Save the operator's text without deciding. */
export async function editDraft(
  rt: Runtime,
  id: string,
  text: { subject: string | null; body: string },
): Promise<ActionResult> {
  if (!rt.settings.config.brand.whatsappNumber) {
    return { ok: false, status: 409, error: "Set brand.whatsappNumber first." };
  }
  return rt.db.transaction(async (tx) => {
    const [d] = await tx.select().from(drafts).where(eq(drafts.id, id)).for("update");
    if (!d) return { ok: false, status: 404, error: "Not found" };
    if (d.status !== "pending") return gone;
    const subject = d.channel === "email" ? (text.subject ?? "").trim() : null;
    const body = normalizeBody(text.body);
    if (subject === d.subject && body === d.body) return { ok: true };
    await tx
      .update(drafts)
      .set({ subject, body, issues: issuesFor(rt, d, subject, body) })
      .where(eq(drafts.id, id));
    await logAction(tx, "draft.edit", { type: "draft", id });
    return { ok: true };
  });
}

/** Browsers send CRLF in textareas. */
const normalizeBody = (s: string) => s.replace(/\r\n?/g, "\n").trim();

/**
 * Approve (with whatever text is in the form). An email goes to the outbox
 * and is sent by a job; a DM or LinkedIn note waits there for the operator
 * to send it by hand. The other version of the same message is dropped.
 */
export async function approveDraft(
  rt: Runtime,
  id: string,
  text: { subject: string | null; body: string } | null,
): Promise<ActionResult> {
  const { config, env } = rt.settings;
  if (!config.brand.whatsappNumber) return { ok: false, status: 409, error: "Set brand.whatsappNumber first." };
  const result = await rt.db.transaction(async (tx): Promise<ActionResult & { jobId?: string | null }> => {
    // Lock the lead first, like every writer that touches a lead and its drafts.
    const [ref] = await tx.select({ companyId: drafts.companyId }).from(drafts).where(eq(drafts.id, id));
    if (!ref) return { ok: false, status: 404, error: "Not found" };
    const [company] = await tx.select().from(companies).where(eq(companies.id, ref.companyId)).for("update");
    const [d] = await tx.select().from(drafts).where(eq(drafts.id, id)).for("update");
    if (!company || !d) return { ok: false, status: 404, error: "Not found" };
    if (d.status !== "pending") return gone;

    const contactable = await checkContactable(tx, company, env.SUPPRESSION_SECRET);
    if (!contactable.ok) return { ok: false, status: 409, error: `Not approved: ${contactable.reason}.` };
    if (company.groupId) return { ok: false, status: 409, error: "Not approved: this lead is a branch now." };
    const recipient = (await recipients(tx, company))[d.channel];
    if (!recipient) return { ok: false, status: 409, error: "The lead no longer has an address for this channel." };
    const [other] = await tx
      .select({ id: messages.id })
      .from(messages)
      .innerJoin(drafts, eq(drafts.id, messages.draftId))
      .where(
        and(
          eq(messages.companyId, company.id),
          eq(messages.channel, d.channel),
          gte(drafts.step, d.step),
          inArray(messages.status, ["queued", "sending", "sent"]),
        ),
      )
      .limit(1);
    if (other) return { ok: false, status: 409, error: "This lead already has a message on this channel." };
    if (
      d.step &&
      (company.stage !== "contacted" || (await sentBefore(tx, company.id, d.channel, d.step)).length !== d.step)
    ) {
      return { ok: false, status: 409, error: "Not approved: the message this follows is no longer in place." };
    }

    const subject = d.channel === "email" ? (text ? (text.subject ?? "").trim() : d.subject) : null;
    const body = text ? normalizeBody(text.body) : d.body;
    const issues = issuesFor(rt, d, subject, body);
    if (hasErrors(issues)) {
      const list = issues.filter((i) => i.level === "error").map((i) => i.message);
      return { ok: false, status: 422, error: list.join(" ") };
    }
    const edited = subject !== d.subject || body !== d.body;
    await tx
      .update(drafts)
      .set({ status: "approved", subject, body, issues, decidedAt: rt.now() })
      .where(eq(drafts.id, id));
    await tx
      .update(drafts)
      .set({ status: "superseded", decidedAt: rt.now() })
      .where(
        and(
          eq(drafts.companyId, company.id),
          eq(drafts.channel, d.channel),
          eq(drafts.status, "pending"),
          ne(drafts.id, id),
        ),
      );
    const [msg] = await tx
      .insert(messages)
      .values({ companyId: company.id, draftId: id, channel: d.channel, recipient, subject, body })
      .returning({ id: messages.id });
    if (!msg) throw new Error("insert into messages returned nothing");
    await logAction(
      tx,
      "draft.approve",
      { type: "draft", id },
      { channel: d.channel, variant: d.variant, edited: edited || d.body !== d.originalBody },
    );
    let jobId: string | null = null;
    if (d.channel === "email") {
      const job = await enqueue(tx, null, {
        kind: "send_email",
        key: `send:${msg.id}`,
        payload: { messageId: msg.id },
        maxAttempts: config.jobs.maxAttempts,
      });
      jobId = job.id;
    }
    return { ok: true, messageId: msg.id, jobId };
  });
  if (result.ok) {
    await dispatch(rt.queue, [result.jobId ?? null]);
    return { ok: true, messageId: result.messageId };
  }
  return result;
}

export async function rejectDraft(db: Db, id: string, input: { reason: string; both: boolean }): Promise<ActionResult> {
  return db.transaction(async (tx) => {
    const [d] = await tx.select().from(drafts).where(eq(drafts.id, id)).for("update");
    if (!d) return { ok: false, status: 404, error: "Not found" };
    if (d.status !== "pending") return gone;
    await tx
      .update(drafts)
      .set({ status: "rejected", rejectReason: input.reason, decidedAt: new Date() })
      .where(
        and(input.both ? eq(drafts.generationId, d.generationId) : eq(drafts.id, id), eq(drafts.status, "pending")),
      );
    await logAction(tx, "draft.reject", { type: "draft", id }, { channel: d.channel, both: input.both });
    return { ok: true };
  });
}

/** Drop this pair and write a new one with the operator's note. */
export async function regenerateDraft(rt: Runtime, id: string, note: string): Promise<ActionResult> {
  const [blocker] = draftingBlockers(rt);
  if (blocker) return { ok: false, status: 409, error: blocker };
  const result = await rt.db.transaction(async (tx): Promise<ActionResult & { jobId?: string | null }> => {
    const [d] = await tx.select().from(drafts).where(eq(drafts.id, id)).for("update");
    if (!d) return { ok: false, status: 404, error: "Not found" };
    if (d.status !== "pending") return gone;
    await tx
      .update(drafts)
      .set({ status: "superseded", decidedAt: rt.now() })
      .where(and(eq(drafts.generationId, d.generationId), eq(drafts.status, "pending")));
    const job = await enqueue(tx, null, {
      kind: "draft_outreach",
      key: `draft:regen:${d.generationId}`,
      payload: {
        companyId: d.companyId,
        channel: d.channel,
        step: d.step,
        note,
        previousDraftId: id,
        campaignId: await campaignOf(tx, d.companyId),
      },
      maxAttempts: rt.settings.config.jobs.maxAttempts,
    });
    await logAction(tx, "draft.regenerate", { type: "draft", id }, { channel: d.channel });
    return { ok: true, jobId: job.id };
  });
  if (result.ok) await dispatch(rt.queue, [result.jobId ?? null]);
  return result;
}

const awaitingDraft = and(
  inArray(companies.tier, ["A", "B"]),
  inArray(companies.stage, ["scored"]),
  isNull(companies.groupId),
  sql`not exists (select 1 from ${drafts} d where d.company_id = ${companies.id})`,
  sql`(${companies.email} is not null or ${companies.instagramHandle} is not null
    or exists (select 1 from ${contacts} ct where ct.company_id = ${companies.id} and (ct.email is not null or ct.linkedin_url is not null)))`,
);

export const countAwaitingDraft = (db: DbOrTx) => db.$count(companies, awaitingDraft);

/** Tier A and B leads scored while drafting was off (no key, no WhatsApp number). Best leads first. */
export async function draftBacklog(rt: Runtime, limit = 50): Promise<number> {
  const rows = await rt.db
    .select({ id: companies.id })
    .from(companies)
    .where(awaitingDraft)
    .orderBy(desc(companies.priority))
    .limit(limit);
  let n = 0;
  for (const r of rows) if ((await queueDrafts(rt, r.id, { onlyIfNone: true })).ok) n++;
  return n;
}
