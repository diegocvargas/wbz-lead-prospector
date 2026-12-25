import type { FollowUpState } from "@wbz/core";
import type { messages, scores } from "@wbz/db";
import type { Draft } from "../services/drafts.ts";
import { CHANNEL_LABEL } from "./approvals.tsx";
import { fmtDate } from "./layout.tsx";
import { Badge, EmptyState, TierBadge } from "./ui.tsx";

type Score = typeof scores.$inferSelect;

const LLM_STATUS: Record<Score["llmStatus"], string> = {
  ok: "",
  off: "No Claude adjustment: ANTHROPIC_API_KEY is not set.",
  budget: "No Claude adjustment: a budget cap was reached.",
  failed: "No Claude adjustment: the model gave no valid answer twice.",
};
const signed = (n: number) => (n > 0 ? `+${n}` : String(n));

export function ScoresTab(p: { leadId: string; score: Score | null; audited: boolean; optedOut: boolean }) {
  const s = p.score;
  const rescore = (
    <form method="post" action={`/leads/${p.leadId}/score`} class="inline">
      <button type="submit" class="secondary" disabled={!p.audited || p.optedOut}>
        {s ? "Score again" : "Score now"}
      </button>
    </form>
  );
  if (!s) {
    return (
      <EmptyState>
        <p>{p.audited ? "Not scored yet." : "Leads are scored after their audit."}</p>
        {p.audited && rescore}
      </EmptyState>
    );
  }
  const table = (key: "fit" | "pay", title: string, rules: number, adjust: number, total: number) => (
    <section class="card">
      <h2>
        {title}: {total}/100
      </h2>
      <table>
        <tbody>
          {s.breakdown
            .filter((b) => b.score === key)
            .map((b) => (
              <tr>
                <td>{b.label}</td>
                <td class="num">{signed(b.points)}</td>
              </tr>
            ))}
          <tr>
            <th scope="row">Rules (kept between 0 and 100)</th>
            <td class="num">{rules}</td>
          </tr>
          <tr>
            <th scope="row">Claude's adjustment (max ±15)</th>
            <td class="num">{signed(adjust)}</td>
          </tr>
        </tbody>
      </table>
    </section>
  );
  return (
    <>
      <p>
        <TierBadge tier={s.tier} /> priority <strong>{s.priority}</strong> · best offer: {s.bestOffer}{" "}
        <span class="small muted">scored {fmtDate(s.createdAt)}</span> {rescore}
      </p>
      {s.reason ? <p>{s.reason}</p> : <p class="muted">{LLM_STATUS[s.llmStatus]}</p>}
      {s.llmTier && s.llmTier !== s.tier && (
        <p class="small muted">Claude would put it in tier {s.llmTier}. The tier always follows the thresholds.</p>
      )}
      <div class="grid">
        {table("fit", "Fit", s.fitRules, s.fitAdjust, s.fit)}
        {table("pay", "Ability to pay", s.payRules, s.payAdjust, s.pay)}
      </div>
    </>
  );
}

function FollowUpLine(p: { state: FollowUpState }) {
  const s = p.state;
  if (s.kind === "none") return null;
  return (
    <p class="small muted">
      Follow-ups:{" "}
      {s.kind === "ended"
        ? `over, ${s.reason}.`
        : s.kind === "in_progress"
          ? `follow-up ${s.step} is being written, reviewed or sent.`
          : `follow-up ${s.step} (${CHANNEL_LABEL[s.channel]}) will be drafted for your review ${s.kind === "due" ? "now" : `on ${fmtDate(s.at)}`}, unless they answer first.`}
    </p>
  );
}

export function DraftsTab(p: {
  leadId: string;
  isBranch: boolean;
  drafts: Draft[];
  messages: (typeof messages.$inferSelect)[];
  blockers: string[];
  followUp: FollowUpState;
}) {
  const byDraft = new Map(p.messages.map((m) => [m.draftId, m]));
  return (
    <>
      <p>
        <form method="post" action={`/leads/${p.leadId}/drafts`} class="inline">
          <button type="submit" disabled={p.isBranch || p.blockers.length > 0}>
            Write drafts
          </button>
        </form>{" "}
        <span class="small muted">
          {p.isBranch
            ? "This is a branch: outreach goes to the group's main lead."
            : p.blockers.length
              ? `Off: ${p.blockers.join("; ")}.`
              : "Two versions for each channel on record that has no draft waiting."}
        </span>
      </p>
      <FollowUpLine state={p.followUp} />
      {p.drafts.length === 0 ? (
        <EmptyState>No drafts yet.</EmptyState>
      ) : (
        p.drafts.map((d) => {
          const m = byDraft.get(d.id);
          return (
            <section class="card draft">
              <p>
                <strong>{CHANNEL_LABEL[d.channel]}</strong> {d.step > 0 && <Badge>follow-up {d.step}</Badge>} version{" "}
                {d.variant} <Badge kind={d.status}>{d.status}</Badge>{" "}
                {m && (
                  <a href="/outbox">
                    <Badge kind={m.status}>{m.status}</Badge>
                  </a>
                )}{" "}
                <span class="small muted">{fmtDate(d.createdAt)}</span>
                {d.status === "pending" && (
                  <>
                    {" "}
                    · <a href={`/approvals?id=${d.id}`}>Review</a>
                  </>
                )}
              </p>
              {d.subject && <p>{d.subject}</p>}
              <pre class="wrap">{d.body}</pre>
              {d.rejectReason && <p class="small muted">Rejected: {d.rejectReason}</p>}
              {d.operatorNote && <p class="small muted">Written with the note: {d.operatorNote}</p>}
            </section>
          );
        })
      )}
    </>
  );
}
