export const CSS = `
:root { --fg:#1d1d1f; --muted:#6b6b70; --line:#e3e3e6; --bg:#fafafa; --accent:#0b5cad; --ok:#0f7a3a; --err:#b42318; }
* { box-sizing: border-box; }
body { margin:0; font:14px/1.45 system-ui, -apple-system, Segoe UI, sans-serif; color:var(--fg); background:var(--bg); }
body { display:grid; grid-template-columns:200px 1fr; min-height:100vh; }
.sidebar { background:#fff; border-right:1px solid var(--line); padding:16px 12px; }
.brand { display:block; font-weight:700; color:var(--fg); text-decoration:none; margin:0 8px 16px; }
.nav-group { margin-bottom:16px; display:flex; flex-direction:column; }
.nav-title { font-size:11px; text-transform:uppercase; letter-spacing:.05em; color:var(--muted); margin:0 8px 4px; }
.nav-group a { color:var(--fg); text-decoration:none; padding:4px 8px; border-radius:6px; }
.nav-group a:hover { background:var(--bg); }
.nav-group a[aria-current=page] { background:#eef2f7; font-weight:600; }
main { padding:24px; max-width:1200px; min-width:0; }
@media (max-width: 760px) { body { grid-template-columns:1fr; } .sidebar { border-right:0; border-bottom:1px solid var(--line); } .nav-group { flex-direction:row; flex-wrap:wrap; gap:4px; } }
.skip { position:absolute; left:-9999px; } .skip:focus { left:8px; top:8px; background:#fff; padding:8px; z-index:10; }
.sr-only { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0 0 0 0); white-space:nowrap; }
:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
.page-header { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; margin-bottom:12px; }
.page-header h1 { margin:0; } .actions { display:flex; gap:8px; }
a.button { display:inline-block; padding:6px 12px; border-radius:6px; background:var(--accent); color:#fff; text-decoration:none; border:1px solid var(--accent); }
a.button.secondary { background:#fff; color:var(--fg); border-color:var(--line); }
button:disabled { opacity:.5; cursor:not-allowed; }
.empty { background:#fff; border:1px dashed var(--line); border-radius:8px; padding:24px; text-align:center; color:var(--muted); }
.tabs { display:flex; gap:4px; border-bottom:1px solid var(--line); margin-bottom:16px; }
.tabs a { padding:8px 12px; color:var(--muted); text-decoration:none; border-bottom:2px solid transparent; }
.tabs a[aria-current=page] { color:var(--fg); border-bottom-color:var(--accent); font-weight:600; }
ul.findings { list-style:none; padding:0; margin:0 0 16px; background:#fff; border:1px solid var(--line); border-radius:8px; }
ul.findings li { padding:8px 12px; border-bottom:1px solid var(--line); } ul.findings li:last-child { border-bottom:0; }
.badge.sev-high, .badge.dead, .badge.failed, .badge.stopped_budget, .badge.skipped_budget { background:#fdecea; color:var(--err); }
.badge.sev-medium, .badge.running, .badge.pending { background:#fff4e5; }
.badge.sev-low { background:#eef2f7; }
.badge.succeeded, .badge.done, .badge.ok { background:#e8f5ec; color:var(--ok); }
details.raw { margin-top:16px; } pre { background:#fff; border:1px solid var(--line); border-radius:8px; padding:12px; overflow:auto; font-size:12px; max-height:480px; }
.meter meter { width:90px; vertical-align:middle; }
code { font-family:ui-monospace, monospace; font-size:12px; }
h1 { font-size:20px; margin:0 0 16px; } h2 { font-size:16px; margin:24px 0 8px; }
table { width:100%; border-collapse:collapse; background:#fff; border:1px solid var(--line); }
th, td { text-align:left; padding:6px 10px; border-bottom:1px solid var(--line); vertical-align:top; }
th { font-weight:600; color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:.03em; }
a { color:var(--accent); }
form.inline { display:inline; }
.filters { display:flex; gap:8px; flex-wrap:wrap; margin-bottom:12px; align-items:end; }
label { display:flex; flex-direction:column; gap:2px; font-size:12px; color:var(--muted); }
input, select, textarea, button { font:inherit; padding:6px 8px; border:1px solid var(--line); border-radius:6px; background:#fff; color:var(--fg); }
textarea { width:100%; min-height:160px; font-family:ui-monospace, monospace; }
button { background:var(--accent); color:#fff; border-color:var(--accent); cursor:pointer; }
button.secondary { background:#fff; color:var(--fg); border-color:var(--line); }
button.danger { background:var(--err); border-color:var(--err); }
.grid { margin-bottom:12px; display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:12px; }
.card { background:#fff; border:1px solid var(--line); border-radius:8px; padding:12px 16px; }
.card h2 { margin-top:0; }
.muted { color:var(--muted); } .small { font-size:12px; }
.flash { padding:8px 12px; border-radius:6px; margin:0 0 12px; } .flash.ok { background:#e8f5ec; color:var(--ok); } .flash.error { background:#fdecea; color:var(--err); }
.badge { display:inline-block; padding:1px 8px; border-radius:999px; background:#eef2f7; font-size:12px; }
.badge.created { background:#e8f5ec; } .badge.merged { background:#eef2f7; } .badge.review { background:#fff4e5; } .badge.suppressed, .badge.invalid { background:#fdecea; }
label.check { flex-direction:row; gap:6px; align-items:center; color:var(--fg); font-size:14px; margin:6px 0; }
textarea.short { min-height:80px; font-family:inherit; }
dl { display:grid; grid-template-columns:max-content minmax(0,1fr); gap:4px 16px; margin:0; } dt { color:var(--muted); } dd { min-width:0; overflow-wrap:anywhere; }
.pager { display:flex; gap:12px; margin-top:12px; align-items:center; }
h3 { font-size:14px; margin:0 0 8px; }
kbd { font:11px ui-monospace, monospace; border:1px solid currentColor; border-radius:4px; padding:0 4px; opacity:.7; margin-left:4px; }
.num { text-align:right; font-variant-numeric:tabular-nums; } .nowrap { white-space:nowrap; }
.flash ul { margin:4px 0 0; padding-left:20px; }
ul.plain { list-style:none; padding:0; margin:0 0 8px; } ul.plain li { padding:4px 0; }
pre.wrap { white-space:pre-wrap; overflow-wrap:anywhere; font:inherit; background:var(--bg); }
.review, .lead-body { display:grid; grid-template-columns:minmax(0,1fr) 300px; gap:16px; align-items:start; }
@media (max-width: 1000px) { .review, .lead-body { grid-template-columns:minmax(0,1fr); } }
.review .actions { margin:12px 0; } .review-head .tabs { margin-top:8px; }
textarea.message { font-family:inherit; font-size:15px; line-height:1.5; min-height:240px; } textarea.message.short { min-height:120px; }
.review label input[name=subject] { font-size:15px; } .review form > label { margin-bottom:8px; }
.footer-preview pre { white-space:pre-wrap; margin:0; background:var(--bg); color:var(--muted); font-family:inherit; }
ul.issues { list-style:none; padding:8px 12px; margin:0 0 12px; border-radius:6px; background:#fff4e5; } ul.issues li.error { color:var(--err); }
.row-actions { white-space:nowrap; } .row-actions form { margin-right:4px; }
.badge.tier-A { background:#0f7a3a; color:#fff; font-weight:600; } .badge.tier-B { background:#dcebfa; } .badge.tier-C { background:#eee; color:var(--muted); }
.badge.sent, .badge.approved { background:#e8f5ec; color:var(--ok); } .badge.queued, .badge.sending { background:#fff4e5; }
.badge.bounced, .badge.blocked, .badge.rejected { background:#fdecea; color:var(--err); } .badge.cancelled, .badge.superseded { background:#eee; color:var(--muted); }
.tiles { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:12px; margin-bottom:12px; }
.tile { background:#fff; border:1px solid var(--line); border-radius:8px; padding:12px 16px; color:var(--fg); text-decoration:none; } .tile:hover { border-color:var(--accent); }
.tile-n { display:block; font-size:26px; font-weight:600; margin:0; }
.draft { margin-bottom:12px; }
.chat { list-style:none; padding:0; margin:0 0 16px; } .chat li { padding:12px 16px; border-radius:8px; margin-bottom:8px; }
.chat .text { white-space:pre-wrap; overflow-wrap:anywhere; } .chat li.user { background:#eef2f7; margin-left:15%; } .chat li.assistant { background:#fff; border:1px solid var(--line); }
.ask button { margin-top:8px; }
.note-box { margin:0 0 16px; padding:8px 12px; border:1px solid var(--line); border-left:4px solid var(--accent); border-radius:6px; background:#fff; font-size:14px; }
.grid.wide { grid-template-columns:repeat(auto-fit,minmax(min(420px,100%),1fr)); align-items:start; } .grid.wide .meter { white-space:nowrap; }
.meter progress { width:90px; height:8px; vertical-align:middle; accent-color:var(--accent); }
.chart { margin:0; background:#fff; border:1px solid var(--line); border-radius:8px; padding:12px 16px; } .chart svg { display:block; width:100%; height:auto; }
.chart .bar path { fill:var(--accent); } .chart .hit { fill:transparent; } .chart .bar:hover .hit { fill:#eef2f7; }
.chart .grid-line { stroke:var(--line); stroke-width:1; } .chart text { font-size:11px; fill:var(--muted); } .chart text.value { fill:var(--fg); font-weight:600; }
.proposal { border-top:1px solid var(--line); margin-top:12px; padding-top:8px; } .proposal p { margin:0 0 8px; }
.thread { list-style:none; padding:0; margin:0 0 16px; display:flex; flex-direction:column; gap:8px; }
.thread li { max-width:80%; padding:8px 12px; border-radius:8px; border:1px solid var(--line); background:#fff; align-self:flex-start; }
.thread li.bot, .thread li.operator, .thread li.system { align-self:flex-end; background:#eef2f7; } .thread li.operator { background:#e8f5ec; }
.thread .text { white-space:pre-wrap; overflow-wrap:anywhere; } .thread .choices { display:flex; gap:4px; flex-wrap:wrap; margin-top:6px; }
.badge.human { background:#fff4e5; } .badge.bot, .badge.booked { background:#e8f5ec; color:var(--ok); } .badge.no_show { background:#fdecea; color:var(--err); }
.grid > .wide { grid-column:1/-1; }
.stack form { margin-top:8px; }
.level { display:flex; gap:16px; align-items:center; } .level > div { flex:1; min-width:0; } .level strong { font-size:18px; }
.level progress, .missions progress { display:block; width:100%; height:8px; margin:6px 0; accent-color:var(--accent); }
.medal { flex:none; } .medal circle { fill:var(--accent); } .medal .rim { fill:none; stroke:#fff; stroke-width:1.5; opacity:.6; } .medal text { fill:#fff; font-weight:700; }
.badges { list-style:none; padding:0; margin:0; display:grid; grid-template-columns:repeat(auto-fill,minmax(230px,1fr)); gap:12px; }
.badges li { display:flex; gap:12px; align-items:center; background:#fff; border:1px solid var(--line); border-radius:8px; padding:12px; } .badges strong, .badges span { display:block; }
.badges li.locked { border-style:dashed; background:none; } .badges li.locked .medal circle { fill:#fff; stroke:var(--muted); } .badges li.locked .medal .rim { display:none; } .badges li.locked .medal text { fill:var(--muted); }
`;
