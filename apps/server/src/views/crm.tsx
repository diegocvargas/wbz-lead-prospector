import type { AppConfig } from "@wbz/core";
import type { crmSync } from "@wbz/db";
import type { CrmLink } from "../services/crm-links.ts";
import { type FlashMessage, fmtDate, fmtNumber, Layout } from "./layout.tsx";
import { Badge, Blockers, EmptyState, PageHeader } from "./ui.tsx";

export function CrmPage(p: {
  enabled: boolean;
  webhook: boolean;
  baseUrl: string | null;
  publicBaseUrl: string | null;
  config: AppConfig["crm"];
  counts: Partial<Record<CrmLink["status"], number>>;
  problems: { link: CrmLink; companyName: string }[];
  sync: typeof crmSync.$inferSelect | null;
  flash: FlashMessage;
}) {
  const missing = [
    ...(p.enabled ? [] : ["CRM_BASE_URL and CRM_API_TOKEN are not set, so nothing is sent or read."]),
    ...(p.enabled && !p.webhook
      ? [
          `CRM_WEBHOOK_SECRET is not set, so deals and opt-outs arrive only every ${p.config.pullMinutes} minutes, and a client anonymized in the CRM is not erased here.`,
        ]
      : []),
  ];
  return (
    <Layout title="CRM" active="/crm" flash={p.flash}>
      <PageHeader
        title="CRM"
        actions={
          p.enabled && (
            <>
              <form method="post" action="/crm/test" class="inline">
                <button type="submit" class="secondary">
                  Test connection
                </button>
              </form>
              <form method="post" action="/crm/sync" class="inline">
                <button type="submit">Sync now</button>
              </form>
            </>
          )
        }
      />
      <p class="muted">
        Leads go to the CRM when they reach {p.config.autoPushStages.join(", ") || "no stage by themselves"}, or when
        you send them from their page. From the proposal on, the CRM decides the stage. Opt-outs go both ways.
      </p>
      <Blockers title="Not fully connected" items={missing} />
      <div class="grid">
        <section class="card">
          <h2>Connection</h2>
          <dl>
            <dt>CRM</dt>
            <dd>{p.baseUrl ?? "not set"}</dd>
            <dt>Webhook URL to add in the CRM</dt>
            <dd>{p.publicBaseUrl ? `${p.publicBaseUrl}/webhooks/crm` : "set PUBLIC_BASE_URL first"}</dd>
            <dt>Last successful reading</dt>
            <dd>{fmtDate(p.sync?.succeededAt) || "never"}</dd>
            {p.sync?.lastError && (
              <>
                <dt>Last error</dt>
                <dd>{p.sync.lastError}</dd>
              </>
            )}
          </dl>
        </section>
        <section class="card">
          <h2>Leads</h2>
          <dl>
            <dt>In the CRM</dt>
            <dd>{p.counts.synced ?? 0}</dd>
            <dt>Waiting</dt>
            <dd>{p.counts.pending ?? 0}</dd>
            <dt>Possible duplicate</dt>
            <dd>{p.counts.conflict ?? 0}</dd>
            <dt>Refused</dt>
            <dd>{p.counts.rejected ?? 0}</dd>
          </dl>
        </section>
      </div>
      <h2>Needs attention</h2>
      {p.problems.length === 0 ? (
        <EmptyState>Nothing is stuck.</EmptyState>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Lead</th>
              <th scope="col">Status</th>
              <th scope="col">Problem</th>
              <th scope="col">Since</th>
            </tr>
          </thead>
          <tbody>
            {p.problems.map(({ link, companyName }) => (
              <tr>
                <td>
                  <a href={`/leads/${link.companyId}`}>{companyName}</a>
                </td>
                <td>
                  <Badge kind={BADGE[link.status]}>{link.status}</Badge>
                </td>
                <td>
                  {link.lastError}
                  <Candidates link={link} baseUrl={p.baseUrl} />
                </td>
                <td class="small muted">{fmtDate(link.updatedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Layout>
  );
}

const BADGE: Record<CrmLink["status"], string> = {
  pending: "pending",
  synced: "succeeded",
  conflict: "review",
  rejected: "rejected",
};

function Candidates(p: { link: CrmLink; baseUrl: string | null }) {
  if (p.link.status !== "conflict" || !p.link.conflictClientIds.length) return null;
  return (
    <div class="small">
      Sort it out in the CRM, then send the lead again:{" "}
      {p.link.conflictClientIds.map((id, i) => (
        <>
          {i > 0 && ", "}
          {p.baseUrl ? (
            <a href={`${p.baseUrl}/clients/${id}`} rel="noopener noreferrer" target="_blank">
              client {id}
            </a>
          ) : (
            `client ${id}`
          )}
        </>
      ))}
    </div>
  );
}

/** The CRM box on the lead's Overview tab. */
export function CrmCard(p: {
  leadId: string;
  links: CrmLink[];
  baseUrl: string | null;
  enabled: boolean;
  isBranch: boolean;
  optedOut: boolean;
}) {
  if (!p.enabled && !p.links.length) return null;
  const canSend = p.enabled && !p.optedOut && !p.isBranch;
  return (
    <section class="card">
      <h2>CRM</h2>
      {p.links.length === 0 && (
        <p class="muted">
          {p.isBranch ? "This lead is a branch: the group's main lead is the one sent." : "Not in the CRM."}
        </p>
      )}
      {p.links.map((l) => (
        <>
          <dl>
            <dt>Status</dt>
            <dd>
              <Badge kind={BADGE[l.status]}>{l.status}</Badge>{" "}
              {l.url && (
                <a href={l.url} rel="noopener noreferrer" target="_blank">
                  Open in the CRM
                </a>
              )}
            </dd>
            {l.crmStage && (
              <>
                <dt>Deal</dt>
                <dd>
                  {l.crmStage}
                  {l.valueCents ? ` · ${l.currency ?? ""} ${fmtNumber(l.valueCents / 100, 2)}` : ""}
                </dd>
              </>
            )}
            {l.pushedAt && (
              <>
                <dt>Last sent</dt>
                <dd>{fmtDate(l.pushedAt)}</dd>
              </>
            )}
            {l.optedOutAt && (
              <>
                <dt>Opt-out known to both</dt>
                <dd>{fmtDate(l.optedOutAt)}</dd>
              </>
            )}
            {l.lastError && (
              <>
                <dt>Problem</dt>
                <dd>
                  {l.lastError}
                  <Candidates link={l} baseUrl={p.baseUrl} />
                </dd>
              </>
            )}
          </dl>
        </>
      ))}
      {canSend && (
        <form method="post" action={`/leads/${p.leadId}/crm`}>
          <button type="submit" class="secondary">
            {p.links.length ? "Send again" : "Send to the CRM"}
          </button>
        </form>
      )}
    </section>
  );
}
