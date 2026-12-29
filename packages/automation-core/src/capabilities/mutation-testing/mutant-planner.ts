import {
  isPlainObject,
  type MutationPartitionRule,
  type MutationTestingConfig,
  omitUndefined,
  type ResolvedAutomationConfig,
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

export function resolveEffectiveMutationSettings(
  config: ResolvedAutomationConfig,
): EffectiveMutationSettings {
  const stageCfg = config.stages["mutation-testing"] ?? config.execution.stages["mutation-testing"];
  const checkNew = config.checks.mutationTesting;
  const checkLegacy = config.checks.mutation;

  const pick = <K extends keyof MutationTestingConfig>(key: K): MutationTestingConfig[K] =>
    stageCfg?.[key] ?? checkNew?.[key] ?? checkLegacy?.[key];

  const setupCommand = pick("setupCommand");
  const coveringTestCommand = pick("coveringTestCommand");
  const mutateGlobs = pick("mutateGlobs") ?? ["**/*"];
  const excludePaths = pick("excludePaths") ?? DEFAULT_MUTATION_EXCLUDES;
  const partitionRules = pick("partitionRules") ?? [];
  const maxMutants = pick("maxMutants") ?? DEFAULT_MAX_MUTANTS;
  const maxMutantsPerPartition = pick("maxMutantsPerPartition") ?? DEFAULT_MAX_PER_PARTITION;
  const timeoutMs = pick("timeoutMs") ?? DEFAULT_TIMEOUT_MS;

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
  if (filePath.includes("\0") || filePath === "" || filePath.startsWith(".git/")) {
    return true;
  }
  return filePath.split("/").some((segment) => segment === "..");
}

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
  if (candidate.oldString.length === 0 || candidate.oldString === candidate.newString) {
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

interface MutantBucket {
  readonly id: string;
  readonly rule: MutationPartitionRule | undefined;
  readonly items: MutantCandidate[];
}

function findPartitionRule(
  mutantPath: string,
  rules: readonly MutationPartitionRule[],
): MutationPartitionRule | undefined {
  const filePath = normalizeRepoPath(mutantPath);
  return rules.find(
    (rule) =>
      rule.paths.some((glob) => globMatchesPath(glob, filePath)) &&
      !(rule.excludePaths ?? []).some((glob) => globMatchesPath(glob, filePath)),
  );
}

function nameBucket(rule: MutationPartitionRule | undefined): string {
  if (rule === undefined) return "default";
  return rule.name ?? `rule-${sha256ShortHex(rule.paths.join("|"), 6)}`;
}

function groupByPartitionRule(
  candidates: readonly MutantCandidate[],
  settings: EffectiveMutationSettings,
): readonly MutantBucket[] {
  const buckets = new Map<string, MutantBucket>();
  for (const mutant of candidates) {
    const rule = findPartitionRule(mutant.path, settings.partitionRules);
    const id = nameBucket(rule);
    const bucket = buckets.get(id) ?? { id, rule, items: [] };
    buckets.set(id, bucket);
    if (bucket.items.length < (rule?.maxMutants ?? settings.maxMutants)) {
      bucket.items.push(mutant);
    }
  }
  return [...buckets.values()];
}

export function partitionMutantCandidates(
  candidates: readonly MutantCandidate[],
  settings: EffectiveMutationSettings,
): readonly PlannedMutationPartition[] {
  const size = settings.maxMutantsPerPartition;
  const partitions: PlannedMutationPartition[] = [];
  const buckets = groupByPartitionRule(candidates.slice(0, settings.maxMutants), settings);
  for (const { id, rule, items } of buckets) {
    const commands = omitUndefined({
      setupCommand: rule?.setupCommand ?? settings.setupCommand,
      coveringTestCommand: rule?.coveringTestCommand ?? settings.coveringTestCommand,
    });
    for (let offset = 0; offset < items.length; offset += size) {
      const chunkSuffix = items.length > size ? `-${Math.floor(offset / size) + 1}` : "";
      partitions.push({
        partitionIndex: partitions.length,
        partitionId: `${id}${chunkSuffix}`,
        ...commands,
        mutants: items.slice(offset, offset + size),
      });
    }
  }
  return partitions;
}

export function firstString(
  record: Readonly<Record<string, unknown>>,
  ...keys: readonly string[]
): string | undefined {
  return keys.map((key) => record[key]).find((value) => typeof value === "string");
}

function parseMutantCandidate(rec: Readonly<Record<string, unknown>>): MutantCandidate {
  const path = firstString(rec, "path") ?? "";
  const line = typeof rec.line === "number" ? Math.trunc(rec.line) : 0;
  const oldString = firstString(rec, "old_string", "oldString") ?? "";
  const newString = firstString(rec, "new_string", "newString") ?? "";
  const explicitInDiff = rec.in_changed_diff ?? rec.inChangedDiff;
  return {
    id:
      firstString(rec, "id")?.trim() ||
      `m-${sha256ShortHex(`${path}:${line}:${oldString}=>${newString}`, 8)}`,
    path: normalizeRepoPath(path),
    line,
    mutator: firstString(rec, "mutator") ?? "custom",
    description: firstString(rec, "description") ?? "Diff mutant",
    oldString,
    newString,
    inChangedDiff: typeof explicitInDiff === "boolean" ? explicitInDiff : true,
  };
}

export function normalizeRawMutantCandidates(raw: unknown): {
  readonly mutants: readonly MutantCandidate[];
  readonly harnessProblems: readonly string[];
} {
  if (!isPlainObject(raw)) return { mutants: [], harnessProblems: [] };
  const rawMutants: readonly unknown[] = Array.isArray(raw.mutants) ? raw.mutants : [];
  const problems: readonly unknown[] = Array.isArray(raw.harness_problems)
    ? raw.harness_problems
    : [];
  return {
    mutants: rawMutants.filter(isPlainObject).map(parseMutantCandidate),
    harnessProblems: problems.filter((v): v is string => typeof v === "string"),
  };
}
