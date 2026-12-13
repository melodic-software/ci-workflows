#!/usr/bin/env node
/**
 * Layer 6 persistent live verification harness for `factory-monitor`.
 * Probes `/`, `/lane-factory-trends.html`, `/api/state`, and `/api/bottlenecks`,
 * validating HTTP 200, JSON schemas, `Pending: 0`, zero `NaN`/`undefined`,
 * and bounded response latency.
 */

import process from "node:process";
import { pathToFileURL } from "node:url";

export const DEFAULT_VERIFY_URL = "http://127.0.0.1:8775";
export const DEFAULT_MAX_LATENCY_MS = 5_000;

/**
 * Parse CLI arguments for `verify-live.mjs`.
 * @param {readonly string[]} argv
 */
export function parseVerifyArgs(argv) {
  let url = DEFAULT_VERIFY_URL;
  let maxLatencyMs = DEFAULT_MAX_LATENCY_MS;
  let json = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--url") {
      const next = argv[i + 1];
      if (!next) throw new RangeError("--url requires a value");
      url = next;
      i += 1;
    } else if (arg.startsWith("--url=")) {
      url = arg.slice("--url=".length);
    } else if (arg === "--max-latency-ms") {
      const next = argv[i + 1];
      if (!next) throw new RangeError("--max-latency-ms requires a value");
      maxLatencyMs = Number(next);
      i += 1;
    } else if (arg.startsWith("--max-latency-ms=")) {
      maxLatencyMs = Number(arg.slice("--max-latency-ms=".length));
    } else if (!arg.startsWith("-")) {
      url = arg;
    } else {
      throw new RangeError(`Unknown option: ${arg}`);
    }
  }

  let parsedUrl;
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

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate spend/waste KPI rollup fields shared across `/api/state` and `/api/bottlenecks`.
 * @param {Record<string, unknown>} rollup
 * @param {string} prefix
 * @param {string[]} errors
 */
function validateSpendRollupFields(rollup, prefix, errors) {
  const tokenUsage = rollup.tokenUsage;
  if (!isRecord(tokenUsage)) {
    errors.push(`missing ${prefix}.tokenUsage`);
  } else if (typeof tokenUsage.totalCacheCreationTokens !== "number") {
    errors.push(`missing ${prefix}.tokenUsage.totalCacheCreationTokens`);
  }

  const byCat = rollup.spendByCategory;
  if (!isRecord(byCat)) {
    errors.push(`missing ${prefix}.spendByCategory`);
  } else {
    for (const cat of ["factory", "evals", "maintenance"]) {
      if (!isRecord(byCat[cat])) {
        errors.push(`missing ${prefix}.spendByCategory.${cat}`);
      }
    }
  }
  if (!Array.isArray(rollup.spendByLane)) {
    errors.push(`${prefix}.spendByLane must be an array`);
  }
  if (!isRecord(rollup.spendByCredential)) {
    errors.push(`missing ${prefix}.spendByCredential`);
  }
  if (!isRecord(rollup.spendByModel)) {
    errors.push(`missing ${prefix}.spendByModel`);
  }
  const waste = rollup.wasteSummary;
  if (!isRecord(waste)) {
    errors.push(`missing ${prefix}.wasteSummary`);
  } else {
    for (const key of [
      "maxTurnsCount",
      "maxTurnsCostUsd",
      "fallbackHandoffCount",
      "fallbackCostUsd",
      "failedRunCostUsd",
    ]) {
      if (typeof waste[key] !== "number") {
        errors.push(`missing ${prefix}.wasteSummary.${key}`);
      }
    }
    if (!isRecord(waste.handoffReasons)) {
      errors.push(`missing ${prefix}.wasteSummary.handoffReasons`);
    }
  }
}

/**
 * Validate rendered HTML response from `/` or `/lane-factory-trends.html`.
 * @param {string} route
 * @param {{ readonly status: number; readonly body: string; readonly latencyMs: number; readonly maxLatencyMs: number }} probe
 */
