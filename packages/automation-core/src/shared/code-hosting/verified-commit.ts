export const SYMLINK_MODE = "120000";
export const GITLINK_MODE = "160000";
export const EXECUTABLE_MODE = "100755";
export const REGULAR_MODE = "100644";

export const RESTRICTED_ROOT_DIRECTORIES = Object.freeze([
  ".github",
  ".git",
  ".claude",
  ".githooks",
]);
export const RESTRICTED_PATH_PREFIX_REGEX = new RegExp(
  `^(?:${RESTRICTED_ROOT_DIRECTORIES.map((dir) => dir.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|")})/`,
  "iu",
);

export const RESTRICTED_EXACT_PATHS: ReadonlySet<string> = Object.freeze(
  new Set([".gitmodules", "automation.json", "lefthook.yml", ".lefthook.yml"]),
);

const AGENT_INSTRUCTION_BASENAMES: ReadonlySet<string> = Object.freeze(
  new Set([
    "claude.md",
    "claude.local.md",
    "agents.md",
    "gemini.md",
    "copilot.md",
    ".cursorrules",
    ".windsurfrules",
    ".clinerules",
  ]),
);

const NESTED_CLAUDE_SEGMENT_RE = /(?:^|\/)\.claude(?:\/|$)/iu;

const DEPENDENCY_MANIFEST_BASENAMES: ReadonlySet<string> = Object.freeze(
  new Set([
    "package.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "packages.lock.json",
    "go.mod",
    "go.sum",
    "cargo.toml",
    "cargo.lock",
    "pyproject.toml",
    "uv.lock",
  ]),
);

export function isRestrictedPath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\//u, "");
  return (
    RESTRICTED_PATH_PREFIX_REGEX.test(`${normalized}/`) ||
    RESTRICTED_EXACT_PATHS.has(normalized.toLowerCase())
  );
}

export function isAgentInstructionPath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\//u, "").toLowerCase();
  if (!normalized) return false;
  if (NESTED_CLAUDE_SEGMENT_RE.test(normalized)) return true;
  const base = normalized.split("/").pop() ?? "";
  return AGENT_INSTRUCTION_BASENAMES.has(base);
}

export function isDisallowedCheckpointPath(path: string): boolean {
  return isRestrictedPath(path) || isAgentInstructionPath(path);
}

function isDependencyManifestPath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\//u, "").toLowerCase();
  const base = normalized.split("/").pop() ?? "";
  return DEPENDENCY_MANIFEST_BASENAMES.has(base) || base.endsWith(".csproj");
}

export const CREATE_COMMIT_ON_BRANCH_MUTATION = `mutation CreateVerifiedCommit($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) {
    commit {
      oid
      signature {
        isValid
      }
    }
  }
}`;

export type StagedDiffStatus = "A" | "M" | "D" | "T";

export interface StagedDiffEntry {
  readonly oldMode: string;
  readonly newMode: string;
  readonly status: StagedDiffStatus;
  readonly path: string;
}

export interface StageValidationOptions {
  readonly enforceRestrictedPaths?: boolean | undefined;
  readonly disallowAgentInstructions?: boolean | undefined;
  readonly disallowDependencyManifests?: boolean | undefined;
}

export interface StageValidationResult {
  readonly ok: boolean;
  readonly reason: string;
  readonly hasExecutableModeChange: boolean;
}

export interface CommitAdditionInput {
  readonly path: string;
  readonly contents: string;
}

export interface CommitDeletionInput {
  readonly path: string;
}

export interface CreateCommitOnBranchParams {
  readonly repositoryNameWithOwner: string;
  readonly branchName: string;
  readonly expectedHeadOid: string;
  readonly headline: string;
  readonly body?: string | undefined;
  readonly additions?: readonly CommitAdditionInput[] | undefined;
  readonly deletions?: readonly CommitDeletionInput[] | undefined;
}

export interface CreateCommitOnBranchVariables {
  readonly input: {
    readonly branch: {
      readonly repositoryNameWithOwner: string;
      readonly branchName: string;
    };
    readonly expectedHeadOid: string;
    readonly message: {
      readonly headline: string;
      readonly body?: string;
    };
    readonly fileChanges: {
      readonly additions?: readonly CommitAdditionInput[];
      readonly deletions?: readonly CommitDeletionInput[];
    };
  };
}

