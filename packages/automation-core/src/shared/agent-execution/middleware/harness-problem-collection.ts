import path from "node:path";

import type { HarnessProblemEntry } from "#shared/kernel/index.ts";
import {
  disclosesSecurityFinding,
  filtersSecurityDisclosures,
} from "#shared/presentation/index.ts";
import {
  deduplicateHarnessProblems,
  formatHarnessProblemText,
  HARNESS_PROBLEMS_SINK_RELATIVE_PATH,
  type HarnessProblemInput,
  isHarnessProblemInput,
  readHarnessProblemsJsonlFile,
  sanitizeHarnessProblemV1,
} from "#shared/telemetry/index.ts";

import { scrubCredentials } from "../security.ts";
import { asRecord } from "../stream-state.ts";
import type { ExecutionContext } from "./types.ts";

const ZERO_TURN_STDERR_MAX_CHARS = 220;

export function readMidRunHarnessProblems(
  workingDir: string,
  scrubText?: (text: string) => string,
  withhold?: (text: string) => boolean,
): readonly HarnessProblemEntry[] {
  return readHarnessProblemsJsonlFile(
    workingDir,
    HARNESS_PROBLEMS_SINK_RELATIVE_PATH,
    undefined,
    scrubText,
    withhold,
  );
}

function sanitizeStructuredProblemEntry(
  entry: unknown,
  secretsToScrub: readonly string[],
  withhold: (text: string) => boolean,
): HarnessProblemEntry | null {
  if (typeof entry === "string") {
    const scrubbed = scrubCredentials(entry, secretsToScrub).trim();
    return scrubbed === "" || withhold(scrubbed) ? null : scrubbed;
  }
  if (!isHarnessProblemInput(entry)) return null;
  const fields = scrubProblemFields(entry, secretsToScrub);
  if (withhold(`${fields.tool ?? ""} ${fields.subject ?? ""} ${fields.summary}`)) return null;
  return sanitizeHarnessProblemV1({ ...entry, ...fields });
}

function readStructuredHarnessProblems(
  output: unknown,
  secretsToScrub: readonly string[],
  withhold: (text: string) => boolean,
): readonly HarnessProblemEntry[] {
  const raw = asRecord(output)?.harness_problems;
  if (!Array.isArray(raw)) return [];
  const entries: HarnessProblemEntry[] = [];
  for (const entry of raw) {
    const cleaned = sanitizeStructuredProblemEntry(entry, secretsToScrub, withhold);
    if (cleaned !== null) entries.push(cleaned);
  }
  return entries;
}

interface TrustedProblemMeta {
  readonly runId?: string | undefined;
  readonly stage?: string | undefined;
}

function scrubProblemFields(
  entry: HarnessProblemInput,
  secretsToScrub: readonly string[],
  trustedMeta?: TrustedProblemMeta,
) {
  const scrubField = (value: unknown) =>
    typeof value === "string" ? scrubCredentials(value, secretsToScrub) : undefined;
  return {
    summary: scrubCredentials(entry.summary, secretsToScrub),
    tool: scrubField(entry.tool),
    subject: scrubField(entry.subject),
    runId: scrubField(trustedMeta?.runId ?? entry.runId),
    stage: scrubField(trustedMeta?.stage ?? entry.stage),
    recordedAt: scrubField(entry.recordedAt),
  };
}

function scrubProblemEntry(
  entry: HarnessProblemEntry,
  secretsToScrub: readonly string[],
  trustedMeta?: TrustedProblemMeta,
): HarnessProblemEntry {
  return typeof entry === "string"
    ? scrubCredentials(entry, secretsToScrub)
    : Object.freeze({ ...entry, ...scrubProblemFields(entry, secretsToScrub, trustedMeta) });
}

function zeroTurnExitProblems(
  ctx: ExecutionContext,
  withhold: (text: string) => boolean,
): readonly string[] {
  const resp = ctx.transportResponse;
  if (
    resp === undefined ||
    resp.exitCode === 0 ||
    resp.timedOut ||
    (ctx.parsedStream?.turnsUsed ?? 0) > 0
  ) {
    return [];
  }
  const lines = resp.stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const line = lines.find((entry) => /error\b/iu.test(entry)) ?? lines[0];
  if (line !== undefined && withhold(line)) return [];
  return [
    line === undefined
      ? `harness exited with status ${resp.exitCode} before its first turn and wrote nothing to stderr`
      : `harness exited with status ${resp.exitCode} before its first turn: ${line.slice(0, ZERO_TURN_STDERR_MAX_CHARS)}`,
  ];
}

export function collectScrubbedProblems(
  ctx: ExecutionContext,
  passDropped: boolean,
  scrubbedOutput: unknown,
): readonly HarnessProblemEntry[] {
  const structuredProblemSource =
    scrubbedOutput === undefined ? ctx.parsedStream?.structuredOutput : scrubbedOutput;
  const scrub = (text: string): string => scrubCredentials(text, ctx.secretsToScrub);
  const withhold = filtersSecurityDisclosures(ctx.stage) ? disclosesSecurityFinding : () => false;
  const mcpSink = ctx.prepared.harnessProblemsSinkPath;
  const mcpProblems = mcpSink
    ? readHarnessProblemsJsonlFile(
        path.dirname(mcpSink),
        path.basename(mcpSink),
        undefined,
        scrub,
        withhold,
      )
    : [];
  const trustedMeta = { runId: ctx.runId, stage: ctx.stage };
  const deterministic: HarnessProblemEntry[] = [
    ...(ctx.transportResponse?.outputCut
      ? ["the harness output passed the size cap and was cut"]
      : []),
    ...(passDropped ? ["the leg did not succeed, so its passing review is not used"] : []),
    ...ctx.workspaceViolations,
    ...ctx.extraProblems,
    ...zeroTurnExitProblems(ctx, withhold),
    ...(ctx.schemaValidationError === undefined ? [] : [ctx.schemaValidationError]),
    ...(ctx.parsedStream?.harnessProblems ?? []),
  ]
    .map((entry) => scrubProblemEntry(entry, ctx.secretsToScrub))
    .filter((entry) => !withhold(formatHarnessProblemText(entry)));
  const agentReported: HarnessProblemEntry[] = [
    ...mcpProblems,
    ...readMidRunHarnessProblems(ctx.invocation.workingDir, scrub, withhold),
    ...readStructuredHarnessProblems(structuredProblemSource, ctx.secretsToScrub, withhold),
  ].map((entry) => scrubProblemEntry(entry, ctx.secretsToScrub, trustedMeta));
  return deduplicateHarnessProblems([...deterministic, ...agentReported]);
}
