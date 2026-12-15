const palettes = Object.freeze({
  green: "light-dark(#135b43,#97d9b6)",
  blue: "light-dark(#1854a4,#92c4fa)",
  orange: "light-dark(#924019,#ffb684)",
  gray: "light-dark(#3a3a3a,#dedede)",
} as const);

export const paletteNames = Object.freeze(Object.keys(palettes));

export const PALETTE_CSS = `
${Object.entries(palettes)
  .map(([name, color]) => `:root[data-accent=${name}]{--accent:${color}}`)
  .join("\n")}
:root[data-theme]{
 color-scheme:light dark;
 accent-color:var(--accent);
 --paper:light-dark(white,#101010);
 --bg:color-mix(in srgb,var(--accent) 3%,var(--paper));
 --surface:color-mix(in srgb,var(--accent) 7%,var(--paper));
 --surface-elevated:color-mix(in srgb,var(--accent) 11%,var(--paper));
 --surface-track:color-mix(in srgb,var(--accent) 19%,var(--paper));
 --border:var(--surface-track);
 --edge:color-mix(in srgb,var(--accent) 25%,light-dark(#757575,#888));
 --text-primary:color-mix(in srgb,var(--accent) 23%,light-dark(#111,white));
 --text-muted:color-mix(in srgb,var(--accent) 25%,light-dark(#505050,#c5c5c5));
 --ink:light-dark(white,var(--bg));
 --tone-neutral:var(--text-muted);
 --tone-ok:var(--accent);
 --tone-warn:color-mix(in srgb,var(--accent) 92%,var(--paper));
 --tone-danger:color-mix(in srgb,var(--accent) 40%,var(--text-primary));
}
:root[data-signals=semantic]{
 --tone-ok:light-dark(#1a593a,#96d7ae);
 --tone-warn:light-dark(#744000,#f4c070);
 --tone-danger:light-dark(#9f241c,#ff9f91);
 --warning-fill:light-dark(#eeaf00,#f4c070);
}
:root[data-theme=light]{color-scheme:light}
:root[data-theme=dark]{color-scheme:dark}
*{scrollbar-color:var(--edge) var(--bg)}
::selection{background:var(--accent);color:var(--ink)}
::placeholder{color:var(--text-muted);opacity:1}
.meter-bar rect+rect+rect{stroke:var(--surface);stroke-width:1px}
`;
