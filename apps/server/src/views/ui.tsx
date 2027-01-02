import type { Child } from "hono/jsx";

/** Shared pieces of the app shell v2: page header, filter bar, empty state, keyset pager, badges. */

export function PageHeader(props: { title: string; count?: number | undefined; actions?: Child }) {
  return (
    <div class="page-header">
      <h1>
        {props.title}
        {props.count != null && <span class="muted"> ({props.count})</span>}
      </h1>
      {props.actions && <div class="actions">{props.actions}</div>}
    </div>
  );
}

export interface SelectFilter {
  name: string;
  label: string;
  /** Text of the empty option. */
  any?: string;
  values: readonly (string | [value: string, label: string])[];
}

/** GET form; filters live in the query string so a view can be bookmarked. `data-autosubmit` submits on change (app.js). */
export function FilterBar(props: {
  action: string;
  filters: Record<string, string>;
  selects: SelectFilter[];
  search?: { placeholder: string };
}) {
  return (
    <form class="filters" method="get" action={props.action} data-autosubmit>
      {props.search && (
        <label>
          Search
          <input type="search" name="q" value={props.filters.q ?? ""} placeholder={props.search.placeholder} />
        </label>
      )}
      {props.selects.map((s) => (
        <label>
          {s.label}
          <select name={s.name}>
            <option value="">{s.any ?? "all"}</option>
            {s.values.map((v) => {
              const [value, label] = Array.isArray(v) ? v : [v, v];
              return (
                <option value={value} selected={props.filters[s.name] === value}>
                  {label}
                </option>
              );
            })}
          </select>
        </label>
      ))}
      <button type="submit">Filter</button>
      <a href={props.action}>Clear</a>
    </form>
  );
}

export function EmptyState(props: { children: Child }) {
  return <div class="empty">{props.children}</div>;
}

/** Cursor = "<number>.<uuid>" of the last row (epoch ms, or a priority): no PII, stable under inserts. */
export function encodeCursor(n: number, id: string) {
  return `${n}.${id}`;
}

export function decodeCursor(raw: string | undefined): { n: number; id: string } | undefined {
  const m = raw ? /^(-?\d{1,15})\.([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(raw) : null;
  return m ? { n: Number(m[1]), id: m[2] as string } : undefined;
}

/** The same cursor for lists ordered by time. */
export function decodeTimeCursor(raw: string | undefined): { t: Date; id: string } | undefined {
  const c = decodeCursor(raw);
  return c ? { t: new Date(c.n), id: c.id } : undefined;
}

export function KeysetPager(props: {
  action: string;
  filters: Record<string, string>;
  next: string | null;
  isFirst: boolean;
}) {
  const params = (extra: Record<string, string>) => new URLSearchParams({ ...props.filters, ...extra }).toString();
  return (
    <nav class="pager" aria-label="Pagination">
      {!props.isFirst && <a href={`${props.action}?${params({})}`}>« First page</a>}
      {props.next && <a href={`${props.action}?${params({ after: props.next })}`}>Next page »</a>}
    </nav>
  );
}

export function Badge(props: { kind?: string; children: Child }) {
  return <span class={`badge ${props.kind ?? ""}`}>{props.children}</span>;
}

/** Used vs cap as a bar (inline SVG would need a style attr; a <meter> is native and accessible). */
export function Meter(p: { used: number; cap: number; label: string; format?: (n: number) => string }) {
  const f = p.format ?? String;
  return (
    <span class="meter">
      <meter min={0} max={p.cap || 1} value={p.used} high={p.cap * 0.8} optimum={0} aria-label={p.label} /> {f(p.used)}{" "}
      / {f(p.cap)}
    </span>
  );
}

/** Problems that keep something from running, with what to do about them. */
export function Blockers(p: { title: string; items: string[] }) {
  if (!p.items.length) return null;
  return (
    <div class="flash error" role="alert">
      <strong>{p.title}</strong>
      <ul>
        {p.items.map((b) => (
          <li>{b}</li>
        ))}
      </ul>
    </div>
  );
}

export const TierBadge = (p: { tier: string | null }) =>
  p.tier ? <Badge kind={`tier-${p.tier}`}>{p.tier}</Badge> : <span class="muted">—</span>;

/** Keeps the raw name, so it matches the filters and the history. */
export const StageBadge = (p: { stage: string }) => <Badge kind={`stage stage-${p.stage}`}>{p.stage}</Badge>;

/** Initials on a color that stays the same for the same name. */
export function Avatar(p: { name: string }) {
  const words = p.name.split(/\s+/).filter((w) => /^[\p{L}\d]/u.test(w) && w.length > 2);
  const initials = (words.length ? words : [p.name]).slice(0, 2).map((w) => [...w][0]?.toUpperCase());
  const hash = [...p.name].reduce((n, ch) => (n * 31 + (ch.codePointAt(0) ?? 0)) % 9973, 0);
  return (
    <span class={`avatar c${(hash % 5) + 1}`} aria-hidden="true">
      {initials}
    </span>
  );
}
