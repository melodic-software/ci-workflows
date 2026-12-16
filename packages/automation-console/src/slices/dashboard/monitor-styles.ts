import { PALETTE_CSS } from "./palette.ts";

export const MONITOR_CSS = `
${PALETTE_CSS}
:root[data-theme]{
 --body:"Segoe UI",system-ui,sans-serif;
 --heading:Bahnschrift,var(--body);
 --step:.625rem;
 --gap:1.5rem;
}
:root[data-type=mono]{--body:"Cascadia Mono",ui-monospace,monospace;--heading:var(--body)}
:root[data-type=serif]{--body:Georgia,serif;--heading:var(--body)}
:root[data-spacing=compact]{--step:.375rem;--gap:1rem}
:root[data-spacing=relaxed]{--step:.9rem;--gap:2rem}
body{padding:0;font:400 .9375rem/1.45 var(--body);font-variant-numeric:tabular-nums;overflow-wrap:anywhere;background:var(--bg);color:var(--text-primary)}
a{color:var(--accent);text-decoration:none;font-weight:600}
a:hover{text-decoration:underline;text-underline-offset:3px}
:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.jump,.return{display:none}
.skip:not(:focus){display:block;position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
h1,h2,.brand{font-family:var(--heading);margin:0;font-weight:600}
h1{line-height:1.2;font-size:clamp(1.52rem,2.1vw,2rem);letter-spacing:-.025em}
h2{font-size:1.12rem;line-height:1.35}
p{margin:0}
small,.intro p,.note,footer,.updates{font-size:.84rem;color:var(--text-muted)}
small{display:block}
.toolbar,.updates,.between,.actions,.filters,.scope,.paging,.paging form,.brand{
 display:flex;flex-wrap:wrap;align-items:center;gap:.75rem;min-width:0
}
.toolbar,.updates{padding:var(--step) clamp(1rem,2.4vw,2.25rem);border-bottom:1px solid var(--border)}
.brand{min-height:1.85rem;gap:.6rem;font-size:1.15rem;color:var(--text-primary);margin-right:auto}
.brand svg{color:var(--accent)}
.updates{padding-block:.36rem;justify-content:flex-end;gap:.5rem 1.25rem}
.updates a,.between a,.actions a,.paging a,footer a{display:inline-flex;align-items:center;min-height:1.65rem}
form label{display:grid;font-weight:600;gap:.25rem;color:var(--text-muted);font-size:.81rem;min-width:0;max-width:100%}
button,input,select,summary{font:500 .9rem/1.3 var(--body);cursor:pointer;border-radius:4px}
button,input,select{color:var(--text-primary);background:var(--bg);padding:.42rem .62rem;border:1px solid var(--edge);max-width:100%;min-width:0;min-height:2.25rem}
input{cursor:text}
button{color:var(--ink);background:var(--accent);border-color:var(--accent);font-weight:600}
button:hover{box-shadow:inset 0 0 0 2px var(--bg)}
.scope label{display:flex;align-items:center;gap:.7rem}
.scope select{width:clamp(14rem,24vw,25rem)}
.toolbar details summary{padding:.5rem .62rem;background:var(--surface);border:1px solid var(--border)}
.appearance[open]{flex:1 0 100%;min-width:0}
.appearance summary{width:fit-content;margin-left:auto}
.appearance form{display:grid;align-items:end;grid-template-columns:repeat(auto-fit,minmax(min(11rem,100%),1fr));gap:.75rem;margin-top:.65rem;padding:1rem;background:var(--surface);border-block:1px solid var(--border)}
.appearance small{grid-column:1/-1}
.filters details{max-width:100%}
.filters summary{padding:.5rem .3rem;color:var(--accent);min-height:2.25rem;font-weight:600}
.filters details[open]{flex:1 1 auto}
.filters .choices{display:flex;gap:.65rem;flex-wrap:wrap;align-items:end}
.filters .choices label{flex:1 1 6.5rem}
@media(prefers-reduced-motion:no-preference){button,nav a,.finding,.matrix tr{transition:background-color .12s,box-shadow .12s}}
.layout{display:grid;grid-template-columns:clamp(11rem,16vw,15rem) minmax(0,1fr);min-height:calc(100vh - 6.6rem)}
nav{background:var(--surface);border-right:1px solid var(--border);padding:.95rem .7rem}
nav h2{font:650 .76rem var(--body);text-transform:uppercase;letter-spacing:.075em;color:var(--text-muted);margin:.86rem .6rem .22rem}
nav a{display:flex;align-items:center;justify-content:space-between;gap:.25rem;min-height:1.85rem;border-radius:4px;color:var(--text-primary);font-size:.9rem;padding:calc(var(--step) * .43) .6rem;font-weight:500}
nav a:hover,.totals a:hover,.facts a:hover,.finding:hover,.matrix tbody tr:hover{background:var(--surface-elevated);text-decoration:none}
nav a[aria-current],.matrix .chosen,.record{background:color-mix(in srgb,var(--accent) 10%,var(--bg))}
nav a[aria-current]{box-shadow:inset 3px 0 var(--accent);font-weight:650;color:var(--accent)}
nav span{font-size:.8rem;color:var(--text-muted)}
main{width:100%;max-width:93rem;min-width:0;margin-inline:auto;padding:var(--gap) clamp(1rem,3vw,3rem)}
.between,.paging{justify-content:space-between}
.between>a,.paging,.filters a,.actions{font-size:.88rem}
.block,.totals,.note,.filters,.empty-state,.report,main>.record{margin-top:var(--gap)}
.intro p{margin-top:.25rem}
.block .between{margin-bottom:var(--step)}
.totals,.facts{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));border-block:1px solid var(--border)}
.totals a,.facts a{display:grid;align-content:start;gap:.15rem;color:inherit;padding:calc(var(--step) * 1.35) .95rem}
.totals a+a,.facts a+a{border-left:1px solid var(--border)}
.totals span,.facts span{font-size:.86rem;font-weight:550}
.totals small{font-weight:400}
.totals strong{font:600 clamp(1.6rem,2.1vw,2rem)/1.2 var(--heading);letter-spacing:-.02em}
.danger{color:var(--tone-danger)}
.warn{color:var(--tone-warn)}
.ok{color:var(--tone-ok)}
.neutral{color:var(--text-muted)}
.facts{grid-template-columns:repeat(auto-fit,minmax(min(14rem,100%),1fr))}
.facts b{font-weight:600}
.finding{display:grid;grid-template-columns:max-content 1fr auto;gap:1rem;align-items:center;color:inherit;padding:var(--step);border-bottom:1px solid var(--border)}
.finding b{font-weight:600}
.finding small{font-weight:400}
.finding>span:last-child{font-size:1.4rem;color:var(--accent)}
.signal{display:inline-flex;align-items:center;gap:.4rem;white-space:nowrap;font-weight:600;font-size:.86rem;text-transform:capitalize}
.signal:before{content:"";flex:none;width:.48rem;height:.48rem;border-radius:50%;background:currentColor}
.signal.ok:before{width:.31rem;height:.54rem;border:solid currentColor;border-width:0 2px 2px 0;border-radius:0;background:none;transform:translateY(-1px) rotate(45deg)}
.signal.warn:before{border-radius:1px;background:var(--warning-fill,currentColor);box-shadow:0 0 0 1px currentColor;transform:rotate(45deg)}
.signal.danger:before{border-radius:0;width:.72rem;height:.66rem;clip-path:polygon(50% 0,100% 100%,0 100%)}
.note{margin-top:.65rem}
.warning,.empty-state{padding:1rem;border-left:3px solid var(--edge);background:var(--surface)}
.warning{border-color:var(--tone-danger);margin-bottom:var(--gap)}
.collection-banner{position:sticky;top:0;z-index:2;display:flex;flex-wrap:wrap;align-items:center;gap:.5rem 1.25rem;padding:.9rem clamp(1rem,2.4vw,2.25rem);background:color-mix(in srgb,var(--tone-danger) 14%,var(--bg));border-block:3px solid var(--tone-danger)}
.collection-banner strong{font:650 1.1rem/1.3 var(--heading);color:var(--tone-danger)}
.collection-banner p{flex:1 1 22rem}
.collection,.collection form,.collection label{display:flex;flex-wrap:wrap;align-items:center;gap:.45rem}
.updates .collection button,.updates .collection select{min-height:1.9rem;padding:.2rem .55rem;font-size:.84rem}
.filters{align-items:end;gap:.7rem;margin-bottom:1rem}
.filters .search{flex:1 1 14rem}
.filters select{width:100%;max-width:16rem}
.filters a{padding:.5rem}
@media(forced-colors:active){
 nav a[aria-current],.chosen{outline:2px solid Highlight;outline-offset:-2px}
 :focus-visible{outline-color:Highlight}
 .signal:before{background:CanvasText}
}
.matrix{border-block:1px solid var(--border);scroll-margin-top:.5rem}
.matrix th,.matrix td{padding:var(--step) .72rem;vertical-align:middle;font-size:.89rem;border-bottom:1px solid var(--border);letter-spacing:0;text-transform:none}
.matrix thead th{background:var(--surface);font-size:.83rem}
.matrix tbody th{background:none;color:inherit;max-width:30rem}
.matrix tbody a{display:inline-flex;align-items:baseline;min-height:1.75rem;line-height:1.65}
.matrix tbody a span{margin-right:.24rem}
.matrix .detail-row td{padding:0}
.record{padding:var(--gap);font-size:.9rem}
 .matrix tbody a{max-width:100%}
.record dl{display:grid;grid-template-columns:minmax(7rem,22%) 1fr;gap:.5rem .8rem;margin:0}
.record dt{color:var(--text-muted)}
.record dd{margin:0;min-width:0}
.actions{margin-top:.9rem}
.paging{margin-top:1rem}
.paging label{display:flex;gap:.5rem;align-items:center}
.paging input{width:5rem}
.report summary{padding:var(--step) 0;color:var(--accent);font-weight:600}
.report h2{margin-block:var(--gap) var(--step)}
.report .section-head h2{margin:0}
.report .table-wrap{max-width:100%}
.report .stage-card,.report .check-card,.report .kpi-card{min-width:0}
.report table{min-width:44rem}
footer{margin-top:var(--gap);padding-top:.75rem}
@media(max-width:60rem){
 .scope label{font-size:0;gap:0}
 .scope select{width:15rem}
 .totals a,.facts a{padding-inline:.6rem}
 .matrix th,.matrix td{padding-inline:.45rem}
}
@media(max-width:51rem){
 .toolbar{gap:.7rem}
 .scope{width:100%;flex-wrap:nowrap}
 .appearance[open] summary{margin-left:0}
 .toolbar{display:grid;grid-template-columns:minmax(0,1fr) auto}
 .brand{font-size:1rem;gap:.35rem}
 .appearance,.scope{grid-column:1/-1}
 .appearance summary{margin-left:0}
 .appearance:not([open]){grid-column:2;grid-row:2}
 .scope{grid-column:1}
 input,select{font-size:1rem}
 .scope label{flex:1}
 .scope select{width:100%}
 .jump,.return{display:flex;align-items:center;justify-content:flex-end;min-height:2rem}
 .layout{display:flex;flex-direction:column;min-height:auto}
 nav{display:none}
 nav:target{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));border:none}
 nav .return{grid-column:1/-1}
 nav a{min-height:2.4rem}
 main{padding-block:1.25rem}
 .updates{justify-content:flex-start;gap:.25rem 1rem}
 .updates span{flex-basis:100%}
}
@media(max-width:41rem),(min-width:51.01rem) and (max-width:63rem){
 .totals{grid-template-columns:repeat(2,minmax(0,1fr))}
 .totals a:nth-child(3){border-left:none}
 .totals a:nth-child(n+3){border-top:1px solid var(--border)}
 .facts{grid-template-columns:1fr}
 .facts a+a{border-left:0;border-top:1px solid var(--border)}
 .matrix,.matrix tbody{display:block}
 .matrix thead{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
 .matrix tbody tr{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));padding:.3rem 0;border-bottom:1px solid var(--border)}
 .matrix tbody th,.matrix tbody td{display:block;max-width:none;padding:.32rem .55rem;border:none}
 .matrix tbody th,.matrix .detail-row td{grid-column:1/-1}
 .matrix.counts tbody tr{grid-template-columns:repeat(3,minmax(0,1fr))}
 .matrix tbody th{font-size:.97rem}
 .matrix td[data-label]:before{display:block;content:attr(data-label);font-size:.78rem;color:var(--text-muted)}
 .record dl{display:block}
 .record dd+dt{margin-top:.65rem}
 .report .checks-grid,.report .stage-grid,.report .kpi-grid,.report .spend-category-grid,.report .spend-split-grid{grid-template-columns:minmax(0,1fr)}
}
@media(max-width:29rem){
 .toolbar{gap:.5rem}
 .brand{font-size:1rem}
 .toolbar details summary{padding:.38rem}
 .brand svg{display:none}
 .filters{gap:.4rem;margin-top:.85rem}
 .filters details[open]{flex-basis:100%}
 .block,.totals{margin-top:1rem}
 .filters label:not(.search){flex:1 1 7rem}
 .filters .search{flex-basis:100%}
 .finding{gap:.65rem}
}
.live-console{display:grid;gap:var(--step)}
.live-grid,.hil-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(18rem,100%),1fr));gap:var(--step)}
.live-card{padding:var(--step);background:var(--surface);border:1px solid var(--border);border-radius:6px;display:grid;gap:.55rem;align-content:start}
.live-card h3,.live-card h4{margin:0;font-size:.95rem}
.live-events{display:grid;gap:.45rem;max-height:19rem;overflow:auto}
.live-event-item{padding:.5rem .65rem;border:1px solid var(--border);border-left:3px solid var(--accent);border-radius:4px;background:var(--bg);display:grid;gap:.25rem;font-size:.84rem}
.live-event-item.warn{border-left-color:var(--tone-warn)}
.live-event-item.danger{border-left-color:var(--tone-danger)}
.live-event-head,.live-links,.hil-actions{display:flex;flex-wrap:wrap;align-items:center;gap:.45rem}
.live-badge{display:inline-flex;align-items:center;padding:.15rem .5rem;border:1px solid var(--border);border-radius:999px;font-size:.78rem;font-weight:600}
.inspector-body{max-height:24rem;overflow:auto;display:grid;gap:.4rem;font-size:.83rem}
.inspector-body pre{margin:0;white-space:pre-wrap;word-break:break-word;background:var(--bg);padding:.5rem;border:1px solid var(--border);border-radius:4px}
.hil-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(9rem,100%),1fr));gap:.5rem;margin-bottom:.5rem}
.hil-panel button[disabled]{opacity:.45;cursor:not-allowed}
`;
