import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const TELEMETRY_KEYS = [
  "task-name",
  "capability",
  "provider",
  "harness",
  "task-result",
  "failure-class",
  "handoff",
  "handoff-reason",
  "fallback-reason",
  "stop-reason",
  "parent-traceparent",
  "credential",
  "models",
  "turns",
  "max-turns",
  "effort",
  "duration-ms",
  "input-tokens",
  "output-tokens",
  "cache-read-tokens",
  "cache-creation-tokens",
  "cost-usd",
  "harness-problems",
  "artifact-name",
  "file-stem",
  "include-rollup",
  "retention-days",
] as const;

export function unpackTelemetryPayload(
  rawJson: string | undefined,
): Record<string, string> {
  const trimmed = (rawJson ?? "").trim();
  const parsed: unknown = trimmed === "" ? {} : JSON.parse(trimmed);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("payload-json must be a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const key of TELEMETRY_KEYS) {
    const val = record[key];
    out[key] =
      val === undefined || val === null
        ? ""
        : typeof val === "string"
          ? val
          : String(val);
  }
  return out;
}

export function main(env: NodeJS.ProcessEnv = process.env): number {
  const unpacked = unpackTelemetryPayload(env.TELEMETRY_PAYLOAD_JSON);
  if (env.GITHUB_OUTPUT) {
    const nonce = crypto.randomBytes(8).toString("hex");
    const lines: string[] = [];
    for (const [key, value] of Object.entries(unpacked)) {
      if (value.includes("\n") || value.includes("\r")) {
        const delim = `__PAT_${nonce}__`;
        lines.push(`${key}<<${delim}\n${value}\n${delim}`);
      } else {
        lines.push(`${key}=${value}`);
      }
    }
    fs.appendFileSync(env.GITHUB_OUTPUT, `${lines.join("\n")}\n`, "utf8");
  }
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = main();
}
