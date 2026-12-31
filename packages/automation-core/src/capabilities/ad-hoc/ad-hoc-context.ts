import { stripBiDiControlChars } from "#shared/presentation/index.ts";

import {
  type ParsedIssueArtifactRef,
  parseIssueArtifactRef,
  replaceDisallowedControls,
} from "./ad-hoc-artifacts.ts";
import { parseContextRepos, parsePrefetchUrls } from "./ad-hoc-prefetch.ts";

export const AD_HOC_CAPABILITIES = Object.freeze([
  "simplify-code",
  "tidy-code",
  "scan-architecture",
  "doc-ablation",
  "retro-audit",
  "perf-hill-climb",
  "custom",
] as const);
export type AdHocCapability = (typeof AD_HOC_CAPABILITIES)[number];

export const AD_HOC_MODES = Object.freeze(["readonly", "verify", "draft-pr", "pr"] as const);
export type AdHocMode = (typeof AD_HOC_MODES)[number];

export function isAdHocPrMode(mode: string): mode is "draft-pr" | "pr" {
  return mode === "draft-pr" || mode === "pr";
}

export const AD_HOC_ALLOWED_EVENTS = Object.freeze(["workflow_dispatch", "schedule"] as const);
export const MAX_TASK_INSTRUCTIONS_CHARS = 4000;
export const MAX_EXCLUDE_PATHS = 50;
export const MAX_EXCLUDE_PATTERN_CHARS = 200;
export const PERF_HILL_CLIMB_MAX_OPEN_PRS = 1;
export const DEFAULT_DRAFT_PR_MAX_OPEN_PRS = 3;
export const MAX_ALLOWED_OPEN_PRS_CAP = 5;

const CAPABILITY_SET = new Set<string>(AD_HOC_CAPABILITIES);
const MODE_SET = new Set<string>(AD_HOC_MODES);
const EVENT_SET = new Set<string>(AD_HOC_ALLOWED_EVENTS);
const SAFE_BRANCH_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u;
const SAFE_RUN_ID_RE = /^[1-9]\d{0,19}$/u;

function isValidBaseBranch(branch: string): boolean {
  if (!SAFE_BRANCH_TOKEN_RE.test(branch)) return false;
  if (branch.includes("..") || branch.includes("//")) return false;
  if (branch.endsWith("/") || branch.endsWith(".") || branch.endsWith(".lock")) return false;
  return !branch.split("/").some((segment) => segment === "" || segment.startsWith("."));
}

export function parseClosesIssue(raw: string | undefined): {
  readonly issueNumber: number | undefined;
  readonly error: string;
} {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "") return { issueNumber: undefined, error: "" };
  const digits = /^#?([1-9]\d{0,9})$/u.exec(trimmed)?.[1];
  return digits === undefined
    ? {
        issueNumber: undefined,
        error: "closes_issue must be the number of an issue in this repository (`123` or `#123`)",
      }
    : { issueNumber: Number(digits), error: "" };
}

function closesIssueError(
  raw: string | undefined,
  target: { readonly mode: string; readonly baseBranch: string; readonly defaultBranch: string },
): string {
  const { issueNumber, error } = parseClosesIssue(raw);
  if (error || issueNumber === undefined) return error;
  const { mode, baseBranch, defaultBranch } = target;
  if (!isAdHocPrMode(mode)) {
    return 'closes_issue needs mode "draft-pr" or "pr", because only the merge of a pull request closes the issue';
  }
  return baseBranch === defaultBranch
    ? ""
    : `closes_issue needs base_branch "${defaultBranch}", because a merge into another branch closes no issue`;
}