export function validateHtmlEndpoint(route, probe) {
  /** @type {string[]} */
  const errors = [];
  if (probe.status !== 200) {
    errors.push(`expected HTTP 200, got ${probe.status}`);
  }
  if (
    !Number.isFinite(probe.latencyMs) ||
    probe.latencyMs > probe.maxLatencyMs
  ) {
    errors.push(
      `latency ${Math.round(probe.latencyMs)}ms exceeded budget ${probe.maxLatencyMs}ms`,
    );
  }
  if (!/^\s*<!doctype html>/iu.test(probe.body)) {
    errors.push("missing <!doctype html> preamble");
  }
  if (!probe.body.includes('data-section="dod-scorecard"')) {
    errors.push("missing DoD scorecard section");
  }
  if (!probe.body.includes('data-section="spend-waste"')) {
    errors.push("missing spend-waste breakdown section");
  }
  if (!/Pending:\s*0\b/u.test(probe.body)) {
    errors.push("expected Pending: 0 in rendered DoD scorecard");
  }
  if (/\bNaN\b/u.test(probe.body)) {
    errors.push("found NaN in rendered HTML");
  }
  if (/\bundefined\b/u.test(probe.body)) {
    errors.push("found undefined in rendered HTML");
  }
  if (/\u2014/u.test(probe.body)) {
    errors.push("found em-dash character in rendered HTML");
  }
  return Object.freeze({
    route,
    ok: errors.length === 0,
    status: probe.status,
    latencyMs: Math.round(probe.latencyMs),
    errors: Object.freeze(errors),
  });
}

/**
 * Validate `/api/state` JSON response schema and `pendingCount === 0`.
 * @param {{ readonly status: number; readonly body: string; readonly latencyMs: number; readonly maxLatencyMs: number }} probe
 */
