import type { Progress } from "@wbz/core";
import { SMALL_SAMPLE } from "../services/metrics.ts";
import type { Overview, Trend } from "../services/overview.ts";
import { niceMax, shortDay } from "./charts.tsx";
import { fmtNumber } from "./layout.tsx";
import { LevelCard } from "./progress.tsx";
import { EmptyState } from "./ui.tsx";

const pct = (n: number, digits = 0) => `${fmtNumber(n * 100, digits)}%`;
const points = (xy: [number, number][]) => xy.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");

/** The top of Today: four numbers, the activity, reply rate by niche, the funnel and the week's goal. */
export function OverviewCharts(p: { report: Overview; progress: Progress | null }) {
  const r = p.report;
  const replyRate = r.replyRate.before === null ? null : (r.replyRate.value - r.replyRate.before) * 100;
  return (
    <>
      <div class="kpis">
        <Kpi n={1} title="Leads contacted" href="/outbox?status=sent" trend={r.contacted} days={r.days} />
        <Kpi
          n={2}
          title="Reply rate"
          href="/metrics"
          trend={r.replyRate}
          days={r.days}
          value={r.contacted.value ? pct(r.replyRate.value, 1) : "–"}
          change={r.contacted.value && replyRate !== null ? { by: replyRate, unit: " pts" } : null}
        />
        <Kpi n={3} title="Leads qualified" href="/leads?stage=qualified" trend={r.qualified} days={r.days} />
        <Kpi n={4} title="Calls booked" href="/calls" trend={r.calls} days={r.days} />
      </div>
      <div class="bento">
        {r.started ? (
          <>
            <Activity days={r.activity} />
            <Niches rows={r.byNiche} />
            <Funnel leads={r.funnel} days={r.days} />
          </>
        ) : (
          <div class="span-2">
            <EmptyState>The charts start with the first message you send.</EmptyState>
          </div>
        )}
        {p.progress && <Goal progress={p.progress} />}
      </div>
    </>
  );
}

function Kpi(p: {
  n: number;
  title: string;
  href: string;
  trend: Trend;
  days: number;
  value?: string;
  change?: { by: number; unit: string } | null;
}) {
  const { value, before } = p.trend;
  const change = p.change === undefined ? (before ? { by: (value / before - 1) * 100, unit: "%" } : null) : p.change;
  const dir = !change || Math.abs(change.by) < 0.05 ? "same" : change.by > 0 ? "up" : "down";
  return (
    <a class={`kpi c${p.n}`} href={p.href}>
      <span class="kpi-title">{p.title}</span>
      <span class="kpi-go" aria-hidden="true">
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path d="M4.5 11.5 11.5 4.5M5.5 4.5h6v6" />
        </svg>
      </span>
      <span class="kpi-n">{p.value ?? fmtNumber(value)}</span>
      <span class={`delta ${dir}`}>
        {change ? (
          <>
            <span aria-hidden="true">{{ up: "↑", down: "↓", same: "=" }[dir]}</span>
            <span class="sr-only">{{ up: "up", down: "down", same: "no change" }[dir]}</span>{" "}
            {dir !== "same" && `${fmtNumber(Math.abs(change.by), 1)}${change.unit} `}
          </>
        ) : null}
        <span class="muted">{change ? `vs prev. ${p.days} days` : `last ${p.days} days`}</span>
      </span>
      <Spark values={p.trend.spark} id={`spark${p.n}`} />
    </a>
  );
}

