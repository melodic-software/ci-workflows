import type {
  MutationPartitionRule,
  ResolvedAutomationConfig,
} from "#shared/kernel/index.ts";
import { globMatchesPath, sha256ShortHex } from "#shared/runtime/index.ts";

export interface MutantCandidate {
  readonly id: string;
  readonly path: string;
  readonly line: number;
  readonly mutator: string;
  readonly description: string;
  readonly oldString: string;
  readonly newString: string;
  readonly inChangedDiff: boolean;
}

export interface EffectiveMutationSettings {
  readonly setupCommand?: string | undefined;
  readonly coveringTestCommand?: string | undefined;
  readonly mutateGlobs: readonly string[];
  readonly excludePaths: readonly string[];
  readonly partitionRules: readonly MutationPartitionRule[];
  readonly maxMutants: number;
  readonly maxMutantsPerPartition: number;
  readonly timeoutMs: number;
  readonly hasGateThreshold: false;
}

export interface MutantValidationContext {
  readonly trackedFiles: ReadonlySet<string>;
  readonly fileContents: Readonly<Record<string, string>>;
  readonly settings: EffectiveMutationSettings;
}

export interface MutantValidationResult {
  readonly valid: boolean;
  readonly reason?: string | undefined;
}

export interface PlannedMutationPartition {
  readonly partitionIndex: number;
  readonly partitionId: string;
  readonly setupCommand?: string | undefined;
  readonly coveringTestCommand?: string | undefined;
  readonly mutants: readonly MutantCandidate[];
}

export const DEFAULT_MUTATION_EXCLUDES: readonly string[] = [
  "**/*.test.*",
  "**/*.spec.*",
  "**/*_test.*",
  "**/*Tests.cs",
  "**/*.Tests.ps1",
  "**/*.md",
  "docs/**",
  ".github/**",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
];

const DEFAULT_MAX_MUTANTS = 30;
const DEFAULT_MAX_PER_PARTITION = 10;
const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Resolve mutation commands, path filters, and partition budgets from
 * `stages.mutationTesting` -> `checks.mutationTesting` -> `checks.mutation`.
 */
export function resolveEffectiveMutationSettings(
  config: ResolvedAutomationConfig,
): EffectiveMutationSettings {
  const stageCfg =
    config.stages["mutation-testing"] ??
    config.execution.stages["mutation-testing"];
  const checkNew = config.checks.mutationTesting;
  const checkLegacy = config.checks.mutation;

  const setupCommand =
    stageCfg?.setupCommand ??
    checkNew?.setupCommand ??
    checkLegacy?.setupCommand;
  const coveringTestCommand =
    stageCfg?.coveringTestCommand ??
    checkNew?.coveringTestCommand ??
    checkLegacy?.coveringTestCommand;
  const mutateGlobs = stageCfg?.mutateGlobs ??
    checkNew?.mutateGlobs ??
    checkLegacy?.mutateGlobs ?? ["**/*"];
  const excludePaths =
    stageCfg?.excludePaths ??
    checkNew?.excludePaths ??
    checkLegacy?.excludePaths ??
    DEFAULT_MUTATION_EXCLUDES;
  const partitionRules =
    stageCfg?.partitionRules ??
    checkNew?.partitionRules ??
    checkLegacy?.partitionRules ??
    [];
  const maxMutants =
    stageCfg?.maxMutants ??
    checkNew?.maxMutants ??
    checkLegacy?.maxMutants ??
    DEFAULT_MAX_MUTANTS;
  const maxMutantsPerPartition =
    stageCfg?.maxMutantsPerPartition ??
    checkNew?.maxMutantsPerPartition ??
    checkLegacy?.maxMutantsPerPartition ??
    DEFAULT_MAX_PER_PARTITION;
  const timeoutMs =
    stageCfg?.timeoutMs ??
    checkNew?.timeoutMs ??
    checkLegacy?.timeoutMs ??
    DEFAULT_TIMEOUT_MS;

  return {
    ...(setupCommand === undefined ? {} : { setupCommand }),
    ...(coveringTestCommand === undefined ? {} : { coveringTestCommand }),
    mutateGlobs,
    excludePaths,
    partitionRules,
    maxMutants: Math.max(1, Math.trunc(maxMutants)),
    maxMutantsPerPartition: Math.max(1, Math.trunc(maxMutantsPerPartition)),
    timeoutMs: Math.max(1000, Math.trunc(timeoutMs)),
    hasGateThreshold: false,
  };
}

