export const DEFAULT_PRE_PUSH_GATE_TIMEOUT_MS = 180_000;
export const MAX_PRE_PUSH_GATE_TIMEOUT_MS = 600_000;
export const MAX_PRE_PUSH_GATE_EXCERPT_CHARS = 320;

export const LEFTHOOK_CONFIG_FILENAMES: readonly string[] = Object.freeze([
  "lefthook.yml",
  ".lefthook.yml",
  "lefthook.yaml",
  ".lefthook.yaml",
]);

export const STANDARDS_COMMENT_LINT_REL_PATH = "components/lefthook/comment-lint/comment-lint.sh";

export const PRE_PUSH_GATE_REDACTED_ENV_KEYS: readonly string[] = Object.freeze([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_RUNTIME_TOKEN",
  "ACTIONS_RUNTIME_URL",
  "ACTIONS_RESULTS_URL",
  "ACTIONS_CACHE_URL",
  "INPUT_TOKEN",
  "OPTIONS_JSON",
  "AGENT_CREDENTIAL",
  "CLAUDE_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
]);

const SENSITIVE_ENV_KEY_PATTERN = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY)$/iu;

export type PrePushGateStepKind = "pre-pr-command" | "lefthook-pre-commit" | "comment-lint";

export interface PrePushGateStep {
  readonly kind: PrePushGateStepKind;
  readonly label: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly mandatory: boolean;
}

export interface PrePushGateAvailability {
  readonly fileExists: (filePath: string) => boolean;
  readonly joinPath: (...segments: string[]) => string;
  readonly hasCommand: (binary: string) => boolean;
  readonly hasCommentLintRuntime?: (() => boolean) | undefined;
}

export interface ResolvePrePushGatePlanInput {
  readonly cwd: string;
  readonly prePrCommand?: string | undefined;
  readonly standardsDir?: string | undefined;
  readonly availability: PrePushGateAvailability;
}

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
}

export interface PrePushGateOutcome {
  readonly ok: boolean;
  readonly executedSteps: readonly PrePushGateStepKind[];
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
  redactedKeys: readonly string[] = PRE_PUSH_GATE_REDACTED_ENV_KEYS,
): Readonly<Record<string, string | undefined>> {
  const explicitSet = new Set(redactedKeys.map((key) => key.toUpperCase()));
  const sanitized: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (explicitSet.has(key.toUpperCase()) || SENSITIVE_ENV_KEY_PATTERN.test(key)) {
      continue;
    }
    sanitized[key] = value;
  }
  sanitized.AI_AGENT = "ci";
  return Object.freeze(sanitized);
}

function findCommentLintScript(
  cwd: string,
  standardsDir: string | undefined,
  availability: PrePushGateAvailability,
): string | null {
  const candidates: string[] = [];
  if (standardsDir && standardsDir.trim() !== "") {
    candidates.push(availability.joinPath(standardsDir.trim(), STANDARDS_COMMENT_LINT_REL_PATH));
  }
  candidates.push(availability.joinPath(cwd, STANDARDS_COMMENT_LINT_REL_PATH));
  for (const candidate of candidates) {
    if (availability.fileExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function resolvePrePushGatePlan(
  input: ResolvePrePushGatePlanInput,
): readonly PrePushGateStep[] {
  const configuredCommand = (input.prePrCommand ?? "").trim();
  if (configuredCommand !== "") {
    return Object.freeze([
      Object.freeze({
        kind: "pre-pr-command" as const,
        label: "checks.prePrCommand",
        command: "bash",
        args: Object.freeze(["-c", configuredCommand]),
        mandatory: true,
      }),
    ]);
  }

  const steps: PrePushGateStep[] = [];
  const hasLefthookConfig = LEFTHOOK_CONFIG_FILENAMES.some((name) =>
    input.availability.fileExists(input.availability.joinPath(input.cwd, name)),
  );
  if (hasLefthookConfig && input.availability.hasCommand("lefthook")) {
    steps.push(
      Object.freeze({
        kind: "lefthook-pre-commit" as const,
        label: "lefthook run pre-commit",
        command: "lefthook",
        args: Object.freeze(["run", "pre-commit", "--no-auto-install"]),
        mandatory: false,
      }),
    );
    return Object.freeze(steps);
  }

  const commentLintScript = findCommentLintScript(
    input.cwd,
    input.standardsDir,
    input.availability,
  );
  const runtimeAvailable = input.availability.hasCommentLintRuntime
    ? input.availability.hasCommentLintRuntime()
    : true;
  if (commentLintScript !== null && runtimeAvailable) {
    steps.push(
      Object.freeze({
        kind: "comment-lint" as const,
        label: "comment-lint",
        command: "sh",
        args: Object.freeze([commentLintScript]),
        mandatory: false,
      }),
    );
  }

  return Object.freeze(steps);
}

export function formatPrePushGateFailure(params: {
  readonly step: PrePushGateStep;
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
  const rawDetail = Boolean(params.result.timedOut)
    ? "timed out"
    : params.result.errorMessage
      ? params.result.errorMessage
      : combined || `exited with status ${String(params.result.status ?? "unknown")}`;
  const detail = rawDetail.length > cap ? `${rawDetail.slice(0, cap)}...` : rawDetail;
  return `pre-push verification gate failed (${params.step.label}): ${detail}`;
}

export function runPrePushVerificationGate(params: {
  readonly cwd: string;
  readonly prePrCommand?: string | undefined;
  readonly standardsDir?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly availability: PrePushGateAvailability;
  readonly runner: PrePushGateRunnerPort;
}): PrePushGateOutcome {
  const plan = resolvePrePushGatePlan({
    cwd: params.cwd,
    prePrCommand: params.prePrCommand,
    standardsDir: params.standardsDir,
    availability: params.availability,
  });

  if (plan.length === 0) {
    return Object.freeze({
      ok: true,
      executedSteps: Object.freeze([]),
      skippedReason:
        "no checks.prePrCommand configured and neither lefthook nor comment-lint is available on this runner",
    });
  }

  const env = buildSanitizedGateEnv(params.baseEnv);
  const timeoutMs = normalizePrePushGateTimeoutMs(params.timeoutMs);
  const treeBefore = params.runner.readStagedTreeHash(params.cwd).trim();
  if (treeBefore === "") {
    return Object.freeze({
      ok: false,
      executedSteps: Object.freeze([]),
      rejectedReason: "pre-push verification gate could not verify staged tree immutability",
    });
  }
  const executedSteps: PrePushGateStepKind[] = [];

  for (const step of plan) {
    executedSteps.push(step.kind);
    const result = params.runner.runCommand({
      command: step.command,
      args: step.args,
      cwd: params.cwd,
      env,
      timeoutMs,
    });
    if (result.timedOut || result.status !== 0) {
      return Object.freeze({
        ok: false,
        executedSteps: Object.freeze(executedSteps),
        rejectedReason: formatPrePushGateFailure({ step, result }),
      });
    }
  }

  const treeAfter = params.runner.readStagedTreeHash(params.cwd).trim();
  if (treeAfter === "") {
    return Object.freeze({
      ok: false,
      executedSteps: Object.freeze(executedSteps),
      rejectedReason: "pre-push verification gate could not verify staged tree immutability",
    });
  }
  if (treeAfter !== treeBefore) {
    return Object.freeze({
      ok: false,
      executedSteps: Object.freeze(executedSteps),
      rejectedReason:
        "pre-push verification gate modified staged files; refusing to publish mutated patch",
    });
  }

  return Object.freeze({
    ok: true,
    executedSteps: Object.freeze(executedSteps),
  });
}