function Spark(p: { values: number[]; id: string }) {
  const max = Math.max(...p.values) || 1;
  const xy = p.values.map((v, i): [number, number] => [3 + (i * 78) / (p.values.length - 1), 35 - (v / max) * 29]);
  const last = xy.at(-1) as [number, number];
  return (
    <svg class="spark" viewBox="0 0 84 38" width="84" height="38" aria-hidden="true">
      <defs>
        <linearGradient id={p.id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="currentColor" stop-opacity=".45" />
          <stop offset="1" stop-color="currentColor" stop-opacity="0" />
        </linearGradient>
      </defs>
      <polygon points={`3,38 ${points(xy)} 81,38`} fill={`url(#${p.id})`} />
      <polyline points={points(xy)} />
      <circle cx={last[0]} cy={last[1]} r="2.5" />
    </svg>
  );
}

const W = 760;
const H = 270;
const M = { top: 16, right: 16, bottom: 30, left: 36 };

/** Two lines with the space between them hatched. Hover a day for its numbers; the table has all of them. */
function Activity(p: { days: Overview["activity"] }) {
  const most = Math.max(1, ...p.days.flatMap((d) => [d.sent, d.replies]));
  const unit = Math.max(1, Math.ceil(niceMax(most / 4)));
  const ticks = Array.from({ length: Math.ceil(most / unit) + 1 }, (_, i) => i * unit);
  const top = ticks.at(-1) as number;
  const inner = { w: W - M.left - M.right, h: H - M.top - M.bottom };
  const step = inner.w / (p.days.length - 1);
  const x = (i: number) => M.left + i * step;
  const y = (v: number) => M.top + inner.h * (1 - v / top);
  const sent = p.days.map((d, i): [number, number] => [x(i), y(d.sent)]);
  const replies = p.days.map((d, i): [number, number] => [x(i), y(d.replies)]);
  const every = Math.ceil(p.days.length / 7);
  const name = (iso: string) => {
    const weekday = new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
    return `${weekday} ${shortDay(iso)}`;
  };
  const total = (k: "sent" | "replies") => p.days.reduce((n, d) => n + d[k], 0);
  return (
    <section class="card span-2">
      <div class="card-head">
        <h2>Outreach activity</h2>
        <span class="legend">
          <span class="key k3">Messages sent</span>
          <span class="key k2 dashed">Replies</span>
        </span>
      </div>
      <div class="scroll-x latest">
        <svg
          class="activity"
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={`Outreach activity: ${total("sent")} messages sent and ${total("replies")} replies in ${p.days.length} days`}
        >
          <defs>
            <pattern id="hatch" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1="0" y1="0" x2="0" y2="5" />
            </pattern>
          </defs>
          {ticks.map((v) => (
            <>
              <line class="grid-line" x1={M.left} x2={W - M.right} y1={y(v)} y2={y(v)} />
              <text class="axis" x={M.left - 10} y={y(v) + 4} text-anchor="end">
                {v}
              </text>
            </>
          ))}
          <polygon points={`${points(sent)} ${points([...replies].reverse())}`} fill="url(#hatch)" />
          <polyline class="sent" points={points(sent)} />
          <polyline class="replies" points={points(replies)} />
          {p.days.map((d, i) => {
            const label = (p.days.length - 1 - i) % every === 0;
            const tip = Math.min(Math.max(x(i) - 62, M.left), W - M.right - 124);
            const tipY = y(Math.max(d.sent, d.replies)) > M.top + 76 ? M.top : H - M.bottom - 64;
            return (
              <>
                {label && (
                  <text
                    class="axis"
                    x={x(i)}
                    y={H - 8}
                    text-anchor={i === p.days.length - 1 ? "end" : i === 0 ? "start" : "middle"}
                  >
                    {p.days.length <= 7 ? name(d.day) : shortDay(d.day)}
                  </text>
                )}
                <g class="day">
                  <rect class="hit" x={x(i) - step / 2} y={M.top} width={step} height={inner.h} />
                  <g class="tip">
                    <line x1={x(i)} x2={x(i)} y1={M.top} y2={H - M.bottom} />
                    <circle class="k3" cx={x(i)} cy={y(d.sent)} r="5" />
                    <circle class="k2" cx={x(i)} cy={y(d.replies)} r="5" />
                    <rect class="box" x={tip} y={tipY} width="124" height="64" rx="10" />
                    <text class="strong" x={tip + 12} y={tipY + 19}>
                      {name(d.day)}
                    </text>
                    <text x={tip + 12} y={tipY + 37}>
                      Sent: {d.sent}
                    </text>
                    <text x={tip + 12} y={tipY + 53}>
                      Replies: {d.replies}
                    </text>
                  </g>
                </g>
              </>
            );
          })}
        </svg>
      </div>
      <details class="small">
        <summary>Show as a table</summary>
        <table>
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col" class="num">
                Sent
              </th>
              <th scope="col" class="num">
                Replies
              </th>
            </tr>
          </thead>
          <tbody>
            {p.days
              .filter((d) => d.sent || d.replies)
              .reverse()
              .map((d) => (
                <tr>
                  <td>{name(d.day)}</td>
                  <td class="num">{d.sent}</td>
                  <td class="num">{d.replies}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </details>
    </section>
  );
}

function Niches(p: { rows: Overview["byNiche"] }) {
  return (
    <section class="card">
      <div class="card-head">
        <h2>Reply rate by niche</h2>
        <a class="chip" href="/metrics">
          All
        </a>
      </div>
      {p.rows.length === 0 && <p class="muted">No lead contacted in this period.</p>}
      <ul class="bars">
        {p.rows.map((r, i) => (
          <li class={`c${i + 1}`}>
            <span>{r.key}</span>
            <span class="small muted">
              {r.sent < SMALL_SAMPLE && "only "}
              {r.sent} lead{r.sent === 1 ? "" : "s"}
            </span>
            <progress max={r.sent} value={r.replied} aria-label={`Reply rate, ${r.key}`} />
            <strong>{pct(r.replied / r.sent)}</strong>
          </li>
        ))}
      </ul>
    </section>
  );
}

const STAGES = ["Contacted", "Replied", "Qualified", "Call booked"];

function Funnel(p: { leads: number[]; days: number }) {
  const first = p.leads[0] ?? 0;
  const col = 190;
  return (
    <section class="card span-2">
      <div class="card-head">
        <h2>Outreach funnel</h2>
        <span class="small muted">Leads first contacted in the last {p.days} days</span>
      </div>
      <div class="scroll-x">
        <svg
          class="funnel"
          viewBox="0 0 744 250"
          role="img"
          aria-label={STAGES.map((s, i) => `${s}: ${p.leads[i]}`).join(", ")}
        >
          {STAGES.map((s, i) => {
            const n = p.leads[i] ?? 0;
            const h = first ? Math.max(n ? 4 : 1, (n / first) * 185) : 1;
            const x = i * col;
            return (
              <g class={`c${i + 1}`}>
                <line class="grid-line" x1={x + 0.5} x2={x + 0.5} y1="4" y2="246" />
                <rect x={x} y={246 - h} width={col - 16} height={h} rx={Math.min(4, h / 2)} />
                <text class="n" x={x + 10} y={246 - h - 26}>
                  {fmtNumber(n)}
                </text>
                <text x={x + 10} y={246 - h - 9}>
                  {s}
                  {i > 0 && first > 0 && ` · ${pct(n / first)}`}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </section>
  );
}

const TICKS = 41;

/** The week's points against the goal, as a half circle of ticks. */
function Goal(p: { progress: Progress }) {
  const { week } = p.progress;
  const share = week.points / week.goal;
  return (
    <section class="card">
      <div class="card-head">
        <h2>This week's goal</h2>
        <a class="chip" href="/progress">
          Progress
        </a>
      </div>
      <svg
        class="gauge"
        viewBox="0 0 260 142"
        role="img"
        aria-label={`${week.points} of ${week.goal} points this week`}
      >
        {Array.from({ length: TICKS }, (_, i) => {
          const a = Math.PI * (1 - i / (TICKS - 1));
          const at = (r: number) => [130 + r * Math.cos(a), 132 - r * Math.sin(a)].map((v) => v.toFixed(1));
          const [x1, y1] = at(92);
          const [x2, y2] = at(122);
          const on = share > 0 && i / (TICKS - 1) <= share;
          // Teal to lime, from the first tick to the last.
          const color = on ? `hsl(${Math.round(176 - (i / (TICKS - 1)) * 96)} 62% 47%)` : undefined;
          return <line class={on ? undefined : "off"} x1={x1} y1={y1} x2={x2} y2={y2} stroke={color} />;
        })}
        <text class="n" x="130" y="108" text-anchor="middle">
          {pct(share)}
        </text>
        <text x="130" y="130" text-anchor="middle">
          {week.points} of {week.goal} points
        </text>
      </svg>
      <LevelCard progress={p.progress} />
    </section>
  );
}
