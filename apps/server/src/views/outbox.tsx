import { CHANNELS, MESSAGE_STATUSES } from "@wbz/core";
import type { messages } from "@wbz/db";
import { CHANNEL_LABEL } from "./approvals.tsx";
import { type FlashMessage, fmtDate, Layout } from "./layout.tsx";
import { Badge, Blockers, EmptyState, FilterBar, KeysetPager, Meter, PageHeader } from "./ui.tsx";

type Message = typeof messages.$inferSelect;

export function OutboxPage(p: {
  rows: { message: Message; companyName: string; variant: string; step: number }[];
  byHand: { message: Message; companyName: string }[];
  sentToday: number;
  email: { dailyCap: number; startHour: number; endHour: number; weekdaysOnly: boolean };
  blockers: string[];
  filters: Record<string, string>;
  next: string | null;
  isFirst: boolean;
  flash?: FlashMessage;
}) {
  return (
    <Layout title="Outbox" active="/outbox" flash={p.flash}>
      <PageHeader title="Outbox" />
      <Blockers title="Emails are not being sent:" items={p.blockers} />
      <p>
        Emails today: <Meter used={p.sentToday} cap={p.email.dailyCap} label="Emails sent today" />{" "}
        <span class="small muted">
          They leave {p.email.weekdaysOnly ? "on weekdays, " : ""}between {p.email.startHour}h and {p.email.endHour}h.
        </span>
      </p>

      {p.byHand.length > 0 && (
        <>
          <h2>Send by hand ({p.byHand.length})</h2>
          <div class="grid">
            {p.byHand.map(({ message: m, companyName }) => (
              <section class="card">
                <h3>
                  <a href={`/leads/${m.companyId}`}>{companyName}</a>
                </h3>
                <p class="small">
                  <a href={profileUrl(m)} rel="noopener noreferrer nofollow" target="_blank">
                    Open {m.channel === "instagram_dm" ? `@${m.recipient} on Instagram` : "the LinkedIn profile"}
                  </a>
                </p>
                <label>
                  {CHANNEL_LABEL[m.channel]}
                  <textarea class="message short" readonly id={`m-${m.id}`}>
                    {m.body}
                  </textarea>
                </label>
                <div class="actions">
                  <button type="button" class="secondary" data-copy={`m-${m.id}`} hidden>
                    Copy text
                  </button>
                  <Act m={m} action="sent" label="I sent it" primary />
                  <Act m={m} action="cancel" label="Cancel" />
                </div>
              </section>
            ))}
          </div>
        </>
      )}

      <h2>All messages</h2>
      <FilterBar
        action="/outbox"
        filters={p.filters}
        selects={[
          { name: "status", label: "Status", values: MESSAGE_STATUSES },
          { name: "channel", label: "Channel", values: CHANNELS.map((c) => [c, CHANNEL_LABEL[c]] as [string, string]) },
        ]}
      />
      {p.rows.length === 0 ? (
        <EmptyState>
          {Object.keys(p.filters).length ? (
            "No messages match these filters."
          ) : (
            <>
              No messages yet. They come from the <a href="/approvals">approval queue</a>.
            </>
          )}
        </EmptyState>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Lead</th>
              <th scope="col">Channel</th>
              <th scope="col">Message</th>
              <th scope="col">Status</th>
              <th scope="col">Approved / sent</th>
              <th scope="col">
                <span class="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {p.rows.map(({ message: m, companyName, variant, step }) => (
              <tr>
                <td>
                  <a href={`/leads/${m.companyId}`}>{companyName}</a>
                  <div class="small muted">{m.recipient}</div>
                </td>
                <td class="small">
                  {CHANNEL_LABEL[m.channel]}{" "}
                  <span class="muted">
                    ({step ? `follow-up ${step}, ` : ""}
                    {variant})
                  </span>
                </td>
                <td>
                  <details>
                    <summary>{m.subject ?? `${m.body.slice(0, 60)}…`}</summary>
                    <pre class="wrap">{m.body}</pre>
                  </details>
                </td>
                <td>
                  <Badge kind={m.status}>{m.status}</Badge>
                  {m.statusReason && <div class="small muted">{m.statusReason}</div>}
                </td>
                <td class="small muted">
                  {fmtDate(m.createdAt)}
                  {m.sentAt && <div>sent {fmtDate(m.sentAt)}</div>}
                </td>
                <td class="row-actions">
                  <RowActions m={m} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <KeysetPager action="/outbox" filters={p.filters} next={p.next} isFirst={p.isFirst} />
    </Layout>
  );
}

const profileUrl = (m: Message) =>
  m.channel === "instagram_dm" ? `https://www.instagram.com/${encodeURIComponent(m.recipient)}/` : m.recipient;

function RowActions(p: { m: Message }) {
  const m = p.m;
  if (m.status === "queued") return <Act m={m} action="cancel" label="Cancel" />;
  if (m.status === "failed") {
    return (
      <Act
        m={m}
        action="retry"
        label="Retry"
        confirm="Retry this email? If the first try did leave, it goes out twice."
      />
    );
  }
  if (m.status !== "sent") return null;
  return (
    <>
      <Act m={m} action="replied" label="Replied" />
      {m.channel === "email" && <Act m={m} action="bounced" label="Bounced" />}
      <Act m={m} action="opt-out" label="Opt out" confirm="Opt this lead out for good? This can't be undone." />
    </>
  );
}

function Act(p: { m: Message; action: string; label: string; confirm?: string; primary?: boolean }) {
  return (
    <form method="post" action={`/outbox/${p.m.id}/${p.action}`} class="inline" data-confirm={p.confirm}>
      <button type="submit" class={p.primary ? "" : "secondary"}>
        {p.label}
      </button>
    </form>
  );
}
