#!/usr/bin/env node
/**
 * Live verification harness for `automation-console`: probes `/`, `/trends.html`,
 * `/api/state`, and `/api/bottlenecks` for HTTP 200, JSON contracts, `Pending: 0`,
 * zero `NaN`/`undefined`, and bounded response latency.
 */

import process from "node:process";
import { pathToFileURL } from "node:url";

export const DEFAULT_VERIFY_URL = "http://127.0.0.1:8775";
export const DEFAULT_MAX_LATENCY_MS = 5_000;

export interface VerifyArgs {
  readonly url: string;
  readonly maxLatencyMs: number;
  readonly json: boolean;
  readonly help: boolean;
}

export interface VerifyProbe {
  readonly status: number;
  readonly body: string;
  readonly latencyMs: number;
  readonly maxLatencyMs: number;
}

export interface VerifyCheckResult {
  readonly route: string;
  readonly ok: boolean;
  readonly status: number;
  readonly latencyMs: number;
  readonly errors: readonly string[];
}

export interface VerifyReport {
  readonly ok: boolean;
  readonly url: string;
  readonly maxLatencyMs: number;
  readonly checks: readonly VerifyCheckResult[];
  readonly summary: Readonly<Record<"passed" | "failed" | "total", number>>;
}

export interface VerifyMonitorOptions {
  readonly url?: string;
  readonly maxLatencyMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
}

/** Parse CLI arguments for `verify-live.ts`. */
export function parseVerifyArgs(argv: readonly string[]): VerifyArgs {
  let url = DEFAULT_VERIFY_URL;
  let maxLatencyMs = DEFAULT_MAX_LATENCY_MS;
  let json = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--json") json = true;
    else if (arg === "--url" || arg === "--max-latency-ms") {
      const next = argv[i + 1];
      if (!next) throw new RangeError(`${arg} requires a value`);
      if (arg === "--url") url = next;
      else maxLatencyMs = Number(next);
      i += 1;
    } else if (arg.startsWith("--url=")) url = arg.slice(6);
    else if (arg.startsWith("--max-latency-ms="))
      maxLatencyMs = Number(arg.slice(17));
    else if (!arg.startsWith("-")) url = arg;
    else throw new RangeError(`Unknown option: ${arg}`);
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new RangeError(`Invalid --url: "${url}"`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new RangeError(`Unsupported protocol in --url: "${url}"`);
  }
  if (!Number.isFinite(maxLatencyMs) || maxLatencyMs <= 0) {
    throw new RangeError(
      `--max-latency-ms must be a positive number (got "${String(maxLatencyMs)}")`,
    );
  }
  return Object.freeze({
    url: parsedUrl.origin,
    maxLatencyMs: Math.round(maxLatencyMs),
    json,
    help,
  });
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function reqObj(
  obj: Record<string, unknown>,
  key: string,
  errs: string[],
  label = key,
): Record<string, unknown> | null {
  const val = obj[key];
  if (isRecord(val)) return val;
  errs.push(`missing ${label}`);
  return null;
}

function collectProbeBaseErrors(probe: VerifyProbe): string[] {
  const errors: string[] = [];
  if (probe.status !== 200)
    errors.push(`expected HTTP 200, got ${probe.status}`);
  if (
    !Number.isFinite(probe.latencyMs) ||
    probe.latencyMs > probe.maxLatencyMs
  ) {
    errors.push(
      `latency ${Math.round(probe.latencyMs)}ms exceeded budget ${probe.maxLatencyMs}ms`,
    );
  }
  return errors;
}

function parseJsonProbeRoot(
  probe: VerifyProbe,
  errors: string[],
): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(probe.body);
  } catch (err) {
    errors.push(`invalid JSON: ${errorMessage(err)}`);
    return null;
  }
  if (!isRecord(parsed)) {
    errors.push("root payload must be a JSON object");
    return null;
  }
  if (parsed.schemaVersion !== 1)
    errors.push(
      `expected schemaVersion 1, got ${String(parsed.schemaVersion)}`,
    );
  if (typeof parsed.observedAt !== "string" || !parsed.observedAt.trim())
    errors.push("missing observedAt timestamp");
  return parsed;
}

function buildVerifyCheckResult(
  route: string,
  probe: VerifyProbe,
  errors: readonly string[],
): VerifyCheckResult {
  return Object.freeze({
    route,
    ok: errors.length === 0,
    status: probe.status,
    latencyMs: Math.round(probe.latencyMs),
    errors: Object.freeze([...errors]),
  });
}

