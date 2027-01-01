import type { Habit, Outcome, Progress, ProgressConfig } from "@wbz/core";
import { BarChart, shortDay } from "./charts.tsx";
import { fmtNumber, Layout } from "./layout.tsx";
import { EmptyState, PageHeader } from "./ui.tsx";

const METRIC_LABEL: Record<Outcome | Habit, string> = {
  replied: "Lead replied",
  qualified: "Lead qualified",
  call_booked: "Call booked",
  proposal_sent: "Proposal sent",
  won: "Lead won",
  draft_reviewed: "Draft reviewed",
  conversation_answered: "Conversation answered",
  call_recorded: "Call outcome recorded",
  opt_out_honored: "Opt-out recorded",
};
const MISSION_LABEL: Record<Outcome | Habit, string> = {
  replied: "Leads that replied",
  qualified: "Leads qualified",
  call_booked: "Calls booked",
  proposal_sent: "Proposals sent",
  won: "Leads won",
  draft_reviewed: "Drafts reviewed",
  conversation_answered: "Conversations answered",
  call_recorded: "Call outcomes recorded",
  opt_out_honored: "Opt-outs recorded",
};
const weeks = (n: number) => `${n} week${n === 1 ? "" : "s"}`;
const fmtDay = (d: Date) => d.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });

const Medal = (p: { text: string; size: number }) => (
  <svg class="medal" width={p.size} height={p.size} viewBox="0 0 48 48" aria-hidden="true">
    <circle cx="24" cy="24" r="22" />
    <circle class="rim" cx="24" cy="24" r="18" />
    <text x="24" y="25" text-anchor="middle" dominant-baseline="middle" font-size="16">
      {p.text}
    </text>
  </svg>
);

const Bar = (p: { value: number; max: number; label: string }) => (
  <progress max={p.max} value={Math.min(p.value, p.max)} aria-label={p.label} />
);

/** Level and this week's goal. Also on the Today page. */
export function LevelCard(p: { progress: Progress }) {
  const { points, level, week, streak } = p.progress;
  return (
    <>
      <div class="level">
        <Medal text={String(level.number)} size={56} />
        <div>
          <strong>
            Level {level.number}: {level.name}
          </strong>
          {level.next && (
            <Bar value={points - level.from} max={level.next.points - level.from} label="Progress to the next level" />
          )}
          <span class="small muted">
            {level.next
              ? `${fmtNumber(points)} points, ${fmtNumber(level.next.points - points)} to ${level.next.name}`
              : `${fmtNumber(points)} points, the highest level`}
          </span>
        </div>
      </div>
      <p>
        This week: <strong>{week.points}</strong> of {week.goal} points
        {week.points >= week.goal && ", goal reached"}
        {streak.weeks > 0 && ` · ${weeks(streak.weeks)} in a row`}
      </p>
    </>
  );
}

