export const shortDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

const W = 900;
const H = 200;
const M = { top: 20, right: 8, bottom: 24, left: 56 };

/** Round up to 1, 2 or 5 times a power of ten, so the axis has clean numbers. */
export function niceMax(v: number): number {
  const p = 10 ** Math.floor(Math.log10(v));
  return ([1, 2, 5, 10].find((m) => v <= m * p * 1.0001) ?? 10) * p;
}

/** Bars drawn on the server. Hover shows one value; the table below holds every number. */
export function BarChart(p: {
  label: string;
  bars: { name: string; value: number; tick: boolean }[];
  format: (n: number) => string;
  /** The number over the tallest bar. */
  short: (n: number) => string;
  axis: (n: number, max: number) => string;
  /** Counts have no half: the axis then starts at 2. */
  whole?: boolean;
  columns: [name: string, value: string];
  caption: string;
}) {
  const top = Math.max(...p.bars.map((b) => b.value));
  const max = Math.max(niceMax(top || 1), p.whole ? 2 : 0);
  const steps = p.whole && max % 2 ? [0, max] : [0, max / 2, max];
  const inner = { w: W - M.left - M.right, h: H - M.top - M.bottom };
  const slot = inner.w / p.bars.length;
  const bar = Math.min(18, slot - 4);
  const y = (v: number) => M.top + inner.h * (1 - v / max);
  const peak = p.bars.findIndex((b) => b.value === top);
  return (
    <figure class="chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${p.label}, highest ${p.format(top)}`}>
        {steps.map((v) => (
          <>
            <line class="grid-line" x1={M.left} x2={W - M.right} y1={y(v)} y2={y(v)} />
            <text class="axis" x={M.left - 8} y={y(v) + 4} text-anchor="end">
              {p.axis(v, max)}
            </text>
          </>
        ))}
        {p.bars.map((b, i) => {
          const x = M.left + i * slot + (slot - bar) / 2;
          const h = Math.max(b.value > 0 ? 1.5 : 0, inner.h * (b.value / max));
          const base = M.top + inner.h;
          const r = Math.min(4, h);
          return (
            <g class="bar">
              <title>
                {b.name}: {p.format(b.value)}
              </title>
              <rect class="hit" x={M.left + i * slot} y={M.top} width={slot} height={inner.h} />
              {h > 0 && (
                <path
                  d={`M${x},${base} v${-(h - r)} q0,${-r} ${r},${-r} h${bar - 2 * r} q${r},0 ${r},${r} v${h - r} z`}
                />
              )}
              {i === peak && top > 0 && (
                <text class="value" x={x + bar / 2} y={base - h - 6} text-anchor="middle">
                  {p.short(b.value)}
                </text>
              )}
              {b.tick && (
                <text class="axis" x={x + bar / 2} y={H - 6} text-anchor="middle">
                  {b.name}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <figcaption class="small muted">{p.caption}</figcaption>
      <details>
        <summary>Show as a table</summary>
        <table>
          <thead>
            <tr>
              <th scope="col">{p.columns[0]}</th>
              <th scope="col" class="num">
                {p.columns[1]}
              </th>
            </tr>
          </thead>
          <tbody>
            {[...p.bars].reverse().map((b) => (
              <tr>
                <td>{b.name}</td>
                <td class="num">{p.format(b.value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}