export function parseGitRawCachedDiff(rawOutput: string): readonly StagedDiffEntry[] {
  const parts = String(rawOutput || "").split("\0");
  const entries: StagedDiffEntry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const header = (parts[i] ?? "").trim();
    const filePath = parts[i + 1] ?? "";
    if (!header || !filePath) {
      continue;
    }
    const match = /^:([0-7]{6})\s+([0-7]{6})\s+[0-9a-f]+\s+[0-9a-f]+\s+([AMDT])$/u.exec(header);
    if (!match) {
      throw new Error(`Unexpected git diff --raw header: ${header}`);
    }
    entries.push(
      Object.freeze({
        oldMode: match[1] ?? "000000",
        newMode: match[2] ?? "000000",
        status: match[3] as StagedDiffStatus,
        path: filePath,
      }),
    );
  }
  return Object.freeze(entries);
}

function isBlockedEntryPath(filePath: string, options: StageValidationOptions): boolean {
  const enforceRestricted = options.enforceRestrictedPaths ?? true;
  const normalized = filePath.replace(/^\.\//u, "");
  const segments = normalized.split("/");
  const unsafePath =
    normalized.startsWith("/") || normalized.includes("\\") || segments.includes("..");
  const restrictedPath = enforceRestricted && isRestrictedPath(normalized);
  const instructionPath =
    Boolean(options.disallowAgentInstructions) && isAgentInstructionPath(normalized);
  const manifestPath =
    Boolean(options.disallowDependencyManifests) && isDependencyManifestPath(normalized);
  return unsafePath || restrictedPath || instructionPath || manifestPath;
}

export function validateStagedEntries(
  entries: readonly StagedDiffEntry[],
  options: StageValidationOptions = {},
): StageValidationResult {
  if (!Array.isArray(entries) || entries.length === 0) {
    return Object.freeze({
      ok: false,
      reason: "patch contains no valid file entries",
      hasExecutableModeChange: false,
    });
  }

  const blockedPaths: string[] = [];
  let hasExecutableModeChange = false;

  for (const entry of entries) {
    if (entry.oldMode === SYMLINK_MODE || entry.newMode === SYMLINK_MODE) {
      return Object.freeze({
        ok: false,
        reason: `patch contains symlink mode ${SYMLINK_MODE} (${entry.path})`,
        hasExecutableModeChange: false,
      });
    }
    if (entry.oldMode === GITLINK_MODE || entry.newMode === GITLINK_MODE) {
      return Object.freeze({
        ok: false,
        reason: `patch contains gitlink mode ${GITLINK_MODE} (${entry.path})`,
        hasExecutableModeChange: false,
      });
    }
    if (
      entry.status !== "D" &&
      entry.newMode === EXECUTABLE_MODE &&
      entry.oldMode !== EXECUTABLE_MODE
    ) {
      hasExecutableModeChange = true;
    }
    if (isBlockedEntryPath(entry.path, options)) {
      blockedPaths.push(entry.path);
    }
  }

  if (blockedPaths.length > 0) {
    return Object.freeze({
      ok: false,
      reason: `patch touches restricted CI/config path(s): ${blockedPaths.join(", ")}`,
      hasExecutableModeChange: false,
    });
  }

  return Object.freeze({
    ok: true,
    reason: "",
    hasExecutableModeChange,
  });
}

export function buildCreateCommitOnBranchVariables(
  params: CreateCommitOnBranchParams,
): CreateCommitOnBranchVariables {
  const additions = params.additions ?? [];
  const deletions = params.deletions ?? [];
  const fileChanges = {
    ...(additions.length > 0 ? { additions } : {}),
    ...(deletions.length > 0 ? { deletions } : {}),
  };
  const body = typeof params.body === "string" ? params.body.trim() : "";
  return Object.freeze({
    input: Object.freeze({
      branch: Object.freeze({
        repositoryNameWithOwner: params.repositoryNameWithOwner,
        branchName: params.branchName,
      }),
      expectedHeadOid: params.expectedHeadOid,
      message: Object.freeze({
        headline: params.headline,
        ...(body ? { body } : {}),
      }),
      fileChanges: Object.freeze(fileChanges),
    }),
  });
}

export function isExpectedHeadMismatchError(message: string): boolean {
  const text = String(message || "");
  return /Expected branch to point to|expectedHeadOid|Update is not a fast forward/iu.test(text);
}