export function ProgressPage(p: {
  progress: Progress | null;
  next: { waiting: number; drafts: number; calls: number };
  rules: ProgressConfig;
}) {
  const r = p.progress;
  if (!r) {
    return (
      <Layout title="Progress" active="/progress">
        <PageHeader title="Progress" />
        <EmptyState>
          Points and badges are off. Set <code>gamification.enabled</code> in APP_CONFIG to turn them on.
        </EmptyState>
      </Layout>
    );
  }
  const { restWeeks, streakPoints } = p.rules.week;
  const next = [
    p.next.waiting > 0 && { href: "/conversations", text: `Answer on WhatsApp: ${p.next.waiting} waiting for you` },
    p.next.calls > 0 && { href: "/calls", text: `Record how the call went: ${p.next.calls} without an outcome` },
    p.next.drafts > 0 && { href: "/approvals", text: `Review drafts: ${p.next.drafts} in the queue` },
  ].filter((x) => x !== false);
  const earned = r.badges.filter((b) => b.earnedAt).length;
  // Earned first, the newest on top; then the ones closest to done.
  const badges = [...r.badges].sort(
    (a, b) => (b.earnedAt?.getTime() ?? 0) - (a.earnedAt?.getTime() ?? 0) || b.done / b.target - a.done / a.target,
  );
  return (
    <Layout title="Progress" active="/progress">
      <PageHeader title="Progress" />
      <div class="grid wide">
        <section class="card">
          <h2>Level</h2>
          <LevelCard progress={r} />
        </section>
        <section class="card missions">
          <h2>This week</h2>
          <div>
            Points: {r.week.points} of {r.week.goal}
            <Bar value={r.week.points} max={r.week.goal} label="Points this week" />
          </div>
          {r.week.missions.map((m) => (
            <div>
              {MISSION_LABEL[m.metric]}: {m.done} of {m.target}
              {m.done >= m.target && " ✓"}
              <Bar value={m.done} max={m.target} label={MISSION_LABEL[m.metric]} />
            </div>
          ))}
        </section>
        <section class="card">
          <h2>Streak</h2>
          <p>
            <span class="tile-n">{weeks(r.streak.weeks)}</span>
            <span class="muted">Best: {weeks(r.streak.best)}</span>
          </p>
          <p class="small muted">
            {r.streak.thisWeekCounts ? "This week already counts." : `This week counts from ${streakPoints} points on.`}{" "}
            {restWeeks > 0 && `${weeks(restWeeks)} off in between does not end it.`}
          </p>
        </section>
        <section class="card">
          <h2>What helps now</h2>
          {next.length === 0 ? (
            <p class="muted">Nothing is waiting for you.</p>
          ) : (
            <ul class="plain">
              {next.map((n) => (
                <li>
                  <a href={n.href}>{n.text}</a>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <h2>
        Badges <span class="muted">({`${earned} of ${r.badges.length}`})</span>
      </h2>
      <ul class="badges">
        {badges.map((b) => (
          <li class={b.earnedAt ? "earned" : "locked"}>
            <Medal text={String(b.target)} size={44} />
            <div>
              <strong>{b.name}</strong>
              <span class="small">{b.description}</span>
              <span class="small muted">
                {b.earnedAt ? `Earned on ${fmtDay(b.earnedAt)}` : `${b.done} of ${b.target}`}
              </span>
            </div>
          </li>
        ))}
      </ul>

      <h2>Points per week</h2>
      {r.weeks.some((w) => w.points > 0) ? (
        <BarChart
          label="Points per week"
          bars={r.weeks.map((w) => ({ name: shortDay(w.week), value: w.points, tick: true }))}
          format={String}
          short={String}
          axis={String}
          whole
          columns={["Week of", "Points"]}
          caption={`Last ${r.weeks.length} weeks, from Monday.`}
        />
      ) : (
        <EmptyState>
          No points yet. <a href="/approvals">Review a draft</a> to start.
        </EmptyState>
      )}

      <h2>Where the points come from</h2>
      <table>
        <thead>
          <tr>
            <th scope="col">What</th>
            <th scope="col">Worth</th>
            <th scope="col" class="num">
              Times
            </th>
            <th scope="col" class="num">
              Points
            </th>
          </tr>
        </thead>
        <tbody>
          {r.sources.map((s) => (
            <tr>
              <td>{METRIC_LABEL[s.metric]}</td>
              <td>{worth(p.rules, s.metric)}</td>
              <td class="num">{s.times}</td>
              <td class="num">{fmtNumber(s.points)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p class="small muted">
        Sending messages gives no points. Approving, rejecting and regenerating a draft are worth the same. A lead that
        moves back to an earlier stage gives its points back, and deleting a lead removes the points of its results.
      </p>
    </Layout>
  );
}

function worth(rules: ProgressConfig, metric: Outcome | Habit) {
  if (metric in rules.outcomes) return `${rules.outcomes[metric as Outcome]}, once per lead`;
  const h = rules.habits[metric as Habit];
  return `${h.points}, up to ${h.dailyMax} a day`;
}
