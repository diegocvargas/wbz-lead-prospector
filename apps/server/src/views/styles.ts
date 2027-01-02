export const CSS = `
@font-face { font-family:Outfit; src:url(/assets/outfit.woff2) format("woff2"); font-weight:100 900; font-display:swap; }
:root { --fg:#16181d; --muted:#666b76; --line:#ebecf0; --bg:#f6f7f9; --page:#e9eaed; --soft:#f3f4f7; --accent:#4650d8; --ok:#0f7a3a; --err:#b42318; --ink:#14181f;
  --c1:#4f6bff; --c2:#2fb4f0; --c3:#a06bf5; --c4:#e8a13a; --c5:#3fbf63; }
* { box-sizing:border-box; }
body { margin:0 auto; max-width:1440px; min-height:100vh; padding:20px 28px 32px; font:15px/1.45 Outfit, system-ui, -apple-system, Segoe UI, sans-serif; color:var(--fg); background:var(--bg); }
@media (min-width: 1100px) { html { background:var(--page); padding:24px; } body { border-radius:24px; min-height:calc(100vh - 48px); } }
.topbar { display:grid; grid-template-columns:1fr auto 1fr; align-items:center; gap:16px; margin-bottom:16px; }
.brand { display:flex; align-items:center; gap:10px; font-weight:600; font-size:20px; letter-spacing:-.01em; color:var(--fg); text-decoration:none; }
.nav { display:flex; gap:4px; } .nav-group { position:relative; }
.nav a { display:block; padding:8px 16px; border-radius:999px; color:var(--fg); text-decoration:none; white-space:nowrap; background:#fff; }
.nav a:hover { background:var(--line); } .nav a[aria-current] { background:var(--ink); color:#fff; }
.nav-menu { display:none; position:absolute; top:100%; left:0; z-index:5; min-width:180px; padding:6px; background:#fff; border:1px solid var(--line); border-radius:16px; box-shadow:0 12px 32px rgb(20 24 31 / .12); }
.nav-group:hover .nav-menu, .nav-group:focus-within .nav-menu { display:block; } .nav-menu a { border-radius:10px; padding:7px 12px; }
.subnav { display:flex; justify-content:center; gap:4px; margin:-4px 0 16px; }
.subnav a { padding:6px 12px; border-radius:999px; color:var(--muted); text-decoration:none; white-space:nowrap; } .subnav a:hover { color:var(--fg); }
.subnav a[aria-current=page] { color:var(--fg); font-weight:600; box-shadow:inset 0 0 0 1px #d5d7de; background:#fff; }
main { min-width:0; }
a { color:var(--accent); }
h1 { font-size:26px; font-weight:500; letter-spacing:-.01em; margin:0 0 16px; } h2 { font-size:18px; font-weight:500; margin:28px 0 10px; } h3 { font-size:15px; font-weight:600; margin:0 0 8px; }
strong { font-weight:600; }
.page-header { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; margin-bottom:14px; }
.page-header h1 { margin:0; } .actions { display:flex; gap:8px; flex-wrap:wrap; } .subtitle { margin:-12px 0 14px; }
input, select, textarea, button { font:inherit; padding:8px 12px; border:1px solid #dcdee5; border-radius:12px; background:#fff; color:var(--fg); max-width:100%; }
button, a.button { display:inline-block; padding:8px 16px; border-radius:999px; background:var(--ink); color:#fff; border:1px solid var(--ink); text-decoration:none; cursor:pointer; }
button:hover, a.button:hover { background:#2c323d; }
button.secondary, a.button.secondary { background:#fff; color:var(--fg); border-color:#dcdee5; } button.secondary:hover, a.button.secondary:hover { background:var(--soft); }
button.danger { background:var(--err); border-color:var(--err); } button:disabled { opacity:.5; cursor:not-allowed; }
label { display:flex; flex-direction:column; gap:4px; font-size:13px; color:var(--muted); }
.filters { display:flex; gap:10px; flex-wrap:wrap; align-items:end; margin-bottom:14px; padding:14px 16px; background:#fff; border:1px solid var(--line); border-radius:18px; } .filters select { max-width:170px; } .filters > a { padding:9px 4px; }
.card, .chart { background:#fff; border:1px solid var(--line); border-radius:18px; padding:16px 18px; min-width:0; } .card h2 { margin-top:0; } .chart { margin:0; }
.grid { margin-bottom:14px; display:grid; grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr)); gap:14px; }
.empty { background:#fff; border:1px dashed #d5d7de; border-radius:18px; padding:28px; text-align:center; color:var(--muted); }
table { width:100%; border-collapse:separate; border-spacing:0; background:#fff; border:1px solid var(--line); border-radius:18px; overflow:hidden; }
th, td { text-align:left; padding:10px 14px; border-bottom:1px solid var(--line); vertical-align:middle; } tbody tr:last-child > * { border-bottom:0; } tbody tr:hover { background:#fafbfc; }
th { font-weight:500; color:var(--muted); font-size:13px; } thead th { background:var(--soft); }
.card table, .chart table { border-radius:12px; margin-top:8px; }
.tabs { display:flex; gap:4px; margin-bottom:16px; flex-wrap:wrap; }
.tabs a { padding:7px 14px; border-radius:999px; color:var(--muted); text-decoration:none; } .tabs a:hover { background:var(--line); } .tabs a[aria-current=page] { background:var(--ink); color:#fff; }
.flash { padding:12px 16px; border-radius:14px; margin:0 0 14px; } .flash.error a { color:inherit; }
.badge { display:inline-block; padding:2px 10px; border-radius:999px; background:#eef0f6; font-size:13px; white-space:nowrap; }
.tiles { display:grid; grid-template-columns:repeat(auto-fit,minmax(190px,1fr)); gap:14px; margin-bottom:14px; }
.tile { background:#fff; border:1px solid var(--line); border-radius:18px; padding:14px 18px; color:var(--fg); text-decoration:none; }
.tile-n { display:block; font-size:30px; font-weight:400; margin:2px 0; letter-spacing:-.01em; }
.pager { display:flex; gap:12px; margin-top:14px; align-items:center; }
.skip { position:absolute; left:-9999px; } .skip:focus { left:8px; top:8px; background:#fff; padding:8px; z-index:10; }
.sr-only { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0 0 0 0); white-space:nowrap; }
:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
ul.findings { list-style:none; padding:0; margin:0 0 16px; background:#fff; border:1px solid var(--line); border-radius:14px; }
ul.findings li { padding:8px 12px; border-bottom:1px solid var(--line); } ul.findings li:last-child { border-bottom:0; }
.badge.sev-high, .badge.dead, .badge.failed, .badge.stopped_budget, .badge.skipped_budget { background:#fdecea; color:var(--err); }
.badge.sev-medium, .badge.running, .badge.pending { background:#fff4e5; }
.badge.sev-low { background:#eef0f6; }
.badge.succeeded, .badge.done, .badge.ok { background:#e8f5ec; color:var(--ok); }
details.raw { margin-top:16px; } pre { background:#fff; border:1px solid var(--line); border-radius:14px; padding:12px; overflow:auto; font-size:13px; max-height:480px; }
.meter meter { width:90px; vertical-align:middle; }
code { font-family:ui-monospace, monospace; font-size:13px; }
form.inline { display:inline; }
textarea { width:100%; min-height:160px; font-family:ui-monospace, monospace; }
.muted { color:var(--muted); } .small { font-size:13px; }
.badge.created { background:#e8f5ec; } .badge.merged { background:#eef0f6; } .badge.review { background:#fff4e5; } .badge.suppressed, .badge.invalid { background:#fdecea; }
label.check { flex-direction:row; gap:6px; align-items:center; color:var(--fg); font-size:14px; margin:6px 0; }
textarea.short { min-height:80px; font-family:inherit; }
dl { display:grid; grid-template-columns:max-content minmax(0,1fr); gap:4px 16px; margin:0; } dt { color:var(--muted); } dd { margin:0; min-width:0; overflow-wrap:anywhere; }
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
.draft { margin-bottom:12px; }
.chat { list-style:none; padding:0; margin:0 0 16px; } .chat li { padding:12px 16px; border-radius:14px; margin-bottom:8px; }
.chat .text { white-space:pre-wrap; overflow-wrap:anywhere; } .chat li.user { background:#eef0f6; margin-left:15%; } .chat li.assistant { background:#fff; border:1px solid var(--line); }
.ask button { margin-top:8px; }
.note-box { margin:0 0 16px; padding:8px 12px; border:1px solid var(--line); border-left:4px solid var(--accent); border-radius:6px; background:#fff; font-size:14px; }
.grid.wide { grid-template-columns:repeat(auto-fit,minmax(min(420px,100%),1fr)); align-items:start; } .grid.wide .meter { white-space:nowrap; }
.meter progress { width:90px; height:8px; vertical-align:middle; }
.chart .bar path { fill:var(--accent); } .chart .hit { fill:transparent; } .chart .bar:hover .hit { fill:#eef0f6; }
.chart .grid-line { stroke:var(--line); stroke-width:1; } .chart text { font-size:11px; fill:var(--muted); } .chart text.value { fill:var(--fg); font-weight:600; }
.proposal { border-top:1px solid var(--line); margin-top:12px; padding-top:8px; } .proposal p { margin:0 0 8px; }
.thread { list-style:none; padding:0; margin:0 0 16px; display:flex; flex-direction:column; gap:8px; }
.thread li { max-width:80%; padding:8px 12px; border-radius:14px; border:1px solid var(--line); background:#fff; align-self:flex-start; }
.thread li.bot, .thread li.operator, .thread li.system { align-self:flex-end; background:#eef0f6; } .thread li.operator { background:#e8f5ec; }
.thread .text { white-space:pre-wrap; overflow-wrap:anywhere; } .thread .choices { display:flex; gap:4px; flex-wrap:wrap; margin-top:6px; }
.badge.human { background:#fff4e5; } .badge.bot, .badge.booked { background:#e8f5ec; color:var(--ok); } .badge.no_show { background:#fdecea; color:var(--err); }
.grid > .wide { grid-column:1/-1; }
.stack form { margin-top:8px; }
.level { display:flex; gap:16px; align-items:center; } .level > div { flex:1; min-width:0; } .level strong { font-size:18px; }
.level progress, .missions progress { display:block; width:100%; height:8px; margin:6px 0; }
.medal { flex:none; } .medal circle { fill:var(--accent); } .medal .rim { fill:none; stroke:#fff; stroke-width:1.5; opacity:.6; } .medal text { fill:#fff; font-weight:700; }
.badges { list-style:none; padding:0; margin:0; display:grid; grid-template-columns:repeat(auto-fill,minmax(230px,1fr)); gap:12px; }
.badges li { display:flex; gap:12px; align-items:center; background:#fff; border:1px solid var(--line); border-radius:14px; padding:12px; } .badges strong, .badges span { display:block; }
.badges li.locked { border-style:dashed; background:none; } .badges li.locked .medal circle { fill:#fff; stroke:var(--muted); } .badges li.locked .medal .rim { display:none; } .badges li.locked .medal text { fill:var(--muted); }
.c1 { --c:var(--c1); } .c2 { --c:var(--c2); } .c3 { --c:var(--c3); } .c4 { --c:var(--c4); } .c5 { --c:var(--c5); }
.stage-replied, .stage-contacted { background:#e2f3fd; color:#0b5c85; } .stage-qualified { background:#f0e8fe; color:#6531b8; } .stage-call_booked, .stage-proposal_sent { background:#fdf1dd; color:#80500a; }
.stage-won { background:#e3f6e8; color:var(--ok); } .stage-scored, .stage-draft_ready { background:#e8ebff; color:#3540b5; } .stage-lost, .stage-opted_out { background:#eee; color:#5c606a; }
.avatar { flex:none; display:inline-grid; place-items:center; width:34px; height:34px; border-radius:10px; font-size:13px; font-weight:600; color:var(--fg); background:color-mix(in srgb, var(--c) 24%, #fff); }
.who { display:flex; align-items:center; gap:10px; } .who a { font-weight:500; color:var(--fg); text-decoration:none; } .who a:hover { text-decoration:underline; }
.segments { display:flex; gap:2px; padding:4px; background:#fff; border:1px solid var(--line); border-radius:999px; } .segments a { padding:5px 14px; border-radius:999px; color:var(--muted); text-decoration:none; } .segments a[aria-current] { background:var(--soft); color:var(--fg); font-weight:600; }
.todo { display:flex; flex-wrap:wrap; gap:8px; list-style:none; margin:0 0 14px; padding:0; } .todo a { display:block; padding:6px 14px; border-radius:999px; background:#fff; border:1px solid var(--line); color:var(--muted); text-decoration:none; }
.todo a.on { color:var(--fg); } .todo a.on strong { color:var(--accent); } .todo a:hover { border-color:var(--accent); }
.kpis { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:14px; margin-bottom:14px; }
.kpi { display:grid; align-content:start; grid-template-columns:1fr auto; gap:2px 8px; align-items:end; background:#fff; border:1px solid var(--line); border-radius:18px; padding:14px 18px; color:var(--fg); text-decoration:none; } .kpi:hover { border-color:var(--c); }
.kpi-title { font-size:16px; align-self:center; } .kpi-go { justify-self:end; display:grid; place-items:center; width:30px; height:30px; border-radius:50%; background:var(--soft); } .kpi-go path { fill:none; stroke:var(--fg); stroke-width:1.3; }
.kpi-n { font-size:32px; line-height:1.15; letter-spacing:-.02em; margin-top:10px; } .delta { font-size:13px; grid-column:1; } .delta.up { color:var(--ok); } .delta.down { color:#a35a00; }
.spark { grid-column:2; grid-row:2/4; color:var(--c); } .spark polyline { fill:none; stroke:currentColor; stroke-width:1.5; stroke-linejoin:round; } .spark circle { fill:currentColor; }
.bento { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:14px; margin-bottom:14px; } .span-2 { grid-column:span 2; display:flex; flex-direction:column; } .span-2 > .scroll-x { margin:auto 0; }
.card-head { display:flex; justify-content:space-between; align-items:center; gap:8px 16px; flex-wrap:wrap; margin-bottom:12px; } .card-head h2 { margin:0; }
.chip { padding:5px 14px; border:1px solid var(--line); border-radius:999px; font-size:13px; color:var(--fg); text-decoration:none; } .chip:hover { background:var(--soft); }
.scroll-x { overflow-x:auto; } .scroll-x svg { display:block; width:100%; min-width:520px; height:auto; } .activity text, .funnel text, .gauge text { font-size:12px; fill:var(--muted); }
.legend { display:flex; gap:14px; font-size:13px; color:var(--muted); } .key::before { content:""; display:inline-block; width:16px; border-top:2px solid var(--k); margin-right:6px; vertical-align:middle; } .key.dashed::before { border-top-style:dashed; }
.k2 { --k:var(--c2); } .k3 { --k:var(--c3); } .grid-line { stroke:var(--line); stroke-dasharray:3 3; }
.activity polyline { fill:none; stroke-width:1.8; stroke-linejoin:round; } .activity .sent { stroke:var(--c3); } .activity .replies { stroke:var(--c2); stroke-dasharray:5 3; } #hatch line { stroke:var(--c3); stroke-width:1.4; opacity:.45; }
.hit { fill:transparent; } .tip { display:none; pointer-events:none; } .day:hover .tip { display:block; } .tip line { stroke:var(--c3); } .tip circle { fill:var(--k); stroke:#fff; stroke-width:2; } .tip .box { fill:#fff; stroke:var(--line); filter:drop-shadow(0 4px 10px rgb(20 24 31 / .12)); } .activity .tip .strong { fill:var(--fg); font-weight:600; }
.bars { list-style:none; margin:0; padding:0; display:grid; gap:14px; } .bars li { display:grid; grid-template-columns:1fr auto 40px; gap:4px 10px; align-items:center; } .bars li > span:first-child { overflow-wrap:anywhere; } .bars li > .small { grid-column:2/4; text-align:right; }
.bars progress { grid-column:1/3; width:100%; } .bars strong { text-align:right; font-weight:500; }
progress { appearance:none; height:8px; border:0; border-radius:4px; overflow:hidden; background:#eceef2; color:var(--c,var(--c1)); } progress::-webkit-progress-bar { background:#eceef2; } progress::-webkit-progress-value { background:var(--c,var(--c1)); border-radius:4px; } progress::-moz-progress-bar { background:var(--c,var(--c1)); border-radius:4px; }
.funnel rect { fill:var(--c); } .funnel .n { font-size:26px; fill:var(--fg); } .funnel text { font-size:13px; }
.gauge { display:block; width:100%; max-width:280px; margin:0 auto 12px; } .gauge line { stroke-width:4.5; } .gauge .off { stroke:#e3e5ea; } .gauge .n { font-size:34px; fill:var(--fg); }
@media (max-width: 1279px) { th, td { padding:9px 10px; } .row-actions { white-space:normal; } .row-actions form { display:inline-block; margin:2px 4px 2px 0; } }
@media (max-width: 1000px) { table { display:block; overflow-x:auto; } }
@media (max-width: 1100px) { .topbar { grid-template-columns:1fr; gap:10px; } .kpis { grid-template-columns:repeat(2,minmax(0,1fr)); } .bento { grid-template-columns:minmax(0,1fr); } .span-2 { grid-column:auto; } .subnav { justify-content:flex-start; } }
@media (max-width: 760px) { body { padding:14px 14px 24px; } .nav, .subnav { overflow-x:auto; } .nav a { padding:8px 13px; } .nav-group .nav-menu { display:none !important; } .scroll-x.latest { direction:rtl; } .scroll-x svg { direction:ltr; } .scroll-x .funnel { min-width:0; } .funnel text { font-size:22px; } .funnel .n { font-size:38px; } .kpis { gap:10px; } .kpi { padding:12px 14px; } .kpi .spark { display:none; } }
`;

/** In the stylesheet's address, so a new version is never mixed with a cached old one. */
export const CSS_VERSION = [...CSS].reduce((n, ch) => (n * 31 + ch.charCodeAt(0)) >>> 0, 7).toString(36);
