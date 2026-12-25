import type { AssistantProposal } from "@wbz/core";
import type { assistantChats, assistantMessages } from "@wbz/db";
import { type FlashMessage, fmtDate, Layout } from "./layout.tsx";
import { Badge, Blockers, PageHeader } from "./ui.tsx";

type Chat = typeof assistantChats.$inferSelect;

const EXAMPLES = [
  "Quais leads A ainda não têm rascunho?",
  "Quantos leads temos em cada etapa?",
  "Quais clínicas não têm agendamento online?",
];

export function AssistantPage(p: {
  chat: { chat: Chat; messages: (typeof assistantMessages.$inferSelect)[] } | null;
  chats: Chat[];
  /** Names for the leads the answers used. */
  leads: Map<string, string>;
  question?: string;
  enabled: boolean;
  retentionDays: number;
  flash?: FlashMessage;
}) {
  return (
    <Layout title="Assistant" active="/assistant" flash={p.flash}>
      <PageHeader
        title="Assistant"
        actions={
          p.chat && (
            <a class="button secondary" href="/assistant">
              New chat
            </a>
          )
        }
      />
      <Blockers title="The assistant is off:" items={p.enabled ? [] : ["ANTHROPIC_API_KEY is not set"]} />
      <div class="review">
        <section>
          {p.chat ? (
            <ol class="chat">
              {p.chat.messages.map((m) => (
                <li class={m.role}>
                  <span class="sr-only">{m.role === "user" ? "You" : "Assistant"}:</span>
                  <div class="text">{m.text}</div>
                  {m.role === "assistant" && m.leadIds.some((id) => p.leads.has(id)) && (
                    <p class="small">
                      Leads looked at:{" "}
                      {m.leadIds
                        .filter((id) => p.leads.has(id))
                        .slice(0, 20)
                        .map((id, i) => (
                          <>
                            {i > 0 && ", "}
                            <a href={`/leads/${id}`}>{p.leads.get(id)}</a>
                          </>
                        ))}
                    </p>
                  )}
                  {m.proposals.map((x, i) => (
                    <ProposalCard messageId={m.id} index={i} proposal={x} />
                  ))}
                </li>
              ))}
            </ol>
          ) : (
            <p class="muted">
              Ask about your leads, scores, drafts and conversations. It can suggest a change, which happens only if you
              confirm it. It can't approve or send anything. Try "{EXAMPLES.join('", "')}"
            </p>
          )}
          <AskForm chatId={p.chat?.chat.id} question={p.question} enabled={p.enabled} />
        </section>
        <aside class="card">
          <h2>Recent chats</h2>
          {p.chats.length === 0 && <p class="muted">None.</p>}
          <ul class="plain">
            {p.chats.map((c) => (
              <li>
                <a href={`/assistant?chat=${c.id}`} aria-current={c.id === p.chat?.chat.id ? "page" : undefined}>
                  {c.title}
                </a>
                <div class="small muted">{fmtDate(c.updatedAt)}</div>
              </li>
            ))}
          </ul>
          <p class="small muted">Deleted after {p.retentionDays} days, or when a lead in it is deleted.</p>
          {p.chat && (
            <form method="post" action={`/assistant/${p.chat.chat.id}/delete`} data-confirm="Delete this chat?">
              <button type="submit" class="secondary">
                Delete this chat
              </button>
            </form>
          )}
        </aside>
      </div>
    </Layout>
  );
}

/** What the button does is spelled out in full, because the text comes from a model. */
function ProposalCard(p: { messageId: string; index: number; proposal: AssistantProposal }) {
  const x = p.proposal;
  const what =
    x.kind === "stage" ? (
      <>
        Move to <Badge>{x.stage}</Badge>
        {x.note && `, with the note "${x.note}"`}
      </>
    ) : x.kind === "note" ? (
      <>Add the note "{x.note}"</>
    ) : (
      <>Rewrite the draft: "{x.note}"</>
    );
  return (
    <div class="proposal">
      <p>
        <a href={`/leads/${x.leadId}`}>{x.leadName}</a>: {what}
      </p>
      {x.status === "open" ? (
        <form method="post" action={`/assistant/messages/${p.messageId}/proposals/${p.index}`} class="actions">
          <button type="submit" name="action" value="confirm">
            Confirm
          </button>
          <button type="submit" name="action" value="dismiss" class="secondary">
            Dismiss
          </button>
        </form>
      ) : (
        <p class="small muted">{x.status === "done" ? "Done." : "Dismissed."}</p>
      )}
    </div>
  );
}

export function AskForm(p: {
  chatId?: string | undefined;
  leadId?: string | undefined;
  question?: string | undefined;
  enabled: boolean;
}) {
  return (
    <form method="post" action="/assistant" class="ask" data-stream="/assistant/stream">
      {p.chatId && <input type="hidden" name="chatId" value={p.chatId} />}
      {p.leadId && <input type="hidden" name="leadId" value={p.leadId} />}
      <label>
        {p.leadId ? "Ask about this lead" : "Your question"}
        <textarea name="question" class="short" required maxlength={2000} lang="pt-BR" disabled={!p.enabled}>
          {p.question ?? ""}
        </textarea>
      </label>
      <button type="submit" disabled={!p.enabled} data-busy="Thinking…">
        Ask
      </button>
    </form>
  );
}
