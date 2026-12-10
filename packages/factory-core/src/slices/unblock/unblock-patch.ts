/**
 * Pure patch path/mode validator for staged unblock diffs.
 * Zero Node builtins, zero I/O.
 */

const RESTRICTED_PATCH_PREFIX = /^(?:\.github|\.git|\.claude|\.githooks)\//i;
const RESTRICTED_PATCH_EXACT = new Set([
  ".gitmodules",
  ".factory.json",
  "lefthook.yml",
  ".lefthook.yml",
]);

export interface UnblockPatchValidation {
  readonly allowed: boolean;
  readonly blockedPaths: readonly string[];
  readonly reason: string;
}

export function validateUnblockPatch({
  stagedPaths,
  summary = "",
}: {
  readonly stagedPaths: readonly string[];
  readonly summary?: string;
}): UnblockPatchValidation {
  if (/\b120000\b/.test(String(summary))) {
    return Object.freeze({
      allowed: false,
      blockedPaths: Object.freeze([]),
      reason: "patch contains symlink mode 120000",
    });
  }
  const paths = Array.isArray(stagedPaths)
    ? stagedPaths.map((p) => String(p)).filter(Boolean)
    : [];
  if (paths.length === 0) {
    return Object.freeze({
      allowed: false,
      blockedPaths: Object.freeze([]),
      reason: "patch contains no valid file entries",
    });
  }
  const blocked: string[] = [];
  for (const raw of paths) {
    const normalized = raw.replace(/^\.\//, "");
    const segments = normalized.split("/");
    if (
      normalized.startsWith("/") ||
      normalized.includes("\\") ||
      segments.includes("..") ||
      RESTRICTED_PATCH_PREFIX.test(normalized) ||
      RESTRICTED_PATCH_EXACT.has(normalized.toLowerCase())
    ) {
      blocked.push(raw);
    }
  }
  if (blocked.length > 0) {
    return Object.freeze({
      allowed: false,
      blockedPaths: Object.freeze(blocked),
      reason: `patch touches restricted CI/config path(s): ${blocked.join(", ")}`,
    });
  }
  return Object.freeze({
    allowed: true,
    blockedPaths: Object.freeze([]),
    reason: "",
  });
}
