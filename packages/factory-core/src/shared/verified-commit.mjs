/**
 * Pure-JS diff parser, path-policy validator, and GraphQL `createCommitOnBranch`
 * payload builder for GitHub-verified signed factory commits.
 * Zero Node builtins, zero filesystem or network I/O.
 */

export const SYMLINK_MODE = "120000";
export const GITLINK_MODE = "160000";
export const EXECUTABLE_MODE = "100755";
export const REGULAR_MODE = "100644";

export const RESTRICTED_PATH_PREFIX_REGEX =
  /^(?:\.github|\.git|\.claude|\.githooks)\//iu;

export const RESTRICTED_EXACT_PATHS = Object.freeze(
  new Set([".gitmodules", ".factory.json", "lefthook.yml", ".lefthook.yml"]),
);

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

/**
 * @typedef {{
 *   readonly oldMode: string;
 *   readonly newMode: string;
 *   readonly status: "A" | "M" | "D" | "T";
 *   readonly path: string;
 * }} StagedDiffEntry
 */

/**
 * Parse `git diff --cached --raw -z --no-renames` output into structured staged entries.
 * Each record has the form `:<oldMode> <newMode> <oldOid> <newOid> <status>\0<path>\0`.
 * @param {string} rawOutput
 * @returns {readonly StagedDiffEntry[]}
 */
export function parseGitRawCachedDiff(rawOutput) {
  const parts = String(rawOutput || "").split("\0");
  /** @type {StagedDiffEntry[]} */
  const entries = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const header = (parts[i] ?? "").trim();
    const filePath = parts[i + 1] ?? "";
    if (!header || !filePath) continue;
    const match =
      /^:([0-7]{6})\s+([0-7]{6})\s+[0-9a-f]+\s+[0-9a-f]+\s+([AMDT])$/u.exec(
        header,
      );
    if (!match) {
      throw new Error(`Unexpected git diff --raw header: ${header}`);
    }
    entries.push(
      Object.freeze({
        oldMode: match[1] ?? "000000",
        newMode: match[2] ?? "000000",
        status: /** @type {"A" | "M" | "D" | "T"} */ (match[3]),
        path: filePath,
      }),
    );
  }
  return Object.freeze(entries);
}

/**
 * Validate staged entries against symlink (`120000`), gitlink (`160000`), traversal,
 * and restricted CI/config path policy.
 * @param {readonly StagedDiffEntry[]} entries
 * @param {{ readonly enforceRestrictedPaths?: boolean }} [options]
 * @returns {{
 *   readonly ok: boolean;
 *   readonly reason: string;
 *   readonly hasExecutableModeChange: boolean;
 * }}
 */
export function validateStagedEntries(entries, options = {}) {
  const enforceRestricted = options.enforceRestrictedPaths !== false;
  if (!Array.isArray(entries) || entries.length === 0) {
    return Object.freeze({
      ok: false,
      reason: "patch contains no valid file entries",
      hasExecutableModeChange: false,
    });
  }

  /** @type {string[]} */
  const blockedPaths = [];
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

    const normalized = entry.path.replace(/^\.\//u, "");
    const segments = normalized.split("/");
    const unsafePath =
      normalized.startsWith("/") ||
      normalized.includes("\\") ||
      segments.includes("..");
    const restrictedPath =
      enforceRestricted &&
      (RESTRICTED_PATH_PREFIX_REGEX.test(normalized) ||
        RESTRICTED_EXACT_PATHS.has(normalized.toLowerCase()));
    if (unsafePath || restrictedPath) {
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

/**
 * Build GraphQL variables for `createCommitOnBranch`.
 * @param {{
 *   readonly repositoryNameWithOwner: string;
 *   readonly branchName: string;
 *   readonly expectedHeadOid: string;
 *   readonly headline: string;
 *   readonly body?: string;
 *   readonly additions?: readonly { readonly path: string; readonly contents: string }[];
 *   readonly deletions?: readonly { readonly path: string }[];
 * }} params
 */
export function buildCreateCommitOnBranchVariables(params) {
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

/**
 * Detect GitHub GraphQL / REST optimistic-concurrency head-OID mismatch errors.
 * @param {string} message
 * @returns {boolean}
 */
export function isExpectedHeadMismatchError(message) {
  const text = String(message || "");
  return /Expected branch to point to|expectedHeadOid|Update is not a fast forward/iu.test(
    text,
  );
}
