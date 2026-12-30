export const DEFAULT_PRE_PUSH_GATE_TIMEOUT_MS = 180_000;
export const MAX_PRE_PUSH_GATE_TIMEOUT_MS = 600_000;
export const MAX_PRE_PUSH_GATE_EXCERPT_CHARS = 320;

export const DEFAULT_PRE_PUSH_GATE_ENV_ALLOWLIST: readonly string[] = Object.freeze([
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "CI",
  "TERM",
  "NODE_PATH",
]);

export interface PrePushGateExecutionResult {
  readonly status: number | null;
  readonly timedOut?: boolean | undefined;
  readonly stdout: string;
  readonly stderr: string;
  readonly errorMessage?: string | undefined;
}

export interface PrePushGateRunnerPort {
  readonly runCommand: (params: {
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly timeoutMs: number;
  }) => PrePushGateExecutionResult;
  readonly readStagedTreeHash: (cwd: string) => string;
  readonly hasWorktreeDiffFromIndex?: ((cwd: string) => boolean) | undefined;
}

export interface PrePushGateOutcome {
  readonly ok: boolean;
  readonly skippedReason?: string | undefined;
  readonly rejectedReason?: string | undefined;
}

export function normalizePrePushGateTimeoutMs(raw?: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_PRE_PUSH_GATE_TIMEOUT_MS;
  }
  return Math.min(MAX_PRE_PUSH_GATE_TIMEOUT_MS, Math.max(1000, Math.trunc(raw)));
}

export function buildSanitizedGateEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  allowlist: readonly string[] = DEFAULT_PRE_PUSH_GATE_ENV_ALLOWLIST,
): Readonly<Record<string, string | undefined>> {
  const allowed = new Set(allowlist);
  const sanitized: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (allowed.has(key) && value !== undefined) {
      sanitized[key] = value;
    }
  }
  sanitized.AI_AGENT = "ci";
  sanitized.GIT_NO_REPLACE_OBJECTS = "1";
  return Object.freeze(sanitized);
}

export function formatPrePushGateFailure(params: {
  readonly result: PrePushGateExecutionResult;
  readonly maxExcerptChars?: number | undefined;
}): string {
  const cap = params.maxExcerptChars ?? MAX_PRE_PUSH_GATE_EXCERPT_CHARS;
  const combined = `${params.result.stderr}\n${params.result.stdout}`
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 4)
    .join("; ");
  const rawDetail = params.result.timedOut
    ? "timed out"
    : params.result.errorMessage
      ? params.result.errorMessage
      : combined || `exited with status ${String(params.result.status ?? "unknown")}`;
  const detail = rawDetail.length > cap ? `${rawDetail.slice(0, cap)}...` : rawDetail;
  return `pre-push verification gate failed (checks.prePrCommand): ${detail}`;
}

function verifyTreeAndWorktreeImmutability(
  cwd: string,
  treeBefore: string,
  runner: PrePushGateRunnerPort,
): string | null {
  const treeAfter = runner.readStagedTreeHash(cwd).trim();
  if (treeAfter === "") {
    return "pre-push verification gate could not verify staged tree immutability";
  }
  if (treeAfter !== treeBefore) {
    return "pre-push verification gate modified staged files; refusing to publish mutated patch";
  }
  if (runner.hasWorktreeDiffFromIndex?.(cwd)) {
    return "pre-push verification gate modified tracked worktree files; refusing to publish unverified index";
  }
  return null;
}

export function runPrePushVerificationGate(params: {
  readonly cwd: string;
  readonly prePrCommand?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly runner: PrePushGateRunnerPort;
}): PrePushGateOutcome {
  const command = (params.prePrCommand ?? "").trim();
  if (command === "") {
    return Object.freeze({
      ok: true,
      skippedReason:
        "nothing was checked before the push, because automation.json sets no checks.prePrCommand",
    });
  }

  const env = buildSanitizedGateEnv(params.baseEnv);
  const timeoutMs = normalizePrePushGateTimeoutMs(params.timeoutMs);
  const treeBefore = params.runner.readStagedTreeHash(params.cwd).trim();
  if (treeBefore === "") {
    return Object.freeze({
      ok: false,
      rejectedReason: "pre-push verification gate could not verify staged tree immutability",
    });
  }

  const result = params.runner.runCommand({
    command: "bash",
    args: ["-c", command],
    cwd: params.cwd,
    env,
    timeoutMs,
  });
  if (result.timedOut || result.status !== 0) {
    return Object.freeze({ ok: false, rejectedReason: formatPrePushGateFailure({ result }) });
  }

  const immutabilityFailure = verifyTreeAndWorktreeImmutability(
    params.cwd,
    treeBefore,
    params.runner,
  );
  if (immutabilityFailure !== null) {
    return Object.freeze({
      ok: false,
      rejectedReason: immutabilityFailure,
    });
  }

  return Object.freeze({
    ok: true,
  });
}
