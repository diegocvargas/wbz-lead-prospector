import { BUDGET_LABEL, SERVICE_LABEL, TIMELINE_LABEL, windowClosesAt } from "@wbz/core";
import type { calls, companies, conversations, qualifications, waMessages } from "@wbz/db";
import type { listCalls } from "../services/calls.ts";
import type { listConversations } from "../services/conversations.ts";
import { type FlashMessage, fmtDate, Layout } from "./layout.tsx";
import { Badge, Blockers, EmptyState, FilterBar, KeysetPager, PageHeader, StageBadge } from "./ui.tsx";

type Conversation = typeof conversations.$inferSelect;
type Call = typeof calls.$inferSelect;
type Qualification = typeof qualifications.$inferSelect;
type WaMessage = typeof waMessages.$inferSelect;

const MODE_LABEL = { bot: "bot", human: "you" } as const;
const ModeBadge = (p: { mode: Conversation["mode"] }) => <Badge kind={p.mode}>{MODE_LABEL[p.mode]}</Badge>;

/** Time left to answer freely, such as "3h 12m". */
function windowLeft(lastInboundAt: Date | null, now: Date): string | null {
  // The app stops a minute before Meta does (windowOpen).
  const left = (windowClosesAt(lastInboundAt)?.getTime() ?? 0) - 60_000 - now.getTime();
  if (left <= 0) return null;
  const min = Math.floor(left / 60_000);
  return min >= 60 ? `${Math.floor(min / 60)}h ${min % 60}m` : `${min}m`;
}

