import { spawnSync } from "node:child_process";

export function normalizeBaseBranchName(rawBaseRef) {
  const trimmed = String(rawBaseRef || "").trim();
  if (!trimmed) return "";
  return trimmed.startsWith("refs/heads/") ? trimmed.slice("refs/heads/".length) : trimmed;
}

export function resolveGitBaseRef(rootDir, rawBaseRef) {
  const trimmed = String(rawBaseRef || "").trim();
  if (!trimmed) return "";
  const normalized = normalizeBaseBranchName(trimmed);
  if (!normalized) return "";
  const candidates =
    trimmed.startsWith("refs/") && !trimmed.startsWith("refs/heads/")
      ? [trimmed]
      : [
          `refs/remotes/origin/${normalized}`,
          `origin/${normalized}`,
          normalized,
          ...(trimmed.startsWith("refs/heads/") ? [trimmed] : []),
        ];
  for (const candidate of candidates) {
    const check = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`], {
      cwd: rootDir,
      stdio: "ignore",
    });
    if (check.status === 0) return candidate;
  }
  return "";
}

export function resolveDiffBaseRef(rootDir, resolvedBaseRef) {
  if (!resolvedBaseRef) return "";
  const mergeBase = spawnSync("git", ["merge-base", resolvedBaseRef, "HEAD"], {
    cwd: rootDir,
    encoding: "utf8",
  });
  if (mergeBase.status === 0) {
    const sha = mergeBase.stdout.trim();
    if (sha) return sha;
  }
  const secondParent = spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD^2^{commit}"], {
    cwd: rootDir,
    stdio: "ignore",
  });
  if (secondParent.status === 0) {
    const firstParent = spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD^1^{commit}"], {
      cwd: rootDir,
      encoding: "utf8",
    });
    if (firstParent.status === 0) {
      const sha = firstParent.stdout.trim();
      if (sha) return sha;
    }
  }
  return resolvedBaseRef;
}
