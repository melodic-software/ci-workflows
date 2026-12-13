export const MONITOR_CSS = `
:root[data-theme]{
 color-scheme:light dark;
 --bg:light-dark(#fffefa,#191a18);
 --surface:light-dark(#f6f6f1,#20211f);
 --surface-elevated:light-dark(#f1f1eb,#292a27);
 --surface-track:light-dark(#dedfd6,#41423e);
 --border:var(--surface-track);
 --edge:light-dark(#85877e,#888a80);
 --text-primary:light-dark(#1c201c,#f3f2ed);
 --text-muted:light-dark(#5e635b,#bbbdb4);
 --tone-ok:light-dark(#226243,#96d7ae);
 --tone-warn:light-dark(#884b06,#f4c070);
 --tone-danger:light-dark(#ad3226,#ff9f91);
 --tone-neutral:var(--text-muted);
 --accent:light-dark(#135b43,#97d9b6);
 --ink:light-dark(white,#101410);
 --body:"Segoe UI",system-ui,sans-serif;
 --heading:Bahnschrift,var(--body);
 --step:.625rem;
 --gap:1.5rem;
}
:root[data-theme=light]{color-scheme:light}
:root[data-theme=dark]{color-scheme:dark}
:root[data-accent=blue]{--accent:light-dark(#1854a4,#92c4fa)}
:root[data-accent=orange]{--accent:light-dark(#924019,#ffb684)}
:root[data-accent=gray]{--accent:light-dark(#323331,#f1f0eb)}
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
.brand{gap:.6rem;font-size:1.15rem;color:var(--text-primary);margin-right:auto}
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
.appearance form{display:grid;gap:.75rem;position:absolute;z-index:2;right:1rem;width:min(18rem,100% - 2rem);margin-top:.35rem;padding:1rem;background:var(--bg);border:1px solid var(--edge);border-radius:6px;box-shadow:0 8px 30px #0002}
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
.signal:before{content:"";width:.48rem;height:.48rem;border-radius:50%;background:currentColor}
.signal.warn:before{background:light-dark(#eeaf00,#f4c070);box-shadow:0 0 0 1px currentColor}
.note{margin-top:.65rem}
.warning,.empty-state{padding:1rem;border-left:3px solid var(--edge);background:var(--surface)}
.warning{border-color:var(--tone-danger);margin-bottom:var(--gap)}
.filters{align-items:end;gap:.7rem;margin-bottom:1rem}
.filters .search{flex:1 1 14rem}
.filters select{width:100%;max-width:16rem}
.filters a{padding:.5rem}
.matrix{border-block:1px solid var(--border);scroll-margin-top:.5rem}
.matrix th,.matrix td{padding:var(--step) .72rem;vertical-align:middle;font-size:.89rem;border-bottom:1px solid var(--border);letter-spacing:0;text-transform:none}
.matrix thead th{background:var(--surface);font-size:.83rem}
.matrix tbody th{background:none;color:inherit;max-width:30rem}
.matrix tbody a{display:inline-block;min-height:1.65rem;line-height:1.65}
.matrix tbody a span{margin-right:.24rem}
.matrix .detail-row td{padding:0}
.record{padding:var(--gap);font-size:.9rem}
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
 .scope{width:100%;order:3;flex-wrap:nowrap}
 .scope label{flex:1}
 .scope select{width:100%}
 .jump,.return{display:block;min-height:1.75rem}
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
 .filters label:not(.search){flex:1 1 7rem}
 .filters .search{flex-basis:100%}
 .finding{gap:.65rem}
}
`;
