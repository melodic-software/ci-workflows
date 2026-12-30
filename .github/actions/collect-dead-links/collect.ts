import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export interface DeadLinkLocation {
  readonly path: string;
  readonly line: number | null;
  readonly column: number | null;
}

export interface DeadLinkEntry {
  readonly url: string;
  readonly status: number | null;
  readonly detail: string;
  readonly locations: readonly DeadLinkLocation[];
}

interface RawLycheeEntry {
  readonly url?: unknown;
  readonly status?: {
    readonly code?: unknown;
    readonly details?: unknown;
    readonly text?: unknown;
  };
  readonly span?: { readonly line?: unknown; readonly column?: unknown };
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareNullableNumbers(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a - b;
}

function compareLocations(a: DeadLinkLocation, b: DeadLinkLocation): number {
  return (
    compareStrings(a.path, b.path) ||
    compareNullableNumbers(a.line, b.line) ||
    compareNullableNumbers(a.column, b.column)
  );
}

function readStatus(status: RawLycheeEntry["status"]): { status: number | null; detail: string } {
  const text = [status?.details, status?.text].find((value) => typeof value === "string");
  return {
    status: typeof status?.code === "number" ? status.code : null,
    detail: (text ?? "").replace(/[\r\n]+/gu, " "),
  };
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

function isLinkEntry(raw: unknown): raw is RawLycheeEntry & { url: string } {
  return typeof raw === "object" && raw !== null && "url" in raw && typeof raw.url === "string";
}

function sortUnique(locations: readonly DeadLinkLocation[]): DeadLinkLocation[] {
  return [...locations].sort(compareLocations).filter((location, index, sorted) => {
    const previous = sorted[index - 1];
    return previous === undefined || compareLocations(previous, location) !== 0;
  });
}

export function extractDeadLinksFromReport(report: Record<string, unknown>): DeadLinkEntry[] {
  const errorMap = report.error_map;
  if (!errorMap || typeof errorMap !== "object" || Array.isArray(errorMap)) {
    return [];
  }
  const links = Object.entries(errorMap).flatMap(([sourcePath, entries]) => {
    const linkEntries = (Array.isArray(entries) ? entries : []).filter(isLinkEntry);
    return linkEntries.map((raw) => ({
      url: raw.url,
      ...readStatus(raw.status),
      location: {
        path: sourcePath,
        line: numberOrNull(raw.span?.line),
        column: numberOrNull(raw.span?.column),
      },
    }));
  });
  return [...Map.groupBy(links, ({ url }) => url)]
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([url, group]) => ({
      url,
      status: group[0]?.status ?? null,
      detail: group[0]?.detail ?? "",
      locations: sortUnique(group.map(({ location }) => location)),
    }));
}

function readReport(reportPath: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function main(env: NodeJS.ProcessEnv = process.env): number {
  const report = readReport(env.REPORT ?? "");
  const deadLinksPath = env.DEAD_LINKS ?? "";
  const artifact = env.ARTIFACT ?? "link-check-online-dead-links";

  if (!report) {
    process.stdout.write("No readable lychee report: no dead-links artifact.\n");
    return 0;
  }

  const deadLinks = extractDeadLinksFromReport(report);
  fs.mkdirSync(path.dirname(deadLinksPath), { recursive: true });
  fs.writeFileSync(deadLinksPath, `${JSON.stringify(deadLinks)}\n`, "utf8");
  const outputPath = env.GITHUB_OUTPUT;
  if (outputPath) {
    fs.appendFileSync(outputPath, `artifact=${artifact}\ncount=${String(deadLinks.length)}\n`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main();
}
