import type { AppConfig } from "@wbz/core";
import type { companies, findings, scores } from "@wbz/db";
import type { Draft, QueueItem } from "../services/drafts.ts";
import { type FlashMessage, fmtDate, Layout } from "./layout.tsx";
import { Blockers, EmptyState, PageHeader, TierBadge } from "./ui.tsx";

export const CHANNEL_LABEL = { email: "Email", instagram_dm: "Instagram DM", linkedin_note: "LinkedIn note" } as const;

export function ApprovalsPage(p: {
  queue: QueueItem[];
  item: { draft: Draft; company: typeof companies.$inferSelect } | null;
  score: typeof scores.$inferSelect | null;
  findings: (typeof findings.$inferSelect)[];
  /** Where the message goes and what is added to it. Null when the lead lost its address. */
  recipient: string | null;
  footer: string | null;
  limits: AppConfig["outreach"];
  /** What the lead already got on this channel, for a follow-up. */
  thread: { subject: string | null; body: string; sentAt: Date | null }[];
  /** False: nobody reads the mailbox, so the operator has to look for an answer. */
  repliesRead: boolean;
  draftingBlockers: string[];
  sendingBlockers: string[];
  undrafted: number;
  flash?: FlashMessage;
}) {
  const at = p.item ? p.queue.findIndex((q) => q.id === p.item?.draft.id) : -1;
  const messages = new Set(p.queue.map((q) => `${q.companyId}${q.channel}`)).size;
  return (
    <Layout title="Approval queue" active="/approvals" flash={p.flash}>
      <PageHeader
        title="Approval queue"
        count={messages}
        actions={
          p.item && (
            <>
              <Step item={p.queue[at - 1]} k="k" label="← Previous" />
              <Step item={p.queue[at + 1]} k="j" label="Next →" />
            </>
          )
        }
      />
      <Blockers title="New drafts are off:" items={p.draftingBlockers} />
      {p.item ? (
        <DraftReview {...p} item={p.item} />
      ) : (
        <EmptyState>
          <p>Nothing waiting for review.</p>
          {p.undrafted > 0 && !p.draftingBlockers.length ? (
            <DraftBacklogButton n={p.undrafted} />
          ) : (
            <p>
              Drafts appear here after a lead in tier A or B is scored. <a href="/leads?sort=priority">See the leads</a>
              .
            </p>
          )}
        </EmptyState>
      )}
    </Layout>
  );
}

export function DraftBacklogButton(p: { n: number }) {
  return (
    <form method="post" action="/approvals/backlog" class="inline">
      <button type="submit" class="secondary">
        Write drafts for {Math.min(p.n, 50)} scored lead{p.n === 1 ? "" : "s"}
      </button>
    </form>
  );
}

function Step(p: { item: QueueItem | undefined; k: string; label: string }) {
  if (!p.item) return null;
  return (
    <a class="button secondary" href={`/approvals?id=${p.item.id}`} data-key={p.k}>
      {p.label} <kbd>{p.k.toUpperCase()}</kbd>
    </a>
  );
}