export interface AdHocPrepareInput {
  readonly eventName: string;
  readonly capability: string;
  readonly mode: string;
  readonly hold?: boolean | string | undefined;
  readonly taskInstructions?: string | undefined;
  readonly issueArtifactRef?: string | undefined;
  readonly excludePaths?: string | readonly string[] | undefined;
  readonly contextRepos?: string | readonly string[] | undefined;
  readonly prefetchUrls?: string | readonly string[] | undefined;
  readonly allowedPrefetchHosts?: string | readonly string[] | undefined;
  readonly allowedRawOwners?: readonly string[] | undefined;
  readonly baseBranch?: string | undefined;
  readonly defaultBranch?: string | undefined;
  readonly closesIssue?: string | undefined;
  readonly headSha: string;
  readonly repository: string;
  readonly runId: string;
  readonly maxOpenPrs?: number | string | undefined;
  readonly openPrCount?: number | undefined;
}

type AdHocBranchDiff =
  | {
      readonly compares: string;
      readonly file: string;
      readonly omitted?: string;
      readonly notice: string;
    }
  | { readonly compares: string; readonly unavailable_reason: string };

export interface AdHocContextEnvelope {
  readonly schema_version: 1;
  readonly capability: AdHocCapability;
  readonly mode: AdHocMode;
  readonly hold: boolean;
  readonly base_branch: string;
  readonly head_sha: string;
  readonly target_branch: string;
  readonly exclude_paths: readonly string[];
  readonly context_repos: readonly string[];
  readonly prefetch_urls: readonly string[];
  readonly task_instructions: string;
  readonly capability_instructions_file: string;
  readonly upstream_prompts_sha: string;
  readonly issue_artifact_ref: string;
  readonly untrusted_artifact_file: string;
  readonly max_open_prs: number;
  readonly benchmark_gate: {
    readonly required: boolean;
    readonly min_improvement_pct: number;
    readonly min_sigma: number;
    readonly min_samples: number;
  };
  readonly branch_diff?: AdHocBranchDiff;
}

export interface AdHocPrepareDecision {
  readonly ok: boolean;
  readonly shouldRun: boolean;
  readonly skipReason: string;
  readonly errors: readonly string[];
  readonly context: AdHocContextEnvelope | null;
  readonly parsedArtifactRef: ParsedIssueArtifactRef | null;
}

export function isAdHocCapability(value: string): value is AdHocCapability {
  return CAPABILITY_SET.has(value);
}

export function isAdHocMode(value: string): value is AdHocMode {
  return MODE_SET.has(value);
}

export function sanitizeTaskInstructions(raw: string | undefined): string {
  return replaceDisallowedControls(stripBiDiControlChars(raw ?? ""), " ").trim();
}

function tokenizeExcludeInput(raw: string | readonly string[] | undefined): {
  readonly ok: boolean;
  readonly items: readonly unknown[];
  readonly error: string;
} {
  if (raw === undefined || raw === "") return { ok: true, items: [], error: "" };
  if (Array.isArray(raw)) return { ok: true, items: [...raw], error: "" };
  const trimmed = String(raw).trim();
  if (trimmed === "") return { ok: true, items: [], error: "" };
  if (!trimmed.startsWith("[")) {
    return { ok: true, items: trimmed.split(/[\r\n,]+/u), error: "" };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return Array.isArray(parsed)
      ? { ok: true, items: parsed, error: "" }
      : { ok: false, items: [], error: "exclude-paths JSON must be an array of strings" };
  } catch {
    return { ok: false, items: [], error: "exclude-paths JSON is malformed" };
  }
}

