import { paletteNames } from "./palette.ts";
import { escapeHtml as esc } from "./section-renderers.ts";

export const navigation = [
  ["", ["overview"]],
  ["Checks", ["alerts", "slow", "main"]],
  ["Work", ["repositories", "pulls", "configuration"]],
  ["Delivery", ["targets", "activity", "metrics"]],
  ["Costs", ["workflows", "limits", "models", "credentials"]],
  ["Diagnostics", ["collection", "traces", "worktrees", "sources"]],
] as const;

export type Topic = (typeof navigation)[number][1][number];
export const titles = {
  overview: "Overview",
  alerts: "Alerts",
  slow: "Slow checks",
  main: "Main branch",
  repositories: "Repositories",
  pulls: "Pull requests",
  configuration: "Configuration",
  targets: "Targets",
  activity: "Activity",
  metrics: "Metrics",
  workflows: "By workflow",
  limits: "Turn limits",
  models: "By model",
  credentials: "By credential",
  collection: "Data collection",
  traces: "Traces",
  worktrees: "Worktrees",
  sources: "Data sources",
} satisfies Record<Topic, string>;

export const settings = {
  theme: ["auto", "light", "dark"],
  type: ["sans", "serif", "mono"],
  accent: paletteNames,
  signals: ["palette", "semantic"],
  spacing: ["regular", "compact", "relaxed"],
} as const;

const defaults = {
  view: "overview" as Topic,
  repo: "",
  q: "",
  filter: "",
  group: "",
  page: "1",
  size: "6",
  open: "",
  theme: "auto",
  type: "sans",
  accent: "green",
  signals: "palette",
  spacing: "regular",
  pause: "",
};
export type Query = typeof defaults;

function pick(
  value: string | null,
  states: readonly string[],
  fallback: string,
) {
  return value && states.includes(value) ? value : fallback;
}
export function parseQuery(params: URLSearchParams, theme: string): Query {
  const topic = params.get("view") ?? "";
  const page = Number(params.get("page"));
  return {
    view: Object.hasOwn(titles, topic) ? (topic as Topic) : "overview",
    repo: params.get("repo") ?? "",
    q: (params.get("q") ?? "").trim().slice(0, 240),
    filter: params.get("filter") ?? "",
    group: params.get("group") ?? "",
    open: params.get("open") ?? "",
    page: Number.isSafeInteger(page) && page > 0 ? String(page) : "1",
    size: pick(params.get("size"), ["6", "12", "24", "48"], "6"),
    theme: pick(params.get("theme"), settings.theme, theme),
    type: pick(params.get("type"), settings.type, defaults.type),
    accent: pick(params.get("accent"), settings.accent, defaults.accent),
    signals: pick(params.get("signals"), settings.signals, defaults.signals),
    spacing: pick(params.get("spacing"), settings.spacing, defaults.spacing),
    pause: params.get("pause") === "1" ? "1" : "",
  };
}
export function entries(q: Query) {
  return Object.entries(q).filter(
    ([k, v]) => v !== defaults[k as keyof Query] || k === "theme",
  );
}
export function url(q: Query, patch: Partial<Query> = {}) {
  const data = new URLSearchParams(entries({ ...q, ...patch }));
  return esc(`/?${data}`);
}
export function target(q: Query, view: Topic, patch: Partial<Query> = {}) {
  return url(q, {
    view,
    filter: "",
    group: "",
    q: "",
    page: "1",
    open: "",
    ...patch,
  });
}
export function hidden(q: Query, exclude: (keyof Query)[]) {
  return entries(q)
    .filter(([k]) => !exclude.includes(k as keyof Query))
    .map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`)
    .join("");
}
const labels: Record<string, string> = {
  auto: "System",
  sans: "Sans serif",
  mono: "Monospace",
  serif: "Serif",
  theme: "Theme",
  type: "Typeface",
  spacing: "Spacing",
  accent: "Color palette",
  signals: "Status colors",
  palette: "Match palette",
  semantic: "Red, yellow and green",
};
export function select(
  q: Query,
  key: keyof Query,
  items: readonly string[],
  label?: string,
  all?: string,
) {
  const options = items
    .map((item) => {
      const value =
        key in settings
          ? (labels[item] ?? (item[0]?.toUpperCase() ?? "") + item.slice(1))
          : item;
      return `<option value="${esc(item)}"${q[key] === item ? " selected" : ""}>${esc(value)}</option>`;
    })
    .join("");
  return `<label>${esc(label ?? labels[key])}<select name="${key}">${all ? `<option value="">${esc(all)}</option>` : ""}${options}</select></label>`;
}