function DraftReview(
  p: Parameters<typeof ApprovalsPage>[0] & { item: NonNullable<Parameters<typeof ApprovalsPage>[0]["item"]> },
) {
  const { draft: d, company: c } = p.item;
  const siblings = p.queue.filter((q) => q.companyId === c.id && q.channel === d.channel && q.step === d.step);
  const used = new Set(d.findingsUsed.map((f) => f.code));
  const base = `/approvals/${d.id}`;
  return (
    <div class="review">
      <section class="card">
        <div class="review-head">
          <strong>
            {CHANNEL_LABEL[d.channel]}
            {d.step > 0 && `, follow-up ${d.step}`}
          </strong>{" "}
          to {p.recipient ?? <span class="muted">no address any more</span>}
          {siblings.length > 1 && (
            <nav class="tabs" aria-label="Versions">
              {siblings.map((s) => (
                <a href={`/approvals?id=${s.id}`} aria-current={s.id === d.id ? "page" : undefined}>
                  Version {s.variant}
                </a>
              ))}
            </nav>
          )}
        </div>
        {d.step > 0 && !(d.channel === "email" && p.repliesRead) && (
          <p class="note-box">
            Check your {d.channel === "email" ? "inbox" : "Instagram"} for an answer first. If there is one, mark it in
            the <a href="/outbox">Outbox</a> and this draft goes away.
          </p>
        )}
        {p.thread.length > 0 && (
          <details>
            <summary>
              What they already got ({p.thread.length} message{p.thread.length === 1 ? "" : "s"})
            </summary>
            {p.thread.map((m) => (
              <>
                <p class="small muted">{fmtDate(m.sentAt)}</p>
                <pre class="wrap">{m.body}</pre>
              </>
            ))}
          </details>
        )}
        {d.angle && (
          <p class="small muted">
            Angle: {d.angle}
            {d.rationale && ` · ${d.rationale}`}
          </p>
        )}
        {d.issues.length > 0 && (
          <ul class="issues">
            {d.issues.map((i) => (
              <li class={i.level}>
                <strong>{i.level === "error" ? "Fix before approving" : "Check"}:</strong> {i.message}
              </li>
            ))}
          </ul>
        )}
        <form method="post" action={`${base}/approve`}>
          {d.channel === "email" && (
            <label>
              Subject
              <input name="subject" value={d.subject ?? ""} maxlength={200} />
            </label>
          )}
          <label>
            Message (E to edit, Esc to leave)
            <textarea name="body" class="message" maxlength={5000} data-key="e">
              {d.body}
            </textarea>
          </label>
          {p.footer && (
            <div class="footer-preview">
              <p class="small muted">Added to every email:</p>
              <pre>{p.footer}</pre>
            </div>
          )}
          <div class="actions">
            <button type="submit" data-key="a">
              Approve <kbd>A</kbd>
            </button>
            <button type="submit" class="secondary" formaction={`${base}/save`}>
              Save without approving
            </button>
          </div>
          <p class="small muted">
            {d.channel === "email"
              ? p.sendingBlockers.length
                ? `Approved emails wait in the Outbox. Not sending yet: ${p.sendingBlockers.join("; ")}.`
                : "Approving puts it in the Outbox. It leaves in the next sending slot, and you can cancel it until then."
              : "Approving puts it in the Outbox for you to copy and send by hand."}
            {siblings.length > 1 && " The other version is discarded."}
          </p>
        </form>
        <div class="grid">
          <details>
            <summary data-key="r">
              Reject <kbd>R</kbd>
            </summary>
            <form method="post" action={`${base}/reject`}>
              <label>
                Reason (the next drafts take it into account)
                <input name="reason" required maxlength={300} />
              </label>
              {siblings.length > 1 && (
                <label class="check">
                  <input type="checkbox" name="both" value="1" checked /> Reject both versions
                </label>
              )}
              <p>
                <button type="submit" class="danger">
                  Reject
                </button>
              </p>
            </form>
          </details>
          <details>
            <summary data-key="g">
              Regenerate with a note <kbd>G</kbd>
            </summary>
            <form method="post" action={`${base}/regenerate`}>
              <label>
                What should change?
                <input name="note" required maxlength={500} />
              </label>
              <p>
                <button type="submit" class="secondary" disabled={p.draftingBlockers.length > 0}>
                  Write new versions
                </button>
              </p>
            </form>
          </details>
        </div>
      </section>
      <aside class="card">
        <h2>
          <a href={`/leads/${c.id}`}>{c.name}</a>
        </h2>
        <p class="muted">{[c.niche, [c.city, c.state].filter(Boolean).join(" / ")].filter(Boolean).join(" · ")}</p>
        <p>
          <TierBadge tier={c.tier} /> priority {c.priority ?? "?"}
          {p.score && ` · fit ${p.score.fit} · pay ${p.score.pay}`}
        </p>
        {p.score?.reason && <p>{p.score.reason}</p>}
        {c.websiteUrl && (
          <p>
            <a href={c.websiteUrl} rel="noopener noreferrer nofollow" target="_blank">
              Open the website
            </a>
          </p>
        )}
        <h2>Audit findings</h2>
        {p.findings.length === 0 ? (
          <p class="muted">None on record.</p>
        ) : (
          <ul class="plain">
            {p.findings.map((f) => (
              <li>
                {used.has(f.code) ? <strong>{f.text}</strong> : f.text}
                {used.has(f.code) && <span class="small muted"> (used here)</span>}
              </li>
            ))}
          </ul>
        )}
      </aside>
    </div>
  );
}
