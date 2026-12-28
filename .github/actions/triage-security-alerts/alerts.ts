import { allowed, Incomplete, identifier, list, record, secretMetadata } from "./safety.ts";

export const sources = {
  codeql: { name: "CodeQL", feed: "code-scanning" },
  dependabot: { name: "Dependabot", feed: "dependabot" },
  "secret-scanning": { name: "Secret scanning", feed: "secret-scanning" },
  opengrep: { name: "Opengrep", feed: "code-scanning" },
} as const;
export type Source = keyof typeof sources;
export type Feed = (typeof sources)[Source]["feed"];
export interface Alert {
  source: Source;
  number: number;
  details: string;
}
export interface Scan {
  count: number;
  complete: boolean;
  fingerprint: string;
}

export const scanWorkflow = "maintenance-scan-secrets-and-code.yml";
const severities = ["critical", "high", "medium", "moderate", "low", "error", "warning", "note"];

function codeSource(name: unknown) {
  if (typeof name !== "string" || !name) throw new Incomplete("missing-tool");
  return (["codeql", "opengrep"] as const).find(
    (source) => sources[source].name.toLowerCase() === name.toLowerCase(),
  );
}

export function normalize(feed: Feed, value: unknown): Alert[] {
  const alert = record(value);
  if (alert.state !== "open") {
    if (allowed(alert.state, ["dismissed", "resolved", "fixed", "auto_dismissed"])) return [];
    throw new Incomplete("unknown-alert-state");
  }
  const source = feed === "code-scanning" ? codeSource(record(alert.tool).name) : feed;
  if (!source) return [];
  const rule = alert.rule as { severity?: unknown; security_severity_level?: unknown };
  const details =
    source === "secret-scanning"
      ? secretMetadata(alert)
      : allowed(
          source === "dependabot"
            ? (alert.security_advisory as { severity?: unknown })?.severity
            : (rule?.security_severity_level ?? rule?.severity),
          severities,
        );
  return [{ source, number: identifier(alert.number), details }];
}

export function readSarif(value: unknown): Scan {
  const report = record(value);
  const runs = list(report.runs);
  if (report.version !== "2.1.0" || runs.length !== 1) throw new Incomplete("invalid-sarif");
  const run = record(runs[0]);
  const { fingerprint, complete } = record(run.properties);
  if (
    codeSource(record(record(run.tool).driver).name) !== "opengrep" ||
    typeof complete !== "boolean" ||
    typeof fingerprint !== "string" ||
    !/^[0-9a-f]{64}$/u.test(fingerprint)
  )
    throw new Incomplete("invalid-scan");
  const results = list(run.results);
  for (const result of results) record(record(result).message);
  return { count: results.length, complete, fingerprint };
}
