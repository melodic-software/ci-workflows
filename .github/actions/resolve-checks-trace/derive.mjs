#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/u;
const FALLBACK_SPAN_ID = "0000000000000001";
const FALLBACK_TRACE_ID = "00000000000000000000000000000001";

export function parseTraceparent(raw) {
  if (typeof raw !== "string") return null;
  const match = TRACEPARENT_PATTERN.exec(raw.trim().toLowerCase());
  if (match === null) return null;
  const [, version, traceId, spanId, traceFlags] = match;
  if (version === "ff" || /^0{32}$/u.test(traceId) || /^0{16}$/u.test(spanId)) {
    return null;
  }
  return {
    traceId,
    spanId,
    traceFlags,
    traceparent: `${version}-${traceId}-${spanId}-${traceFlags}`,
  };
}

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function buildDerivedContext(traceId, rawSpanId, traceFlags) {
  const spanId = /^0{16}$/u.test(rawSpanId) ? FALLBACK_SPAN_ID : rawSpanId;
  return {
    traceId,
    spanId,
    traceFlags,
    traceparent: `00-${traceId}-${spanId}-${traceFlags}`,
  };
}

export function deriveChecksTrace({ traceparent = "", runId = "", runAttempt = 1, stage = "" }) {
  const existing = parseTraceparent(traceparent);
  if (existing !== null) {
    return existing;
  }
  const normalizedRunId = String(runId || "").trim() || "automation-run";
  const parsedAttempt = Number.parseInt(String(runAttempt || "1"), 10);
  const attempt = Number.isInteger(parsedAttempt) && parsedAttempt >= 1 ? parsedAttempt : 1;
  const normalizedStage = String(stage || "").trim() || "execution";
  const digest = sha256Hex(`${normalizedRunId}:${String(attempt)}:${normalizedStage}`);
  const rawTraceId = digest.slice(0, 32);
  const traceId = /^0{32}$/u.test(rawTraceId) ? FALLBACK_TRACE_ID : rawTraceId;
  return buildDerivedContext(traceId, digest.slice(32, 48), "01");
}

function main() {
  const trace = deriveChecksTrace({
    traceparent: process.env.INPUT_TRACEPARENT || "",
    runId: process.env.GITHUB_RUN_ID || "1",
    runAttempt: process.env.GITHUB_RUN_ATTEMPT || "1",
    stage: process.env.INPUT_STAGE || "automation",
  });
  const startTimeMs = String(Date.now());
  const outputFile = process.env.GITHUB_OUTPUT;
  if (outputFile) {
    fs.appendFileSync(
      outputFile,
      `traceparent=${trace.traceparent}\nstart-time-ms=${startTimeMs}\n`,
      "utf8",
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