function validateSpendRollupFields(
  rollup: Record<string, unknown>,
  p: string,
  errs: string[],
): void {
  const tu = reqObj(rollup, "tokenUsage", errs, `${p}.tokenUsage`);
  if (tu && typeof tu.totalCacheCreationTokens !== "number")
    errs.push(`missing ${p}.tokenUsage.totalCacheCreationTokens`);
  const cat = reqObj(rollup, "spendByCategory", errs, `${p}.spendByCategory`);
  if (cat) {
    for (const k of ["automation", "evals", "maintenance"])
      reqObj(cat, k, errs, `${p}.spendByCategory.${k}`);
  }
  if (!Array.isArray(rollup.spendByLane))
    errs.push(`${p}.spendByLane must be an array`);
  for (const k of ["spendByCredential", "spendByModel"])
    reqObj(rollup, k, errs, `${p}.${k}`);
  const w = reqObj(rollup, "wasteSummary", errs, `${p}.wasteSummary`);
  if (w) {
    for (const k of [
      "maxTurnsCount",
      "maxTurnsCostUsd",
      "fallbackHandoffCount",
      "fallbackCostUsd",
      "failedRunCostUsd",
    ]) {
      if (typeof w[k] !== "number") errs.push(`missing ${p}.wasteSummary.${k}`);
    }
    reqObj(w, "handoffReasons", errs, `${p}.wasteSummary.handoffReasons`);
  }
}

/** Validate rendered HTML response from `/` or `/trends.html`. */
export function validateHtmlEndpoint(
  route: string,
  probe: VerifyProbe,
): VerifyCheckResult {
  const errs = collectProbeBaseErrors(probe);
  if (!/^\s*<!doctype html>/iu.test(probe.body))
    errs.push("missing <!doctype html> preamble");
  if (!probe.body.includes('data-section="dod-scorecard"'))
    errs.push("missing DoD scorecard section");
  if (!probe.body.includes('data-section="spend-waste"'))
    errs.push("missing spend-waste breakdown section");
  if (!/Pending:\s*0\b/u.test(probe.body))
    errs.push("expected Pending: 0 in rendered DoD scorecard");
  if (/\bNaN\b/u.test(probe.body)) errs.push("found NaN in rendered HTML");
  if (/\bundefined\b/u.test(probe.body))
    errs.push("found undefined in rendered HTML");
  if (/\u2014/u.test(probe.body))
    errs.push("found em-dash character in rendered HTML");
  return buildVerifyCheckResult(route, probe, errs);
}

function validateJsonEndpoint(
  route: string,
  probe: VerifyProbe,
  validateBody: (parsed: Record<string, unknown>, errs: string[]) => void,
): VerifyCheckResult {
  const errs = collectProbeBaseErrors(probe);
  const parsed = parseJsonProbeRoot(probe, errs);
  if (parsed !== null) {
    validateBody(parsed, errs);
    for (const k of ["spendBreakdown", "wasteSummary"]) {
      reqObj(parsed, k, errs, `${k} object`);
    }
  }
  return buildVerifyCheckResult(route, probe, errs);
}

/** Validate `/api/state` JSON response schema and `pendingCount === 0`. */
export function validateStateJson(probe: VerifyProbe): VerifyCheckResult {
  return validateJsonEndpoint("/api/state", probe, (parsed, errs) => {
    for (const k of ["stages", "kpiCards"]) {
      const val = parsed[k];
      if (!Array.isArray(val) || val.length === 0)
        errs.push(`${k} must be a non-empty array`);
    }
    const dod = reqObj(parsed, "dodScorecard", errs, "dodScorecard object");
    if (dod && dod.totalCount !== 6) {
      errs.push(
        `expected dodScorecard.totalCount 6, got ${String(dod.totalCount)}`,
      );
    }
    if (dod && dod.pendingCount !== 0) {
      errs.push(
        `expected dodScorecard.pendingCount 0, got ${String(dod.pendingCount)}`,
      );
    }
    const snap = reqObj(parsed, "snapshot", errs, "snapshot object");
    if (!snap) return;
    reqObj(snap, "status", errs, "snapshot.status");
    const bn = reqObj(snap, "bottlenecks", errs, "snapshot.bottlenecks");
    const rollupPath = "snapshot.bottlenecks.kpiRollup";
    const rollup = bn ? reqObj(bn, "kpiRollup", errs, rollupPath) : null;
    if (rollup) validateSpendRollupFields(rollup, rollupPath, errs);
    if (!Array.isArray(snap.mainRedByRepo))
      errs.push("snapshot.mainRedByRepo must be an array");
  });
}

