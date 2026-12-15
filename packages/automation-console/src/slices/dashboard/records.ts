import type { MetricTone } from "./formatters.ts";
import { hidden, type Query, select, target, titles, url } from "./query.ts";
import { escapeHtml as esc } from "./section-renderers.ts";

export type Value = string | number;
export interface Cell {
  readonly text: Value;
  readonly tone: MetricTone;
}
export interface Row {
  id: string;
  cells: (Value | Cell)[];
  fields: Record<string, Value>;
  filter?: string | string[];
  group?: string | string[];
  links?: string;
}
export interface Listing {
  columns: string[];
  rows: Row[];
  filter?: string;
  group?: string;
  note?: string;
  empty?: string;
}
export function badge(text: Value, tone: MetricTone = "neutral"): Cell {
  return { text, tone };
}
export function show(cell: Value | Cell) {
  if (typeof cell !== "object") return esc(cell);
  return `<span class="signal ${cell.tone}">${esc(cell.text)}</span>`;
}
export function details(row: Row) {
  const fields = Object.entries(row.fields)
    .map(([name, val]) => `<dt>${esc(name)}</dt><dd>${esc(val)}</dd>`)
    .join("");
  return `<div class="record"><dl>${fields}</dl>${row.links ? `<div class="actions">${row.links}</div>` : ""}</div>`;
}
function rowHtml(q: Query, row: Row, columns: string[]) {
  const open = !!q.open && q.open === row.id;
  const link =
    q.view === "overview"
      ? target(q, q.repo ? "pulls" : "repositories", {
          open: row.id,
          q: row.id,
        })
      : url(q, { open: open ? "" : row.id });
  const cells = row.cells
    .map((cell, i) =>
      i === 0
        ? `<th scope="row"><a href="${link}#results" aria-expanded="${open}"><span aria-hidden="true">${open ? "▾" : "▸"}</span> ${show(cell)}</a></th>`
        : `<td data-label="${esc(columns[i])}">${show(cell)}</td>`,
    )
    .join("");
  return `<tr${open ? ' class="chosen"' : ""}>${cells}</tr>${open ? `<tr class="detail-row"><td colspan="${columns.length}">${details(row)}</td></tr>` : ""}`;
}
export function table(q: Query, list: Listing, rows: Row[]) {
  const headers = list.columns
    .map((c) => `<th scope="col">${esc(c)}</th>`)
    .join("");
  return `<table class="matrix${list.columns.length === 7 ? " counts" : ""}" id="results" tabindex="-1" aria-label="${esc(list.columns[0])}"><thead><tr>${headers}</tr></thead><tbody>${rows.map((r) => rowHtml(q, r, list.columns)).join("")}</tbody></table>`;
}
function values(v: string | string[] | undefined) {
  return v === undefined ? [] : [v].flat();
}
export function filterRows(rows: Row[], q: Query) {
  const terms = q.q.toLowerCase().split(/\s+/u).filter(Boolean);
  return rows.filter((row) => {
    if (q.filter && !values(row.filter).includes(q.filter)) return false;
    if (q.group && !values(row.group).includes(q.group)) return false;
    if (!terms.length) return true;
    const content = [
      row.id,
      ...row.cells.map((c) => (typeof c === "object" ? c.text : c)),
      ...Object.values(row.fields),
      ...values(row.filter),
      ...values(row.group),
    ]
      .join(" ")
      .toLowerCase();
    return terms.every((term) => content.includes(term));
  });
}
function filters(q: Query, list: Listing) {
  const active = [q.filter, q.group].filter(Boolean).length;
  const menus = (["filter", "group"] as const)
    .map((k) => {
      const choices = [
        ...new Set(list.rows.flatMap((row) => values(row[k])).filter(Boolean)),
      ].sort();
      return list[k] && (choices.length > 1 || q[k])
        ? select(q, k, choices, list[k], "All")
        : "";
    })
    .join("");
  return `<form class="filters" method="get">${hidden(q, ["filter", "group", "page", "open", "q", "size"])}
 <label class="search">Search ${esc(titles[q.view].toLowerCase())}<input name="q" type="search" maxlength="240" value="${esc(q.q)}" placeholder="Search words or IDs"></label>
 <details${q.filter || q.group || q.size !== "6" ? " open" : ""}><summary>${menus ? "Filters and rows" : "Rows"}${active ? ` (${active})` : ""}</summary>
 <div class="choices">${menus}${select(q, "size", ["6", "12", "24", "48"], "Rows")}</div></details>
 <button aria-label="Apply ${esc(titles[q.view].toLowerCase())} filters">Apply</button><a href="${target(q, q.view)}">Clear</a></form>`;
}
function pagination(q: Query, total: number, page: number, size: number) {
  const pages = Math.ceil(total / size);
  const link = (label: string, n: number) =>
    n < 1 || n > pages
      ? ""
      : `<a href="${url(q, { page: String(n), open: "" })}#results">${label}</a>`;
  const info = `${(page - 1) * size + 1}–${Math.min(total, page * size)} of ${total}`;
  return `<div class="paging"><span>${info}</span>${pages > 1 ? `<form method="get">${hidden(q, ["page", "open"])}${link("Previous", page - 1)}<label>Page <input name="page" type="number" min="1" max="${pages}" value="${page}"></label> of ${pages} <button aria-label="Go to page">Go</button>${link("Next", page + 1)}</form>` : ""}</div>`;
}
export function renderListing(q: Query, list: Listing) {
  const note = list.note ? `<p class="note">${esc(list.note)}</p>` : "";
  if (!list.rows.length)
    return (
      note +
      `<p class="empty-state">${esc(list.empty ?? "No records in this snapshot.")}</p>`
    );
  if (
    q.repo &&
    !q.q &&
    !q.filter &&
    !q.group &&
    list.rows.length === 1 &&
    ["configuration", "repositories", "limits", "main"].includes(q.view)
  )
    return note + details(list.rows[0] as Row);
  const matches = filterRows(list.rows, q);
  const form = filters(q, list);
  if (!matches.length)
    return (
      note +
      form +
      `<p class="empty-state">No matching records. <a href="${target(q, q.view)}">Clear filters</a></p>`
    );
  const size = Number(q.size);
  const selected = q.open ? matches.findIndex((r) => r.id === q.open) : -1;
  const page =
    selected >= 0
      ? Math.floor(selected / size) + 1
      : Math.min(Number(q.page), Math.ceil(matches.length / size));
  return (
    note +
    form +
    table(
      { ...q, page: String(page) },
      list,
      matches.slice((page - 1) * size, page * size),
    ) +
    pagination(q, matches.length, page, size)
  );
}
