import type { usageReport } from "../services/usage.ts";
import { BarChart, shortDay } from "./charts.tsx";
import { fmtDate, fmtNumber, fmtUsd, Layout } from "./layout.tsx";
import { EmptyState, Meter, PageHeader } from "./ui.tsx";

type Report = Awaited<ReturnType<typeof usageReport>>;

const PURPOSE: Record<string, string> = {
  score: "Scoring",
  draft: "Drafts",
  review_summary: "Review summaries",
  assistant: "Assistant",
  whatsapp: "WhatsApp agent",
};

export function UsagePage(p: {
  report: Report;
  /** Everything under the daily cap: not the WhatsApp agent. */
  today: number;
  dailyBudgetUsd: number;
  assistant: { used: number; cap: number };
  agent: { used: number; cap: number };
  whatsappMessageUsd: number;
}) {
  const r = p.report;
  return (
    <Layout title="Usage and costs" active="/usage">
      <PageHeader title="Usage and costs" />
      <div class="grid">
        <section class="card">
          <h2>Claude today</h2>
          <Meter used={p.today} cap={p.dailyBudgetUsd} label="Claude spend today" format={fmtUsd} />
          <p class="small muted">Every call stops at the cap and starts again at midnight.</p>
        </section>
        <section class="card">
          <h2>Assistant today</h2>
          <Meter used={p.assistant.used} cap={p.assistant.cap} label="Assistant spend today" format={fmtUsd} />
          <p class="small muted">Part of the daily cap.</p>
        </section>
        <section class="card">
          <h2>WhatsApp agent today</h2>
          <Meter used={p.agent.used} cap={p.agent.cap} label="WhatsApp agent spend today" format={fmtUsd} />
          <p class="small muted">Its own cap. When it is reached, conversations are handed to you.</p>
        </section>
        <section class="card">
          <h2>Claude, last 30 days</h2>
          <p class="tile-n">{fmtUsd(r.month)}</p>
        </section>
        <section class="card">
          <h2>WhatsApp messages, last 30 days</h2>
          <p class="tile-n">{r.whatsappMessages}</p>
          <p class="small muted">
            About {fmtUsd(r.whatsappMessages * p.whatsappMessageUsd)} at Meta's list price for Brazil.
          </p>
        </section>
      </div>

      <h2>Claude cost per day</h2>
      {r.month > 0 ? (
        <DailyCost days={r.days} cap={p.dailyBudgetUsd} />
      ) : (
        <EmptyState>No Claude calls in 30 days.</EmptyState>
      )}

      {r.byPurpose.length > 0 && (
        <>
          <h2>What it was spent on, last 30 days</h2>
          <table>
            <thead>
              <tr>
                <th scope="col">Use</th>
                <th scope="col">Model</th>
                <th scope="col" class="num">
                  Calls
                </th>
                <th scope="col" class="num">
                  Answers refused by checks
                </th>
                <th scope="col" class="num">
                  Input tokens
                </th>
                <th scope="col" class="num">
                  From cache
                </th>
                <th scope="col" class="num">
                  Output tokens
                </th>
                <th scope="col" class="num">
                  Cost
                </th>
              </tr>
            </thead>
            <tbody>
              {r.byPurpose.map((x) => (
                <tr>
                  <td>{PURPOSE[x.purpose] ?? x.purpose}</td>
                  <td class="small">{x.model}</td>
                  <td class="num">{fmtNumber(x.calls)}</td>
                  <td class="num">{fmtNumber(x.rejected)}</td>
                  <td class="num">{fmtNumber(x.input)}</td>
                  <td class="num">{x.input ? `${fmtNumber((x.cached / x.input) * 100)}%` : ""}</td>
                  <td class="num">{fmtNumber(x.output)}</td>
                  <td class="num">{fmtUsd(x.usd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <h2>Campaigns</h2>
      {r.perCampaign.length === 0 ? (
        <EmptyState>No campaigns yet.</EmptyState>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Campaign</th>
              <th scope="col">Claude</th>
              <th scope="col">Places requests</th>
              <th scope="col" class="num">
                Places, list price
              </th>
            </tr>
          </thead>
          <tbody>
            {r.perCampaign.map((c) => (
              <tr>
                <td>
                  <a href={`/campaigns/${c.id}`}>{c.name}</a>
                </td>
                <td>
                  <Meter used={c.llmUsed} cap={c.llmCap} label="Claude budget used" format={fmtUsd} />
                </td>
                <td>
                  <Meter used={c.placesUsed} cap={c.placesCap} label="Places requests used" />
                </td>
                <td class="num">{fmtUsd(c.placesUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {r.recent.length > 0 && (
        <details class="raw">
          <summary>Last {r.recent.length} calls</summary>
          <table>
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Use</th>
                <th scope="col">Lead</th>
                <th scope="col">Result</th>
                <th scope="col" class="num">
                  Tokens in / out
                </th>
                <th scope="col" class="num">
                  Seconds
                </th>
                <th scope="col" class="num">
                  Cost
                </th>
              </tr>
            </thead>
            <tbody>
              {r.recent.map(({ call: c, companyName }) => (
                <tr>
                  <td class="small muted">{fmtDate(c.createdAt)}</td>
                  <td>{PURPOSE[c.purpose] ?? c.purpose}</td>
                  <td>{c.companyId && <a href={`/leads/${c.companyId}`}>{companyName}</a>}</td>
                  <td class="small">
                    {c.ok ? "ok" : "refused"} <span class="muted">{c.note}</span>
                  </td>
                  <td class="num">
                    {fmtNumber(c.inputTokens + c.cacheReadTokens + c.cacheWriteTokens)} / {fmtNumber(c.outputTokens)}
                  </td>
                  <td class="num">{fmtNumber(c.durationMs / 1000, 1)}</td>
                  <td class="num">{fmtUsd(c.costUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </Layout>
  );
}

function DailyCost(p: { days: Report["days"]; cap: number }) {
  return (
    <BarChart
      label="Claude cost per day for 30 days"
      bars={p.days.map((d, i) => ({
        name: shortDay(d.day),
        value: d.usd,
        tick: (p.days.length - 1 - i) % 7 === 0,
      }))}
      format={fmtUsd}
      short={(n) => fmtNumber(n, n > 0 && n < 0.01 ? 4 : 2)}
      axis={(n, max) => fmtNumber(n, max < 0.05 ? 3 : 2)}
      columns={["Day", "Cost"]}
      caption={`US$ per day, São Paulo time. The daily cap is ${fmtUsd(p.cap)}.`}
    />
  );
}
