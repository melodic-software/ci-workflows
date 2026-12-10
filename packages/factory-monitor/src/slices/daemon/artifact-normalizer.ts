/**
 * Pure OTel artifact JSONL record normalizer for `slices/daemon`.
 * Normalizes `tokenUsage`/`usage` (including `cacheCreation`), string or object
 * `credential` metadata (never raw secrets), stop/fallback/handoff/waste fields,
 * turns, models, and AI eval/maintenance spend categories into canonical `lane-outcome` records.
 */

const SAFE_CREDENTIAL_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,99}$/u;
const SECRET_VALUE_PREFIXES = [
  /^sk-/iu,
  /^gh[pousr]_/u,
  /^github_pat_/u,
  /^AIza/u,
  /^xox[baprs]-/u,
  /^eyJ/u,
];
const NON_OUTCOME_EVENT_KINDS = new Set([
  "e2e-lead-time",
  "pr-ci-hold",
  "merge-queue",
  "concurrency-sample",
  "pr-merge",
  "perf-check",
  "runner-queue-wait",
  "main-branch-ci",
  "main-branch-coverage",
  "kpi-rollup",
]);
const AI_MAINTENANCE_LANES = new Set([
  "upstream-apply-changelog",
  "post-merge-test-mutation",
  "maintenance-tidy-code-upkeep",
  "maintenance-scan-architecture",
  "maintenance-measure-skill-edit",
]);
const AI_EVAL_LANES = new Set(["pr-run-plugin-evals"]);

function asObj(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readNonNegNum(...values: unknown[]): number | undefined {
  for (const val of values) {
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      return val;
    }
  }
  return undefined;
}

function readTrimmedStr(...values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === "string" && val.trim() !== "") {
      return val.trim();
    }
  }
  return undefined;
}

function sanitizeCredentialToken(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!SAFE_CREDENTIAL_PATTERN.test(trimmed)) return undefined;
  if (SECRET_VALUE_PREFIXES.some((re) => re.test(trimmed))) return undefined;
  return trimmed;
}

function normalizeCredential(rec: Record<string, unknown>): string | undefined {
  const raw = rec.credential;
  if (typeof raw === "string") {
    return sanitizeCredentialToken(raw);
  }
  const obj = asObj(raw);
  if (obj) {
    return (
      sanitizeCredentialToken(obj.secret) ??
      sanitizeCredentialToken(obj.role) ??
      sanitizeCredentialToken(obj.kind)
    );
  }
  return (
    sanitizeCredentialToken(rec.credentialSecretName) ??
    sanitizeCredentialToken(rec.credential_secret_name)
  );
}

function normalizeModels(
  rec: Record<string, unknown>,
): readonly string[] | undefined {
  const seen = new Set<string>();
  if (Array.isArray(rec.models)) {
    for (const item of rec.models) {
      if (typeof item === "string" && item.trim() !== "") {
        seen.add(item.trim());
      }
    }
  } else if (typeof rec.model === "string" && rec.model.trim() !== "") {
    seen.add(rec.model.trim());
  }
  return seen.size > 0 ? Object.freeze([...seen].slice(0, 8)) : undefined;
}

/**
 * Normalize artifact JSONL records so `tokenUsage`, `cacheCreation`, `credential`,
 * waste/stop/handoff fields, turns, and models feed canonical KPI rollups cleanly.
 */
