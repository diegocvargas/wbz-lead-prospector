import type { Progress } from "@wbz/core";
import type { todayData } from "../services/today.ts";
import { DraftBacklogButton } from "./approvals.tsx";
import { type FlashMessage, fmtDate, fmtTime, fmtUsd, Layout } from "./layout.tsx";
import { LevelCard } from "./progress.tsx";
import { Blockers, EmptyState, Meter, PageHeader, TierBadge } from "./ui.tsx";

export function TodayPage(p: {
  data: Awaited<ReturnType<typeof todayData>>;
  progress: Progress | null;
  now: Date;
  flash?: FlashMessage;
}) {
  const d = p.data;
  const date = p.now.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "full" });
  const problems = [
    d.dead > 0 && { href: "/jobs?status=dead", text: `${d.dead} job(s) gave up after every retry` },
    d.failed > 0 && { href: "/outbox?status=failed", text: `${d.failed} email(s) failed and need a decision` },
    ...d.overBudget.map((c) => ({ href: `/campaigns/${c.id}`, text: `Campaign "${c.name}" reached a budget cap` })),
  ].filter((x) => x !== false);
  return (
    <Layout title="Today" active="/" flash={p.flash}>
      <PageHeader title="Today" />
      <p class="muted">{date}</p>
      {problems.length > 0 && (
        <div class="flash error" role="alert">
          <strong>Needs attention</strong>
          <ul>
            {problems.map((x) => (
              <li>
                <a href={x.href}>{x.text}</a>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div class="tiles">
        <a class="tile" href="/approvals">
          <span class="tile-n">{d.pendingDrafts}</span> draft{d.pendingDrafts === 1 ? "" : "s"} to review
        </a>
        <a class="tile" href="/outbox?channel=instagram_dm&status=queued">
          <span class="tile-n">{d.byHand}</span> to send by hand
        </a>
        <a class="tile" href="/outbox?channel=email&status=queued">
          <span class="tile-n">{d.queued}</span> email{d.queued === 1 ? "" : "s"} waiting to leave
        </a>
        <a class="tile" href="/leads?stage=replied">
          <span class="tile-n">{d.replies.length}</span> open repl{d.replies.length === 1 ? "y" : "ies"} this week
        </a>
      </div>
      <div class="grid">
        {d.waiting.length > 0 && (
          <section class="card">
            <h2>Waiting for you on WhatsApp</h2>
            <ul class="plain">
              {d.waiting.map((w) => (
                <li>
                  <a href={`/conversations/${w.id}`}>{w.name}</a>{" "}
                  <span class="muted small">
                    {fmtDate(w.since)}
                    {w.reason && ` · ${w.reason}`}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}
        <section class="card">
          <h2>Calls today</h2>
          {d.todaysCalls.length === 0 ? (
            <p class="muted">
              None. <a href="/calls">All calls</a>
            </p>
          ) : (
            <ul class="plain">
              {d.todaysCalls.map(({ call, name }) => (
                <li>
                  <strong>{fmtTime(call.startsAt)}</strong> <a href={`/leads/${call.companyId}`}>{name}</a>{" "}
                  {call.meetingUrl && (
                    <a class="small" href={call.meetingUrl} rel="noreferrer">
                      Join
                    </a>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
        <section class="card">
          <h2>New tier A leads, last 7 days</h2>
          {d.topLeads.length === 0 ? (
            <p class="muted">
              None waiting. <a href="/leads?tier=A&sort=priority">All tier A leads</a>
            </p>
          ) : (
            <ul class="plain">
              {d.topLeads.map((l) => (
                <li>
                  <TierBadge tier="A" /> <a href={`/leads/${l.id}?tab=scores`}>{l.name}</a>{" "}
                  <span class="muted small">
                    {[l.niche, l.city].filter(Boolean).join(" · ")} · priority {l.priority}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section class="card">
          <h2>Replies</h2>
          {d.replies.length === 0 ? (
            <p class="muted">None open. WhatsApp replies appear by themselves; mark an email reply in the Outbox.</p>
          ) : (
            <ul class="plain">
              {d.replies.map((r) => (
                <li>
                  <a href={`/leads/${r.id}`}>{r.name}</a>{" "}
                  <span class="muted small">
                    {fmtDate(r.at)}
                    {r.note && ` · ${r.note}`}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section class="card">
          <h2>Limits today</h2>
          <dl>
            <dt>Emails</dt>
            <dd>
              <Meter used={d.sentToday} cap={d.dailyCap} label="Emails sent today" />
            </dd>
            <dt>Claude</dt>
            <dd>
              <Meter used={d.llmToday} cap={d.llmCap} label="Claude spend today" format={fmtUsd} />
            </dd>
          </dl>
        </section>
        {p.progress && (
          <section class="card">
            <h2>Progress</h2>
            <LevelCard progress={p.progress} />
            <p class="small">
              <a href="/progress">Weekly goal, missions and badges</a>
            </p>
          </section>
        )}
        {(d.unscored > 0 || (d.undrafted > 0 && !d.draftingBlockers.length)) && (
          <section class="card">
            <h2>Backlog</h2>
            {d.unscored > 0 && (
              <form method="post" action="/leads/score-backlog">
                <p>
                  {d.unscored} audited lead(s) have no score yet.{" "}
                  <button type="submit" class="secondary">
                    Score them
                  </button>
                </p>
              </form>
            )}
            {d.undrafted > 0 && !d.draftingBlockers.length && (
              <p>
                {d.undrafted} tier A or B lead(s) have no draft yet. <DraftBacklogButton n={d.undrafted} />
              </p>
            )}
          </section>
        )}
      </div>
      <Blockers title="Setup: drafting is off" items={d.draftingBlockers} />
      <Blockers title="Setup: email sending is off" items={d.sendingBlockers} />
      {!d.topLeads.length && !d.pendingDrafts && !d.unscored && (
        <EmptyState>
          Quiet day. <a href="/campaigns">Run a campaign</a> or <a href="/imports">import leads</a> to fill the
          pipeline.
        </EmptyState>
      )}
    </Layout>
  );
}