function normalizeRepoPath(rawPath: string): string {
  return rawPath.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function hasUnsafePathSegments(filePath: string): boolean {
  if (filePath.startsWith("/") || /^[A-Za-z]:/u.test(filePath)) return true;
  if (
    filePath.includes("\0") ||
    filePath === "" ||
    filePath.startsWith(".git/")
  ) {
    return true;
  }
  return filePath.split("/").some((segment) => segment === "..");
}

/** Check include globs and exclusions for a candidate source path. */
export function isPathEligibleForMutation(
  rawPath: string,
  settings: EffectiveMutationSettings,
): boolean {
  const filePath = normalizeRepoPath(rawPath);
  if (hasUnsafePathSegments(filePath)) return false;
  if (settings.excludePaths.some((glob) => globMatchesPath(glob, filePath))) {
    return false;
  }
  return settings.mutateGlobs.some((glob) => globMatchesPath(glob, filePath));
}

function lineNumberAtOffset(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i += 1) {
    if (content.charCodeAt(i) === 10) {
      line += 1;
    }
  }
  return line;
}

/** Validate safety, scope, and unique line-anchored patch replacement for one mutant. */
export function validateMutantCandidate(
  candidate: MutantCandidate,
  context: MutantValidationContext,
): MutantValidationResult {
  const filePath = normalizeRepoPath(candidate.path);
  if (hasUnsafePathSegments(filePath)) {
    return { valid: false, reason: `Unsafe mutant path "${candidate.path}"` };
  }
  if (!context.trackedFiles.has(filePath)) {
    return { valid: false, reason: `Untracked mutant path "${filePath}"` };
  }
  if (!isPathEligibleForMutation(filePath, context.settings)) {
    return {
      valid: false,
      reason: `Path excluded by mutation config "${filePath}"`,
    };
  }
  if (!Number.isInteger(candidate.line) || candidate.line < 1) {
    return {
      valid: false,
      reason: `Invalid target line ${String(candidate.line)}`,
    };
  }
  if (
    candidate.oldString.length === 0 ||
    candidate.oldString === candidate.newString
  ) {
    return {
      valid: false,
      reason: "Mutant edit must make a non-empty code change",
    };
  }

  const content = context.fileContents[filePath];
  if (content === undefined) {
    return { valid: false, reason: `Missing file contents for "${filePath}"` };
  }
  const firstIdx = content.indexOf(candidate.oldString);
  if (firstIdx < 0) {
    return {
      valid: false,
      reason: `Target snippet not found in "${filePath}"`,
    };
  }
  const secondIdx = content.indexOf(candidate.oldString, firstIdx + 1);
  if (secondIdx >= 0) {
    return {
      valid: false,
      reason: `Ambiguous target snippet matched multiple sites in "${filePath}"`,
    };
  }

  const startLine = lineNumberAtOffset(content, firstIdx);
  const endLine = lineNumberAtOffset(
    content,
    firstIdx + Math.max(0, candidate.oldString.length - 1),
  );
  if (candidate.line < startLine || candidate.line > endLine) {
    return {
      valid: false,
      reason: `Matched snippet (${startLine}-${endLine}) does not cover line ${candidate.line}`,
    };
  }
  return { valid: true };
}

/** Apply a previously validated mutant patch purely in memory. */
export function applyValidatedMutantEdit(
  fileContent: string,
  candidate: MutantCandidate,
): {
  readonly applied: boolean;
  readonly content: string;
  readonly reason?: string | undefined;
} {
  const idx = fileContent.indexOf(candidate.oldString);
  if (idx < 0 || fileContent.indexOf(candidate.oldString, idx + 1) >= 0) {
    return {
      applied: false,
      content: fileContent,
      reason: `Cannot apply mutant "${candidate.id}" unambiguously`,
    };
  }
  const mutated =
    fileContent.slice(0, idx) +
    candidate.newString +
    fileContent.slice(idx + candidate.oldString.length);
  return { applied: true, content: mutated };
}