export function validateStateJson(probe) {
  /** @type {string[]} */
  const errors = [];
  if (probe.status !== 200) {
    errors.push(`expected HTTP 200, got ${probe.status}`);
  }
  if (
    !Number.isFinite(probe.latencyMs) ||
    probe.latencyMs > probe.maxLatencyMs
  ) {
    errors.push(
      `latency ${Math.round(probe.latencyMs)}ms exceeded budget ${probe.maxLatencyMs}ms`,
    );
  }
  /** @type {unknown} */
  let parsed;
  let parsedOk = false;
  try {
    parsed = JSON.parse(probe.body);
    parsedOk = true;
  } catch (err) {
    errors.push(
      `invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (parsedOk) {
    if (!isRecord(parsed)) {
      errors.push("root payload must be a JSON object");
    } else {
      if (parsed.schemaVersion !== 1) {
        errors.push(
          `expected schemaVersion 1, got ${String(parsed.schemaVersion)}`,
        );
      }
      if (typeof parsed.observedAt !== "string" || !parsed.observedAt.trim()) {
        errors.push("missing observedAt timestamp");
      }
      if (!Array.isArray(parsed.stages) || parsed.stages.length === 0) {
        errors.push("stages must be a non-empty array");
      }
      if (!Array.isArray(parsed.kpiCards) || parsed.kpiCards.length === 0) {
        errors.push("kpiCards must be a non-empty array");
      }
      const dod = parsed.dodScorecard;
      if (!isRecord(dod)) {
        errors.push("missing dodScorecard object");
      } else {
        if (dod.totalCount !== 6) {
          errors.push(
            `expected dodScorecard.totalCount 6, got ${String(dod.totalCount)}`,
          );
        }
        if (dod.pendingCount !== 0) {
          errors.push(
            `expected dodScorecard.pendingCount 0, got ${String(dod.pendingCount)}`,
          );
        }
      }
      if (!isRecord(parsed.spendBreakdown)) {
        errors.push("missing spendBreakdown object");
      }
      if (!isRecord(parsed.wasteSummary)) {
        errors.push("missing wasteSummary object");
      }
      const snap = parsed.snapshot;
      if (!isRecord(snap)) {
        errors.push("missing snapshot object");
      } else {
        if (!isRecord(snap.status)) errors.push("missing snapshot.status");
        if (!isRecord(snap.bottlenecks)) {
          errors.push("missing snapshot.bottlenecks");
        } else if (isRecord(snap.bottlenecks.kpiRollup)) {
          validateSpendRollupFields(
            snap.bottlenecks.kpiRollup,
            "snapshot.bottlenecks.kpiRollup",
            errors,
          );
        } else {
          errors.push("missing snapshot.bottlenecks.kpiRollup");
        }
        if (!Array.isArray(snap.mainRedByRepo)) {
          errors.push("snapshot.mainRedByRepo must be an array");
        }
      }
    }
  }
  return Object.freeze({
    route: "/api/state",
    ok: errors.length === 0,
    status: probe.status,
    latencyMs: Math.round(probe.latencyMs),
    errors: Object.freeze(errors),
  });
}

/**
 * Validate `/api/bottlenecks` JSON response schema.
 * @param {{ readonly status: number; readonly body: string; readonly latencyMs: number; readonly maxLatencyMs: number }} probe
 */
export function validateBottlenecksJson(probe) {
  /** @type {string[]} */
  const errors = [];
  if (probe.status !== 200) {
    errors.push(`expected HTTP 200, got ${probe.status}`);
  }
  if (
    !Number.isFinite(probe.latencyMs) ||
    probe.latencyMs > probe.maxLatencyMs
  ) {
    errors.push(
      `latency ${Math.round(probe.latencyMs)}ms exceeded budget ${probe.maxLatencyMs}ms`,
    );
  }
  /** @type {unknown} */
  let parsed;
  let parsedOk = false;
  try {
    parsed = JSON.parse(probe.body);
    parsedOk = true;
  } catch (err) {
    errors.push(
      `invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (parsedOk) {
    if (!isRecord(parsed)) {
      errors.push("root payload must be a JSON object");
    } else {
      if (parsed.schemaVersion !== 1) {
        errors.push(
          `expected schemaVersion 1, got ${String(parsed.schemaVersion)}`,
        );
      }
      if (typeof parsed.observedAt !== "string" || !parsed.observedAt.trim()) {
        errors.push("missing observedAt timestamp");
      }
      if (!Array.isArray(parsed.bottlenecks)) {
        errors.push("bottlenecks must be an array");
      }
      if (!Array.isArray(parsed.mainRedByRepo)) {
        errors.push("mainRedByRepo must be an array");
      }
      const rollup = parsed.kpiRollup;
      if (!isRecord(rollup)) {
        errors.push("missing kpiRollup object");
      } else {
        for (const key of [
          "e2eLeadTime",
          "mergeQueue",
          "autonomousMerge",
          "perfBudget",
        ]) {
          if (!isRecord(rollup[key])) {
            errors.push(`missing kpiRollup.${key}`);
          }
        }
        if (
          isRecord(rollup.autonomousMerge) &&
          typeof rollup.autonomousMerge.laneEligibleAutonomousMergeShare !==
            "number"
        ) {
          errors.push(
            "missing kpiRollup.autonomousMerge.laneEligibleAutonomousMergeShare",
          );
        }
        validateSpendRollupFields(rollup, "kpiRollup", errors);
      }
      if (!isRecord(parsed.spendBreakdown)) {
        errors.push("missing spendBreakdown object");
      }
      if (!isRecord(parsed.wasteSummary)) {
        errors.push("missing wasteSummary object");
      }
    }
  }
  return Object.freeze({
    route: "/api/bottlenecks",
    ok: errors.length === 0,
    status: probe.status,
    latencyMs: Math.round(probe.latencyMs),
    errors: Object.freeze(errors),
  });
}

/**
 * Probe all 4 canonical endpoints of a live `factory-monitor` server.
 * @param {{
 *   readonly url?: string;
 *   readonly maxLatencyMs?: number;
 *   readonly fetchImpl?: typeof fetch;
 *   readonly nowMs?: () => number;
 * }} [options]
 */
export async function verifyLiveMonitor(options = {}) {
  const baseUrl = (options.url ?? DEFAULT_VERIFY_URL).replace(/\/+$/u, "");
  const maxLatencyMs = options.maxLatencyMs ?? DEFAULT_MAX_LATENCY_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const nowMs = options.nowMs ?? (() => performance.now());

  const routes = [
    "/",
    "/lane-factory-trends.html",
    "/api/state",
    "/api/bottlenecks",
  ];

  const checks = [];
  for (const route of routes) {
    const start = nowMs();
    try {
      const res = await fetchImpl(`${baseUrl}${route}`, {
        method: "GET",
        signal: AbortSignal.timeout(Math.max(1000, maxLatencyMs * 2)),
      });
      const body = await res.text();
      const latencyMs = Math.max(0, nowMs() - start);
      const probe = { status: res.status, body, latencyMs, maxLatencyMs };
      if (route === "/api/state") {
        checks.push(validateStateJson(probe));
      } else if (route === "/api/bottlenecks") {
        checks.push(validateBottlenecksJson(probe));
      } else {
        checks.push(validateHtmlEndpoint(route, probe));
      }
    } catch (err) {
      const latencyMs = Math.max(0, nowMs() - start);
      checks.push(
        Object.freeze({
          route,
          ok: false,
          status: 0,
          latencyMs: Math.round(latencyMs),
          errors: Object.freeze([
            `request failed: ${err instanceof Error ? err.message : String(err)}`,
          ]),
        }),
      );
    }
  }

  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.length - passed;
  return Object.freeze({
    ok: failed === 0,
    url: baseUrl,
    maxLatencyMs,
    checks: Object.freeze(checks),
    summary: Object.freeze({ passed, failed, total: checks.length }),
  });
}

/**
 * Format the structured verification report as human-readable summary or JSON.
 * @param {Awaited<ReturnType<typeof verifyLiveMonitor>>} report
 * @param {{ readonly json?: boolean }} [options]
 */
export function formatVerifySummary(report, options = {}) {
  if (options.json) {
    return `${JSON.stringify(report, null, 2)}\n`;
  }
  const lines = [
    `Repository automation Live Verification: ${report.ok ? "PASS" : "FAIL"} (${report.summary.passed}/${report.summary.total} checks)`,
    `Target: ${report.url} (latency budget: ${report.maxLatencyMs}ms)`,
    "",
  ];
  for (const check of report.checks) {
    const tag = check.ok ? "PASS" : "FAIL";
    const detail = check.ok ? "ok" : check.errors.join("; ");
    lines.push(
      `[${tag}] ${check.route} (HTTP ${check.status}, ${check.latencyMs}ms) - ${detail}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

const HELP_TEXT = [
  "Usage: node scripts/verify-live.mjs [--url http://127.0.0.1:8775] [--max-latency-ms 5000] [--json]",
  "",
  "Probes /, /lane-factory-trends.html, /api/state, and /api/bottlenecks.",
].join("\n");

async function main() {
  let parsed;
  try {
    parsed = parseVerifyArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(
      `${err instanceof Error ? err.message : String(err)}\n${HELP_TEXT}\n`,
    );
    process.exitCode = 2;
    return;
  }
  if (parsed.help) {
    process.stdout.write(`${HELP_TEXT}\n`);
    return;
  }
  const report = await verifyLiveMonitor({
    url: parsed.url,
    maxLatencyMs: parsed.maxLatencyMs,
  });
  process.stdout.write(formatVerifySummary(report, { json: parsed.json }));
  process.exitCode = report.ok ? 0 : 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
