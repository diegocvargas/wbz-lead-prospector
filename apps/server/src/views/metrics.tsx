import { METRIC_RANGES, type MetricRange, type MetricsReport, type Rate, SMALL_SAMPLE } from "../services/metrics.ts";
import { CHANNEL_LABEL } from "./approvals.tsx";
import { BarChart, shortDay } from "./charts.tsx";
import { fmtNumber, fmtUsd, Layout } from "./layout.tsx";
import { EmptyState, FilterBar, PageHeader } from "./ui.tsx";

const RANGE_LABEL: Record<MetricRange, string> = {
  "30": "last 30 days",
  "90": "last 90 days",
  "180": "last 180 days",
  all: "since the start",
};
const STEP_LABEL: Record<string, string> = { "0": "First message", "1": "Follow-up 1", "2": "Follow-up 2" };
const FUNNEL_LABEL: Record<string, string> = {
  contacted: "Contacted",
  replied: "Replied",
  qualified: "Qualified",
  call_booked: "Call booked",
  proposal_sent: "Proposal sent",
  won: "Won",
};
const pct = (part: number, whole: number) => (whole ? `${fmtNumber((part / whole) * 100)}%` : "");

export function MetricsPage(p: { report: MetricsReport }) {
  const r = p.report;
  const contacted = r.funnel[0]?.leads ?? 0;
  const replied = r.funnel[1]?.leads ?? 0;
  const callsBooked = r.weeks.reduce((n, w) => n + w.calls, 0);
  return (
    <Layout title="Metrics" active="/metrics">
      <PageHeader title="Metrics" />
      <FilterBar
        action="/metrics"
        filters={{ range: r.range }}
        selects={[
          {
            name: "range",
            label: "Period",
            any: RANGE_LABEL["90"],
            values: (Object.keys(METRIC_RANGES) as MetricRange[])
              .filter((k) => k !== "90")
              .map((k): [string, string] => [k, RANGE_LABEL[k]]),
          },
        ]}
      />
      <div class="tiles">
        <Tile title="Reply rate" value={pct(replied, contacted) || "–"} note={`${replied} of ${contacted} leads`} />
        <Tile
          title="Cost per qualified lead"
          value={r.costPerQualified == null ? "–" : fmtUsd(r.costPerQualified)}
          note={`${r.qualified} qualified, ${fmtUsd(r.cost.total)} spent`}
        />
        <Tile title="Calls booked" value={String(callsBooked)} note="Cancelled ones left out" />
        <Tile
          title="Bounced"
          value={pct(r.bounced, r.messages) || "–"}
          note={`${r.bounced} of ${r.messages} messages. Keep it under 2%`}
        />
        <Tile
          title="Asked to stop"
          value={pct(r.optedOut, contacted) || "–"}
          note={`${r.optedOut} of ${contacted} leads`}
        />
      </div>

      {contacted === 0 ? (
        <EmptyState>
          No lead got a first message in this period. The numbers start with the first one you send.
        </EmptyState>
      ) : (
        <>
          <h2>How far they got</h2>
          <p class="small muted">
            Leads whose first message went out in the period, with everything that happened since.
          </p>
          <table>
            <thead>
              <tr>
                <th scope="col">Stage reached</th>
                <th scope="col" class="num">
                  Leads
                </th>
                <th scope="col">Of those contacted</th>
              </tr>
            </thead>
            <tbody>
              {r.funnel.map((f) => (
                <tr>
                  <td>{FUNNEL_LABEL[f.stage]}</td>
                  <td class="num">{f.leads}</td>
                  <td>
                    <RateBar part={f.leads} whole={contacted} label={`${FUNNEL_LABEL[f.stage]}, share of contacted`} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <h2>Reply rate</h2>
          <p class="small muted">
            A reply counts for the last message the lead had received. Rows marked “few” have under {SMALL_SAMPLE} and
            can change a lot with one more answer.
          </p>
          <div class="grid wide">
            <RateTable title="Niche" unit="Leads" rows={r.byNiche} />
            <RateTable
              title="Channel"
              unit="Messages"
              rows={r.byChannel}
              label={(k) => CHANNEL_LABEL[k as never] ?? k}
            />
            <RateTable title="Version" unit="Messages" rows={r.byVariant} />
            <RateTable
              title="Message"
              unit="Messages"
              rows={r.byStep}
              label={(k) => STEP_LABEL[k] ?? `Follow-up ${k}`}
            />
          </div>
        </>
      )}

      <h2>Calls booked per week</h2>
      {callsBooked > 0 ? (
        <BarChart
          label="Calls booked per week"
          bars={r.weeks.map((w, i) => ({
            name: shortDay(w.week),
            value: w.calls,
            tick: r.weeks.length < 14 || (r.weeks.length - 1 - i) % 4 === 0,
          }))}
          format={String}
          short={String}
          axis={String}
          whole
          columns={["Week of", "Calls"]}
          caption={`Last ${r.weeks.length} weeks, from Monday, by the day the call was booked.`}
        />
      ) : (
        <EmptyState>No calls booked in this period.</EmptyState>
      )}

      {r.perCampaign.length > 0 && (
        <>
          <h2>Campaigns</h2>
          <table>
            <thead>
              <tr>
                <th scope="col">Campaign</th>
                <th scope="col" class="num">
                  Contacted
                </th>
                <th scope="col" class="num">
                  Replied
                </th>
                <th scope="col" class="num">
                  Qualified
                </th>
                <th scope="col" class="num">
                  Spent
                </th>
                <th scope="col" class="num">
                  Per qualified lead
                </th>
              </tr>
            </thead>
            <tbody>
              {r.perCampaign.map((c) => (
                <tr>
                  <td>
                    <a href={`/campaigns/${c.id}`}>{c.name}</a>
                  </td>
                  <td class="num">{c.contacted}</td>
                  <td class="num">
                    {c.replied} <span class="muted">{pct(c.replied, c.contacted)}</span>
                  </td>
                  <td class="num">{c.qualified}</td>
                  <td class="num">{fmtUsd(c.usd)}</td>
                  <td class="num">{c.qualified ? fmtUsd(c.usd / c.qualified) : "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      <p class="small muted">
        Spent in the period: Claude {fmtUsd(r.cost.claude)}, Google Places {fmtUsd(r.cost.places)}, WhatsApp messages{" "}
        {fmtUsd(r.cost.whatsapp)}. List prices. Claude calls for leads outside a campaign and the assistant are in the
        total, not in a campaign. Details in <a href="/usage">Usage and costs</a>.
      </p>
    </Layout>
  );
}

const Tile = (p: { title: string; value: string; note: string }) => (
  <div class="tile">
    <span class="small muted">{p.title}</span>
    <strong class="tile-n">{p.value}</strong>
    <span class="small muted">{p.note}</span>
  </div>
);

/** A share as a bar and a number. No good or bad colors: there is no target to compare with. */
const RateBar = (p: { part: number; whole: number; label: string }) => (
  <span class="meter">
    <progress max={p.whole || 1} value={p.part} aria-label={p.label} /> {pct(p.part, p.whole)}
  </span>
);

function RateTable(p: { title: string; unit: string; rows: Rate[]; label?: (key: string) => string }) {
  const name = p.label ?? String;
  return (
    <table>
      <thead>
        <tr>
          <th scope="col">{p.title}</th>
          <th scope="col" class="num">
            {p.unit}
          </th>
          <th scope="col" class="num">
            Replied
          </th>
          <th scope="col">Rate</th>
        </tr>
      </thead>
      <tbody>
        {p.rows.slice(0, 15).map((r) => (
          <tr>
            <td>{name(r.key)}</td>
            <td class="num">{r.sent}</td>
            <td class="num">{r.replied}</td>
            <td>
              <RateBar part={r.replied} whole={r.sent} label={`Reply rate, ${name(r.key)}`} />
              {r.sent < SMALL_SAMPLE && <span class="small muted"> few</span>}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