/** Validate `/api/bottlenecks` JSON response schema. */
export function validateBottlenecksJson(probe: VerifyProbe): VerifyCheckResult {
  return validateJsonEndpoint("/api/bottlenecks", probe, (parsed, errs) => {
    for (const k of ["bottlenecks", "mainRedByRepo"]) {
      if (!Array.isArray(parsed[k])) errs.push(`${k} must be an array`);
    }
    const rollup = reqObj(parsed, "kpiRollup", errs, "kpiRollup object");
    if (!rollup) return;
    for (const k of [
      "e2eLeadTime",
      "mergeQueue",
      "autonomousMerge",
      "perfBudget",
    ]) {
      reqObj(rollup, k, errs, `kpiRollup.${k}`);
    }
    const autoMerge = rollup.autonomousMerge;
    if (
      isRecord(autoMerge) &&
      typeof autoMerge.laneEligibleAutonomousMergeShare !== "number"
    ) {
      errs.push(
        "missing kpiRollup.autonomousMerge.laneEligibleAutonomousMergeShare",
      );
    }
    validateSpendRollupFields(rollup, "kpiRollup", errs);
  });
}

/** Probe all 4 canonical endpoints of a live `automation-console` server. */
export async function verifyLiveMonitor(
  options: VerifyMonitorOptions = {},
): Promise<VerifyReport> {
  const baseUrl = (options.url ?? DEFAULT_VERIFY_URL).replace(/\/+$/u, "");
  const maxLatencyMs = options.maxLatencyMs ?? DEFAULT_MAX_LATENCY_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const nowMs = options.nowMs ?? (() => performance.now());
  const routeChecks: ReadonlyArray<
    readonly [string, (p: VerifyProbe) => VerifyCheckResult]
  > = [
    ["/", (p) => validateHtmlEndpoint("/", p)],
    ["/trends.html", (p) => validateHtmlEndpoint("/trends.html", p)],
    ["/api/state", validateStateJson],
    ["/api/bottlenecks", validateBottlenecksJson],
  ];
  const checks: VerifyCheckResult[] = [];
  for (const [route, validate] of routeChecks) {
    const start = nowMs();
    try {
      const res = await fetchImpl(`${baseUrl}${route}`, {
        method: "GET",
        signal: AbortSignal.timeout(Math.max(1000, maxLatencyMs * 2)),
      });
      checks.push(
        validate({
          status: res.status,
          body: await res.text(),
          latencyMs: Math.max(0, nowMs() - start),
          maxLatencyMs,
        }),
      );
    } catch (err) {
      const failed: VerifyProbe = {
        status: 0,
        body: "",
        latencyMs: Math.max(0, nowMs() - start),
        maxLatencyMs,
      };
      checks.push(
        buildVerifyCheckResult(route, failed, [
          `request failed: ${errorMessage(err)}`,
        ]),
      );
    }
  }
  const passed = checks.filter((c) => c.ok).length;
  const total = checks.length;
  return Object.freeze({
    ok: passed === total,
    url: baseUrl,
    maxLatencyMs,
    checks: Object.freeze(checks),
    summary: Object.freeze({ passed, failed: total - passed, total }),
  });
}

/** Format the structured verification report as human-readable summary or JSON. */
export function formatVerifySummary(
  report: VerifyReport,
  options: { readonly json?: boolean } = {},
): string {
  if (options.json) return `${JSON.stringify(report, null, 2)}\n`;
  const lines = [
    `Repository automation Live Verification: ${report.ok ? "PASS" : "FAIL"} (${report.summary.passed}/${report.summary.total} checks)`,
    `Target: ${report.url} (latency budget: ${report.maxLatencyMs}ms)`,
    "",
    ...report.checks.map(
      (c) =>
        `[${c.ok ? "PASS" : "FAIL"}] ${c.route} (HTTP ${c.status}, ${c.latencyMs}ms) - ${c.ok ? "ok" : c.errors.join("; ")}`,
    ),
  ];
  return `${lines.join("\n")}\n`;
}

const HELP_TEXT =
  "Usage: node scripts/verify-live.ts [--url http://127.0.0.1:8775] [--max-latency-ms 5000] [--json]\n\nProbes /, /trends.html, /api/state, and /api/bottlenecks.";

async function main(): Promise<void> {
  let parsed: VerifyArgs;
  try {
    parsed = parseVerifyArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${errorMessage(err)}\n${HELP_TEXT}\n`);
    process.exitCode = 2;
    return;
  }
  if (parsed.help) {
    process.stdout.write(`${HELP_TEXT}\n`);
    return;
  }
  const report = await verifyLiveMonitor(parsed);
  process.stdout.write(formatVerifySummary(report, parsed));
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