function validateExcludeEntry(item: unknown): {
  readonly ok: boolean;
  readonly value: string;
  readonly error: string;
} {
  if (typeof item !== "string") {
    return { ok: false, value: "", error: "exclude-paths entries must be strings" };
  }
  const cleaned = replaceDisallowedControls(stripBiDiControlChars(item), "")
    .trim()
    .replace(/^\.\//u, "");
  if (cleaned === "") return { ok: true, value: "", error: "" };
  if (cleaned.length > MAX_EXCLUDE_PATTERN_CHARS) {
    return {
      ok: false,
      value: "",
      error: `exclude-paths entry exceeds ${MAX_EXCLUDE_PATTERN_CHARS} characters`,
    };
  }
  const unsafe =
    cleaned.startsWith("/") ||
    cleaned.startsWith("!") ||
    cleaned.includes("\\") ||
    /[{}[\]]/u.test(cleaned) ||
    cleaned.split("/").some((segment) => segment === "..");
  if (unsafe) {
    return {
      ok: false,
      value: "",
      error: `exclude-paths entry must be a safe relative glob (${cleaned})`,
    };
  }
  return { ok: true, value: cleaned, error: "" };
}

export function parseExcludePaths(raw: string | readonly string[] | undefined): {
  readonly ok: boolean;
  readonly paths: readonly string[];
  readonly error: string;
} {
  const tokenized = tokenizeExcludeInput(raw);
  if (!tokenized.ok) return { ok: false, paths: [], error: tokenized.error };
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of tokenized.items) {
    const validated = validateExcludeEntry(item);
    if (!validated.ok) return { ok: false, paths: [], error: validated.error };
    if (validated.value === "" || seen.has(validated.value)) continue;
    seen.add(validated.value);
    normalized.push(validated.value);
    if (normalized.length > MAX_EXCLUDE_PATHS) {
      return {
        ok: false,
        paths: [],
        error: `exclude-paths exceeds maximum of ${MAX_EXCLUDE_PATHS} patterns`,
      };
    }
  }
  return { ok: true, paths: normalized, error: "" };
}

export function resolveMaxOpenPrs(
  capability: AdHocCapability,
  rawOverride: number | string | undefined,
): number {
  if (capability === "perf-hill-climb") return PERF_HILL_CLIMB_MAX_OPEN_PRS;
  if (rawOverride === undefined || rawOverride === "") return DEFAULT_DRAFT_PR_MAX_OPEN_PRS;
  const parsed = typeof rawOverride === "number" ? rawOverride : Number.parseInt(rawOverride, 10);
  if (!Number.isInteger(parsed) || parsed < 1) return DEFAULT_DRAFT_PR_MAX_OPEN_PRS;
  return Math.min(parsed, MAX_ALLOWED_OPEN_PRS_CAP);
}

export function buildAdHocBranchName(capability: AdHocCapability, runId: string): string {
  const safeRunId = SAFE_RUN_ID_RE.test(runId.trim()) ? runId.trim() : "0";
  return `automation/ad-hoc-${capability}-${safeRunId}`;
}

function collectPrepareValidationErrors(params: {
  readonly eventName: string;
  readonly capability: string;
  readonly mode: string;
  readonly baseBranch: string;
  readonly instructions: string;
  readonly excludeError: string;
  readonly refError: string;
  readonly contextReposError: string;
  readonly prefetchUrlsError: string;
  readonly closesIssueError: string;
}): string[] {
  const errors: string[] = [];
  const eventName = params.eventName.trim();
  if (!EVENT_SET.has(eventName)) {
    errors.push(
      `ad-hoc-agent permits only workflow_dispatch or schedule events (got ${eventName || "empty"})`,
    );
  }
  if (!isAdHocCapability(params.capability)) {
    errors.push(
      `Unsupported capability "${params.capability}" (expected one of: ${AD_HOC_CAPABILITIES.join(", ")})`,
    );
  }
  if (!isAdHocMode(params.mode)) {
    errors.push(`Unsupported mode "${params.mode}" (expected one of: ${AD_HOC_MODES.join(", ")})`);
  }
  if (!isValidBaseBranch(params.baseBranch)) {
    errors.push(`Invalid base-branch "${params.baseBranch}"`);
  }
  if (params.excludeError) errors.push(params.excludeError);
  if (params.refError) errors.push(params.refError);
  if (params.contextReposError) errors.push(params.contextReposError);
  if (params.prefetchUrlsError) errors.push(params.prefetchUrlsError);
  if (params.closesIssueError) errors.push(params.closesIssueError);
  if (params.capability === "custom" && params.instructions === "") {
    errors.push('capability "custom" requires non-empty task-instructions');
  }
  if (params.instructions.length > MAX_TASK_INSTRUCTIONS_CHARS) {
    errors.push(
      `task-instructions has ${params.instructions.length} characters, more than the limit of ${MAX_TASK_INSTRUCTIONS_CHARS}. Shorten it, or put the details in an issue artifact and pass issue-artifact-ref`,
    );
  }
  return errors;
}

