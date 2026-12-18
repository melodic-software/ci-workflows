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
  readonly span?: {
    readonly line?: unknown;
    readonly column?: unknown;
  };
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

export function extractDeadLinksFromReport(
  report: Record<string, unknown>,
): DeadLinkEntry[] {
  const errorMap = report.error_map;
  if (!errorMap || typeof errorMap !== "object" || Array.isArray(errorMap)) {
    return [];
  }

  const byUrl = new Map<
    string,
    { status: number | null; detail: string; locations: DeadLinkLocation[] }
  >();

  for (const [sourcePath, entries] of Object.entries(errorMap)) {
    if (!Array.isArray(entries)) continue;
    for (const raw of entries as RawLycheeEntry[]) {
      if (!raw || typeof raw !== "object" || typeof raw.url !== "string") {
        continue;
      }
      const statusCode =
        typeof raw.status?.code === "number" ? raw.status.code : null;
      const rawDetail =
        typeof raw.status?.details === "string"
          ? raw.status.details
          : typeof raw.status?.text === "string"
            ? raw.status.text
            : "";
      const detail = rawDetail.replace(/[\r\n]+/gu, " ");
      const location: DeadLinkLocation = {
        path: sourcePath,
        line: typeof raw.span?.line === "number" ? raw.span.line : null,
        column: typeof raw.span?.column === "number" ? raw.span.column : null,
      };
      const existing = byUrl.get(raw.url);
      if (existing) {
        existing.locations.push(location);
      } else {
        byUrl.set(raw.url, {
          status: statusCode,
          detail,
          locations: [location],
        });
      }
    }
  }

  return [...byUrl.entries()]
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([url, group]) => {
      const sorted = [...group.locations].sort(compareLocations);
      const unique: DeadLinkLocation[] = [];
      for (const loc of sorted) {
        const prev = unique.at(-1);
        if (
          !prev ||
          prev.path !== loc.path ||
          prev.line !== loc.line ||
          prev.column !== loc.column
        ) {
          unique.push(loc);
        }
      }
      return {
        url,
        status: group.status,
        detail: group.detail,
        locations: unique,
      };
    });
}

export function main(env: NodeJS.ProcessEnv = process.env): number {
  const reportPath = env.REPORT ?? "";
  const deadLinksPath = env.DEAD_LINKS ?? "";
  const artifact = env.ARTIFACT ?? "link-check-online-dead-links";

  let parsed: unknown;
  try {
    if (!reportPath || !fs.existsSync(reportPath)) {
      process.stdout.write(
        "No readable lychee report: no dead-links artifact.\n",
      );
      return 0;
    }
    const raw = fs.readFileSync(reportPath, "utf8");
    if (raw.trim().length === 0) {
      process.stdout.write(
        "No readable lychee report: no dead-links artifact.\n",
      );
      return 0;
    }
    parsed = JSON.parse(raw);
  } catch {
    process.stdout.write(
      "No readable lychee report: no dead-links artifact.\n",
    );
    return 0;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    process.stdout.write(
      "No readable lychee report: no dead-links artifact.\n",
    );
    return 0;
  }

  const deadLinks = extractDeadLinksFromReport(
    parsed as Record<string, unknown>,
  );
  fs.mkdirSync(path.dirname(deadLinksPath), { recursive: true });
  fs.writeFileSync(deadLinksPath, `${JSON.stringify(deadLinks)}\n`, "utf8");
  const outputPath = env.GITHUB_OUTPUT;
  if (outputPath) {
    fs.appendFileSync(
      outputPath,
      `artifact=${artifact}\ncount=${String(deadLinks.length)}\n`,
    );
  }
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = main();
}