export function normalizeArtifactRecord(
  rec: Record<string, unknown>,
): Record<string, unknown> {
  if (Array.isArray(rec.resourceSpans)) return rec;
  if (typeof rec.kind === "string" && NON_OUTCOME_EVENT_KINDS.has(rec.kind)) {
    return rec;
  }

  const tokenUsage = asObj(rec.tokenUsage);
  const existingUsage = asObj(rec.usage);
  const isOutcomeLike =
    rec.kind === "lane-outcome" ||
    tokenUsage !== null ||
    existingUsage !== null ||
    rec.credential !== undefined;
  if (!isOutcomeLike) return rec;

  const input = readNonNegNum(
    existingUsage?.input,
    existingUsage?.inputTokens,
    existingUsage?.input_tokens,
    tokenUsage?.input,
    tokenUsage?.inputTokens,
    tokenUsage?.input_tokens,
    rec.inputTokens,
  );
  const output = readNonNegNum(
    existingUsage?.output,
    existingUsage?.outputTokens,
    existingUsage?.output_tokens,
    tokenUsage?.output,
    tokenUsage?.outputTokens,
    tokenUsage?.output_tokens,
    rec.outputTokens,
  );
  const cacheRead = readNonNegNum(
    existingUsage?.cacheRead,
    existingUsage?.cacheReadTokens,
    existingUsage?.cache_read_input_tokens,
    tokenUsage?.cacheRead,
    tokenUsage?.cacheReadTokens,
    tokenUsage?.cache_read_input_tokens,
    rec.cacheReadTokens,
  );
  const cacheCreation = readNonNegNum(
    existingUsage?.cacheCreation,
    existingUsage?.cacheCreationTokens,
    existingUsage?.cache_creation_input_tokens,
    tokenUsage?.cacheCreation,
    tokenUsage?.cacheCreationTokens,
    tokenUsage?.cache_creation_input_tokens,
    rec.cacheCreationTokens,
    rec.cache_creation_input_tokens,
  );
  const hasUsage =
    existingUsage !== null ||
    tokenUsage !== null ||
    input !== undefined ||
    output !== undefined ||
    cacheRead !== undefined ||
    cacheCreation !== undefined;

  const costUsd = readNonNegNum(rec.costUsd, rec.cost_usd, tokenUsage?.costUsd);
  const credential = normalizeCredential(rec);
  const stopReason = readTrimmedStr(rec.stopReason, rec.stop_reason);
  const fallbackReason = readTrimmedStr(
    rec.fallbackReason,
    rec.fallback_reason,
  );
  const failureClass = readTrimmedStr(
    rec.failureClass,
    rec.failure_class,
    rec.class,
  );
  const handoffReason = readTrimmedStr(rec.handoffReason, rec.handoff_reason);
  const handoff = typeof rec.handoff === "boolean" ? rec.handoff : undefined;
  const turns = readNonNegNum(rec.turns, rec.num_turns);
  const maxTurns = readNonNegNum(rec.maxTurns, rec.max_turns);
  const models = normalizeModels(rec);

  const laneLower =
    typeof rec.lane === "string" ? rec.lane.trim().toLowerCase() : "";
  const inferredCategory =
    rec.spendCategory === undefined && rec.category === undefined
      ? AI_EVAL_LANES.has(laneLower)
        ? "evals"
        : AI_MAINTENANCE_LANES.has(laneLower)
          ? "maintenance"
          : undefined
      : undefined;

  const next: Record<string, unknown> = { ...rec };
  delete next.credential;
  next.kind = typeof rec.kind === "string" ? rec.kind : "lane-outcome";
  if (hasUsage) {
    next.usage = Object.freeze({
      input: input ?? 0,
      output: output ?? 0,
      cacheRead: cacheRead ?? 0,
      ...(cacheCreation !== undefined ? { cacheCreation } : {}),
    });
  }
  if (costUsd !== undefined) next.costUsd = costUsd;
  if (credential !== undefined) next.credential = credential;
  if (stopReason !== undefined) next.stopReason = stopReason;
  if (fallbackReason !== undefined) next.fallbackReason = fallbackReason;
  if (failureClass !== undefined) next.failureClass = failureClass;
  if (handoff !== undefined) next.handoff = handoff;
  if (handoffReason !== undefined) next.handoffReason = handoffReason;
  if (turns !== undefined) next.turns = turns;
  if (maxTurns !== undefined) next.maxTurns = maxTurns;
  if (models !== undefined) next.models = models;
  if (inferredCategory !== undefined) next.spendCategory = inferredCategory;

  return Object.freeze(next);
}