function parseHoldFlag(raw: boolean | string | undefined): boolean {
  if (typeof raw === "boolean") return raw;
  return (
    String(raw ?? "")
      .trim()
      .toLowerCase() === "true"
  );
}

export function prepareAdHocContext(input: AdHocPrepareInput): AdHocPrepareDecision {
  const capability = input.capability.trim();
  const mode = input.mode.trim();
  const hold = parseHoldFlag(input.hold);
  const baseBranch = (input.baseBranch ?? "main").trim() || "main";
  const excludeParsed = parseExcludePaths(input.excludePaths);
  const refParsed = parseIssueArtifactRef(input.issueArtifactRef, input.repository);
  const contextReposParsed = parseContextRepos(input.contextRepos, input.repository);
  const prefetchUrlsParsed = parsePrefetchUrls(input.prefetchUrls, input.allowedPrefetchHosts, {
    currentRepository: input.repository,
    allowedRawOwners: input.allowedRawOwners,
  });
  const instructions = sanitizeTaskInstructions(input.taskInstructions);
  const errors = collectPrepareValidationErrors({
    eventName: input.eventName,
    capability,
    mode,
    baseBranch,
    instructions,
    excludeError: excludeParsed.error,
    refError: refParsed.error,
    contextReposError: contextReposParsed.error,
    prefetchUrlsError: prefetchUrlsParsed.error,
    closesIssueError: closesIssueError(input.closesIssue, {
      mode,
      baseBranch,
      defaultBranch: input.defaultBranch || "main",
    }),
  });

  if (errors.length > 0 || !isAdHocCapability(capability) || !isAdHocMode(mode)) {
    return {
      ok: false,
      shouldRun: false,
      skipReason: "invalid-input",
      errors,
      context: null,
      parsedArtifactRef: refParsed.ref,
    };
  }

  const maxOpenPrs = resolveMaxOpenPrs(capability, input.maxOpenPrs);
  const openPrCount = Math.max(0, Math.trunc(input.openPrCount ?? 0));
  const prMode = isAdHocPrMode(mode);
  const context: AdHocContextEnvelope = {
    schema_version: 1,
    capability,
    mode,
    hold,
    base_branch: baseBranch,
    head_sha: input.headSha.trim(),
    target_branch: prMode ? buildAdHocBranchName(capability, input.runId) : "",
    exclude_paths: excludeParsed.paths,
    context_repos: contextReposParsed.repos,
    prefetch_urls: prefetchUrlsParsed.urls,
    task_instructions: instructions,
    capability_instructions_file: "",
    upstream_prompts_sha: "",
    issue_artifact_ref: refParsed.ref?.canonical ?? "",
    untrusted_artifact_file: refParsed.ref ? ".automation-context/untrusted-issue-artifact.md" : "",
    max_open_prs: maxOpenPrs,
    benchmark_gate: {
      required: capability === "perf-hill-climb",
      min_improvement_pct: 10,
      min_sigma: 3,
      min_samples: 5,
    },
  };

  if (prMode && openPrCount >= maxOpenPrs) {
    return {
      ok: true,
      shouldRun: false,
      skipReason: `open-pr-limit-reached (${openPrCount}/${maxOpenPrs})`,
      errors: [],
      context,
      parsedArtifactRef: refParsed.ref,
    };
  }

  return {
    ok: true,
    shouldRun: true,
    skipReason: "",
    errors: [],
    context,
    parsedArtifactRef: refParsed.ref,
  };
}
