import type { usageReport } from "../services/usage.ts";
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
const shortDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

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

const W = 900;
const H = 200;
const M = { top: 20, right: 8, bottom: 24, left: 56 };

/** Round up to 1, 2 or 5 times a power of ten, so the axis has clean numbers. */
function niceMax(v: number): number {
  const p = 10 ** Math.floor(Math.log10(v));
  return ([1, 2, 5, 10].find((m) => v <= m * p * 1.0001) ?? 10) * p;
}

/** Bars drawn on the server. Hover shows the day's value; the table below holds every number. */
export function DailyCost(p: { days: Report["days"]; cap: number }) {
  const top = Math.max(...p.days.map((d) => d.usd));
  const max = niceMax(top);
  const inner = { w: W - M.left - M.right, h: H - M.top - M.bottom };
  const slot = inner.w / p.days.length;
  const bar = Math.min(18, slot - 4);
  const y = (v: number) => M.top + inner.h * (1 - v / max);
  const peak = p.days.findIndex((d) => d.usd === top);
  return (
    <figure class="chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Claude cost per day for 30 days, highest ${fmtUsd(top)}`}>
        {[0, max / 2, max].map((v) => (
          <>
            <line class="grid-line" x1={M.left} x2={W - M.right} y1={y(v)} y2={y(v)} />
            <text class="axis" x={M.left - 8} y={y(v) + 4} text-anchor="end">
              {fmtNumber(v, max < 0.05 ? 3 : 2)}
            </text>
          </>
        ))}
        {p.days.map((d, i) => {
          const x = M.left + i * slot + (slot - bar) / 2;
          const h = Math.max(d.usd > 0 ? 1.5 : 0, inner.h * (d.usd / max));
          const base = M.top + inner.h;
          const r = Math.min(4, h);
          return (
            <g class="bar">
              <title>
                {shortDay(d.day)}: {fmtUsd(d.usd)}
              </title>
              <rect class="hit" x={M.left + i * slot} y={M.top} width={slot} height={inner.h} />
              {h > 0 && (
                <path
                  d={`M${x},${base} v${-(h - r)} q0,${-r} ${r},${-r} h${bar - 2 * r} q${r},0 ${r},${r} v${h - r} z`}
                />
              )}
              {i === peak && (
                <text class="value" x={x + bar / 2} y={base - h - 6} text-anchor="middle">
                  {fmtNumber(d.usd, d.usd < 0.01 ? 4 : 2)}
                </text>
              )}
              {(p.days.length - 1 - i) % 7 === 0 && (
                <text class="axis" x={x + bar / 2} y={H - 6} text-anchor="middle">
                  {shortDay(d.day)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <figcaption class="small muted">US$ per day, São Paulo time. The daily cap is {fmtUsd(p.cap)}.</figcaption>
      <details>
        <summary>Show as a table</summary>
        <table>
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col" class="num">
                Cost
              </th>
            </tr>
          </thead>
          <tbody>
            {[...p.days].reverse().map((d) => (
              <tr>
                <td>{shortDay(d.day)}</td>
                <td class="num">{fmtUsd(d.usd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}