/** Partition bounded mutants by matching `partitionRules` and `maxMutantsPerPartition`. */
export function partitionMutantCandidates(
  candidates: readonly MutantCandidate[],
  settings: EffectiveMutationSettings,
): readonly PlannedMutationPartition[] {
  const bounded = candidates.slice(0, settings.maxMutants);
  interface Bucket {
    readonly id: string;
    readonly rule?: MutationPartitionRule | undefined;
    readonly items: MutantCandidate[];
  }
  const buckets = new Map<string, Bucket>();

  for (const mutant of bounded) {
    const filePath = normalizeRepoPath(mutant.path);
    const matchingRule = settings.partitionRules.find(
      (rule) =>
        rule.paths.some((glob) => globMatchesPath(glob, filePath)) &&
        !(rule.excludePaths ?? []).some((glob) =>
          globMatchesPath(glob, filePath),
        ),
    );
    const key =
      matchingRule !== undefined
        ? (matchingRule.name ??
          `rule-${sha256ShortHex(matchingRule.paths.join("|"), 6)}`)
        : "default";
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      bucket = { id: key, rule: matchingRule, items: [] };
      buckets.set(key, bucket);
    }
    const ruleCap = matchingRule?.maxMutants ?? settings.maxMutants;
    if (bucket.items.length < ruleCap) {
      bucket.items.push(mutant);
    }
  }

  const partitions: PlannedMutationPartition[] = [];
  for (const bucket of buckets.values()) {
    const setupCommand = bucket.rule?.setupCommand ?? settings.setupCommand;
    const coveringTestCommand =
      bucket.rule?.coveringTestCommand ?? settings.coveringTestCommand;
    for (
      let offset = 0;
      offset < bucket.items.length;
      offset += settings.maxMutantsPerPartition
    ) {
      const slice = bucket.items.slice(
        offset,
        offset + settings.maxMutantsPerPartition,
      );
      const chunkSuffix =
        bucket.items.length > settings.maxMutantsPerPartition
          ? `-${Math.floor(offset / settings.maxMutantsPerPartition) + 1}`
          : "";
      partitions.push({
        partitionIndex: partitions.length,
        partitionId: `${bucket.id}${chunkSuffix}`,
        ...(setupCommand === undefined ? {} : { setupCommand }),
        ...(coveringTestCommand === undefined ? {} : { coveringTestCommand }),
        mutants: slice,
      });
    }
  }
  return partitions;
}

/** Normalize raw JSON mutants from `mutation-test.schema.json`. */
export function normalizeRawMutantCandidates(raw: unknown): {
  readonly mutants: readonly MutantCandidate[];
  readonly harnessProblems: readonly string[];
} {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { mutants: [], harnessProblems: [] };
  }
  const obj = raw as Readonly<Record<string, unknown>>;
  const rawMutants = Array.isArray(obj.mutants) ? obj.mutants : [];
  const mutants: MutantCandidate[] = [];
  for (let i = 0; i < rawMutants.length; i += 1) {
    const entry = rawMutants[i];
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      continue;
    }
    const rec = entry as Readonly<Record<string, unknown>>;
    const pathVal = typeof rec.path === "string" ? rec.path : "";
    const lineVal = typeof rec.line === "number" ? Math.trunc(rec.line) : 0;
    const oldVal =
      typeof rec.old_string === "string"
        ? rec.old_string
        : typeof rec.oldString === "string"
          ? rec.oldString
          : "";
    const newVal =
      typeof rec.new_string === "string"
        ? rec.new_string
        : typeof rec.newString === "string"
          ? rec.newString
          : "";
    const explicitInDiff = rec.in_changed_diff ?? rec.inChangedDiff;
    mutants.push({
      id:
        typeof rec.id === "string" && rec.id.trim().length > 0
          ? rec.id.trim()
          : `m-${sha256ShortHex(`${pathVal}:${lineVal}:${oldVal}=>${newVal}`, 8)}`,
      path: normalizeRepoPath(pathVal),
      line: lineVal,
      mutator: typeof rec.mutator === "string" ? rec.mutator : "custom",
      description:
        typeof rec.description === "string" ? rec.description : "Diff mutant",
      oldString: oldVal,
      newString: newVal,
      inChangedDiff:
        typeof explicitInDiff === "boolean" ? explicitInDiff : true,
    });
  }
  const problems = Array.isArray(obj.harness_problems)
    ? obj.harness_problems.filter((v): v is string => typeof v === "string")
    : [];
  return { mutants, harnessProblems: problems };
}