export function ConversationsPage(p: {
  rows: Awaited<ReturnType<typeof listConversations>>["rows"];
  filters: Record<string, string>;
  next: string | null;
  isFirst: boolean;
  blockers: string[];
  now: Date;
}) {
  return (
    <Layout title="Conversations" active="/conversations">
      <PageHeader title="Conversations" />
      <Blockers title="The WhatsApp bot is off:" items={p.blockers} />
      <FilterBar
        action="/conversations"
        filters={p.filters}
        selects={[
          {
            name: "mode",
            label: "Answered by",
            values: [
              ["bot", "bot"],
              ["human", "you"],
            ],
          },
        ]}
      />
      {p.rows.length === 0 ? (
        <EmptyState>No conversations. One starts when a lead writes to your WhatsApp number.</EmptyState>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Lead</th>
              <th>Last message</th>
              <th>Answered by</th>
              <th>Reply window</th>
              <th>When</th>
            </tr>
          </thead>
          <tbody>
            {p.rows.map(({ conversation: c, companyName, stage, last }) => (
              <tr>
                <td>
                  <a href={`/conversations/${c.id}`}>{companyName}</a> <StageBadge stage={stage} />
                  {isUnseen(c) && <Badge kind="human">new</Badge>}
                </td>
                <td class="small">{last}</td>
                <td>
                  <ModeBadge mode={c.mode} />
                  {c.handoffReason && <div class="small muted">{c.handoffReason}</div>}
                </td>
                <td class="nowrap">{windowLeft(c.lastInboundAt, p.now) ?? <span class="muted">closed</span>}</td>
                <td class="nowrap small">{fmtDate(c.lastMessageAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <KeysetPager action="/conversations" filters={p.filters} next={p.next} isFirst={p.isFirst} />
    </Layout>
  );
}

const isUnseen = (c: Conversation) =>
  c.mode === "human" && c.lastInboundAt !== null && (c.seenAt === null || c.seenAt < c.lastInboundAt);

const AUTHOR_LABEL: Record<WaMessage["author"], string> = {
  lead: "Lead",
  bot: "Bot",
  operator: "You",
  system: "Reminder",
};

export function ConversationPage(p: {
  conversation: Conversation;
  company: typeof companies.$inferSelect;
  messages: WaMessage[];
  /** The transcript is cut to this many messages. */
  limit: number;
  qualification: Qualification | null;
  calls: Call[];
  sendBlockers: string[];
  botBlockers: string[];
  canResume: boolean;
  now: Date;
  flash?: FlashMessage;
}) {
  const c = p.conversation;
  const left = windowLeft(c.lastInboundAt, p.now);
  const optedOut = p.company.stage === "opted_out";
  const base = `/conversations/${c.id}`;
  return (
    <Layout title={p.company.name} active="/conversations" flash={p.flash}>
      <PageHeader
        title={p.company.name}
        actions={
          <a class="button secondary" href={`/leads/${p.company.id}?tab=qualification`}>
            Open the lead
          </a>
        }
      />
      <div class="review">
        <section>
          <div id="thread" data-live="10">
            {p.messages.length >= p.limit && <p class="small muted">Showing the last {p.limit} messages.</p>}
            <ol class="thread">
              {p.messages.map((m) => (
                <li class={m.author}>
                  <div class="text">{m.text}</div>
                  {m.content?.type === "choices" && (
                    <div class="choices">
                      {m.content.choices.map((x) => (
                        <Badge>{x.title}</Badge>
                      ))}
                    </div>
                  )}
                  <div class="small muted">
                    {AUTHOR_LABEL[m.author]} · {fmtDate(m.createdAt)}
                    {m.author !== "lead" && ` · ${m.status}`}
                    {m.error && ` · ${m.error}`}
                  </div>
                </li>
              ))}
            </ol>
            <p>
              Answered by <ModeBadge mode={c.mode} />{" "}
              {c.handoffReason && <span class="muted">{c.handoffReason}. </span>}
              {left ? `You can reply for another ${left}.` : "The 24h window is closed until the lead writes again."}
            </p>
          </div>
          {optedOut ? (
            <p class="flash error">This lead opted out, so nothing can be sent to it.</p>
          ) : (
            <form method="post" action={`${base}/reply`} class="ask">
              <label>
                Your reply
                <textarea name="text" class="short" required maxlength={4000} lang="pt-BR" />
              </label>
              <button type="submit" disabled={!left || p.sendBlockers.length > 0} data-busy="Sending…">
                Send
              </button>
              {c.mode === "bot" && <span class="small muted"> Sending pauses the bot in this conversation.</span>}
            </form>
          )}
          <Blockers title="WhatsApp sending is off:" items={p.sendBlockers} />
        </section>
        <aside>
          <section class="card stack">
            <h2>Bot</h2>
            {c.mode === "bot" ? (
              <>
                <p>The bot answers this lead.</p>
                <form method="post" action={`${base}/take-over`}>
                  <button type="submit" class="secondary">
                    Take over
                  </button>
                </form>
              </>
            ) : (
              <>
                <p>
                  The bot is paused{c.handoffAt ? ` since ${fmtDate(c.handoffAt)}` : ""}
                  {c.handoffReason && `: ${c.handoffReason}`}.
                </p>
                {p.canResume ? (
                  <form method="post" action={`${base}/resume`}>
                    <button type="submit" class="secondary">
                      Give it back to the bot
                    </button>
                  </form>
                ) : (
                  <p class="small muted">The bot does not talk to a lead at "{p.company.stage}".</p>
                )}
              </>
            )}
            {p.botBlockers.length > 0 && <p class="small muted">The bot is off: {p.botBlockers.join("; ")}.</p>}
          </section>
          <h2>Qualification</h2>
          <QualificationCard qualification={p.qualification} />
          <h2>Calls</h2>
          <LeadCalls calls={p.calls} />
        </aside>
      </div>
    </Layout>
  );
}

function QualificationCard(p: { qualification: Qualification | null }) {
  const q = p.qualification;
  if (!q) return <p class="muted">Nothing learned yet.</p>;
  const unknown = <span class="muted">not known</span>;
  return (
    <dl class="card">
      <dt>Main pain</dt>
      <dd>{q.mainPain ?? unknown}</dd>
      <dt>Service</dt>
      <dd>{q.serviceInterest ? SERVICE_LABEL[q.serviceInterest] : unknown}</dd>
      <dt>Timeline</dt>
      <dd>{q.timeline ? TIMELINE_LABEL[q.timeline] : unknown}</dd>
      <dt>Decides</dt>
      <dd>{q.decisionMaker === null ? unknown : q.decisionMaker ? "yes" : "no"}</dd>
      <dt>Budget</dt>
      <dd>{q.budgetRange ? BUDGET_LABEL[q.budgetRange] : unknown}</dd>
    </dl>
  );
}

function LeadCalls(p: { calls: Call[] }) {
  if (!p.calls.length) return <p class="muted">None.</p>;
  return (
    <ul class="plain">
      {p.calls.map((c) => (
        <li>
          {fmtDate(c.startsAt)} <Badge kind={c.status}>{c.status}</Badge> <CallLinks call={c} />
          {c.note && <div class="small muted">{c.note}</div>}
        </li>
      ))}
    </ul>
  );
}

const CallLinks = (p: { call: Call }) =>
  p.call.status === "booked" ? (
    <>
      {p.call.meetingUrl && (
        <a href={p.call.meetingUrl} rel="noreferrer">
          Join
        </a>
      )}{" "}
      {p.call.manageUrl && (
        <a href={p.call.manageUrl} rel="noreferrer">
          Move it
        </a>
      )}
    </>
  ) : null;

/** Lead page. */
export function QualificationTab(p: {
  qualification: Qualification | null;
  conversations: Conversation[];
  calls: Call[];
}) {
  return (
    <>
      <QualificationCard qualification={p.qualification} />
      <h2>WhatsApp</h2>
      {p.conversations.length === 0 ? (
        <p class="muted">The lead has not written yet. The bot never writes first.</p>
      ) : (
        <ul class="plain">
          {p.conversations.map((c) => (
            <li>
              <a href={`/conversations/${c.id}`}>{c.profileName ?? c.phoneE164 ?? "Conversation"}</a>{" "}
              <ModeBadge mode={c.mode} /> <span class="small muted">last message {fmtDate(c.lastMessageAt)}</span>
            </li>
          ))}
        </ul>
      )}
      <h2>Calls</h2>
      <LeadCalls calls={p.calls} />
    </>
  );
}

export const OUTCOMES = {
  done: "Happened",
  no_show: "No-show",
  proposal_sent: "Proposal sent",
  won: "Won",
  lost: "Lost",
} as const;

export function CallsPage(p: Awaited<ReturnType<typeof listCalls>> & { blockers: string[]; flash?: FlashMessage }) {
  return (
    <Layout title="Calls" active="/calls" flash={p.flash}>
      <PageHeader title="Calls" />
      <Blockers title="The bot can't book calls:" items={p.blockers} />
      <h2>Upcoming</h2>
      {p.upcoming.length === 0 ? (
        <EmptyState>No calls booked.</EmptyState>
      ) : (
        <table>
          <thead>
            <tr>
              <th>When</th>
              <th>Lead</th>
              <th>Links</th>
              <th>
                <span class="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {p.upcoming.map(({ call, companyName }) => (
              <tr>
                <td class="nowrap">{fmtDate(call.startsAt)}</td>
                <td>
                  <LeadLink call={call} name={companyName} />
                  {call.note && <div class="small muted">{call.note}</div>}
                </td>
                <td>
                  <CallLinks call={call} />
                </td>
                <td class="row-actions">
                  <form
                    method="post"
                    action={`/calls/${call.id}/cancel`}
                    data-confirm="Cancel this call? It leaves your calendar. The lead is not told by WhatsApp."
                  >
                    <button type="submit" class="secondary">
                      Cancel
                    </button>
                  </form>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <h2>Past</h2>
      {p.past.length === 0 ? (
        <p class="muted">None.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>When</th>
              <th>Lead</th>
              <th>Status</th>
              <th>Outcome</th>
            </tr>
          </thead>
          <tbody>
            {p.past.map(({ call, companyName, stage }) => (
              <tr>
                <td class="nowrap">{fmtDate(call.startsAt)}</td>
                <td>
                  <LeadLink call={call} name={companyName} /> <StageBadge stage={stage} />
                </td>
                <td>
                  <Badge kind={call.status}>{call.status === "booked" ? "no outcome yet" : call.status}</Badge>
                </td>
                <td>
                  {call.status !== "cancelled" && stage !== "opted_out" && (
                    <form method="post" action={`/calls/${call.id}/outcome`} class="actions">
                      <select name="outcome" aria-label={`Outcome of the call with ${companyName}`}>
                        {Object.entries(OUTCOMES).map(([value, label]) => (
                          <option value={value} selected={value === (stage in OUTCOMES ? stage : call.status)}>
                            {label}
                          </option>
                        ))}
                      </select>
                      <button type="submit" class="secondary">
                        Save
                      </button>
                    </form>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Layout>
  );
}

const LeadLink = (p: { call: Call; name: string }) => (
  <a href={p.call.conversationId ? `/conversations/${p.call.conversationId}` : `/leads/${p.call.companyId}`}>
    {p.name}
  </a>
);
