/**
 * Pure parser and verifier for Dependabot commit metadata blocks and PR title/body claims.
 * Zero Node builtins, zero I/O, zero hardcoded org/repo names or numeric IDs.
 */

const METADATA_KEYS = new Set([
  "dependency-name",
  "dependency-version",
  "dependency-type",
  "update-type",
  "dependency-group",
]);

export const BRANCH_TO_POLICY_ECOSYSTEM: Readonly<Record<string, string>> =
  Object.freeze({
    github_actions: "github-actions",
    "github-actions": "github-actions",
    npm_and_yarn: "npm",
    npm: "npm",
    pip: "pip",
    uv: "uv",
    nuget: "nuget",
  });

export interface DependabotUpdate {
  readonly dependencyName: string;
  readonly updateType: string;
  readonly packageEcosystem: string;
  readonly prevVersion: string;
  readonly newVersion: string;
}

function calculateUpdateType(previous: string, next: string): string {
  if (!previous || !next || previous === next) return "";
  const from = previous.replace(/^v/u, "").split(".");
  const to = next.replace(/^v/u, "").split(".");
  if (from[0] !== to[0]) return "version-update:semver-major";
  if (from.length < 2 || to.length < 2 || from[1] !== to[1]) {
    return "version-update:semver-minor";
  }
  return "version-update:semver-patch";
}

/**
 * Parse Dependabot's YAML metadata block and version lines from a commit message + branch.
 */
export function parseDependabotCommitMetadata(
  message: string | null | undefined,
  branch: string | null | undefined,
): readonly DependabotUpdate[] | null {
  const text = String(message ?? "").replaceAll("\r\n", "\n");
  const ref = String(branch ?? "");
  if (!ref.startsWith("dependabot") || ref.length < 11) return null;
  const sep = ref.charAt(10);
  const rawEcosystem = sep ? (ref.split(sep)[1] ?? "") : "";
  const block = /^-{3}\n([\s\S]*?)\n^\.{3}$/mu.exec(text);
  const blockBody = block?.[1];
  if (!blockBody || !rawEcosystem) return null;
  const lines = blockBody.split("\n");
  if (lines.shift() !== "updated-dependencies:") return null;
  const entries: Record<string, string>[] = [];
  for (const line of lines) {
    const field = /^(- | {2})([a-z-]+): (.+)$/u.exec(line);
    const key = field?.[2];
    const rawValue = field?.[3];
    if (!field || !key || rawValue === undefined || !METADATA_KEYS.has(key)) {
      return null;
    }
    if (field[1] === "- ") entries.push({});
    const entry = entries.at(-1);
    if (!entry || key in entry) return null;
    entry[key] = rawValue.trim().replace(/^(['"])(.*)\1$/u, "$2");
  }
  if (entries.length === 0) return null;

  const linked = new Map<
    string,
    { prevVersion: string; newVersion: string }[]
  >();
  for (const line of text.matchAll(
    /^Updates `(\S+)` (?:from (\S+) )?to (\S+)\.?$/gmu,
  )) {
    const name = line[1];
    const nextVer = line[3];
    if (!name || !nextVer) continue;
    linked.set(name, [
      ...(linked.get(name) ?? []),
      { prevVersion: line[2] ?? "", newVersion: nextVer },
    ]);
  }
  const bump = /^Bumps .* from (v?\d[^ ]*) to (v?\d[^ ]*)\.$/mu.exec(text);
  const seen = new Map<string, number>();
  const updates: DependabotUpdate[] = [];
  for (const [index, entry] of entries.entries()) {
    const name = entry["dependency-name"];
    if (!name) return null;
    const nth = seen.get(name) ?? 0;
    seen.set(name, nth + 1);
    const link = linked.get(name)?.[nth];
    const prevVersion =
      link?.prevVersion || (index === 0 ? (bump?.[1] ?? "") : "");
    const newVersion =
      entry["dependency-version"] ||
      link?.newVersion ||
      (index === 0 ? (bump?.[2] ?? "") : "");
    updates.push(
      Object.freeze({
        dependencyName: name,
        updateType:
          entry["update-type"] || calculateUpdateType(prevVersion, newVersion),
        packageEcosystem:
          BRANCH_TO_POLICY_ECOSYSTEM[rawEcosystem] ?? rawEcosystem,
        prevVersion,
        newVersion,
      }),
    );
  }
  return Object.freeze(updates);
}

/**
 * Ensure PR title/body version claims match commit metadata.
 */
export function findMetadataMismatch(
  pr: { readonly title?: string; readonly body?: string },
  updates: readonly {
    readonly dependencyName: string;
    readonly prevVersion: string;
    readonly newVersion: string;
  }[],
): string {
  const body = String(pr.body ?? "");
  const claims = [
    /\bbump (\S+) from (\S+) to (\S+)/iu.exec(String(pr.title ?? "")),
    ...body.matchAll(/^Updates `([^`]+)` from (\S+) to (\S+)\.?[ \t]*$/gmu),
    ...body.matchAll(
      /^\| \[([^\]]+)\]\([^)]*\) \| `([^`]+)` \| `([^`]+)` \|[ \t]*$/gmu,
    ),
  ].filter(Boolean);
  const claimed = new Set(
    claims.map((m) => `${m?.[1]} from ${m?.[2]} to ${m?.[3]}`),
  );
  const actual = new Set<string>();
  for (const update of updates) {
    if (!update.prevVersion || !update.newVersion) {
      return `${update.dependencyName}:missing-versions`;
    }
    actual.add(
      `${update.dependencyName} from ${update.prevVersion} to ${update.newVersion}`,
    );
  }
  for (const entry of actual) {
    if (!claimed.has(entry)) return `unclaimed:${entry}`;
  }
  for (const entry of claimed) {
    if (!actual.has(entry)) return `extra-claim:${entry}`;
  }
  return "";
}

export interface DependabotCommitRecord {
  readonly sha?: string;
  readonly message?: string;
  readonly verified?: boolean;
  readonly verificationReason?: string;
  readonly authorId?: number;
  readonly authorLogin?: string;
  readonly committerId?: number;
  readonly author?: { readonly id?: number; readonly login?: string } | null;
  readonly committer?: { readonly id?: number } | null;
  readonly commit?: {
    readonly message?: string;
    readonly verification?: {
      readonly verified?: boolean;
      readonly reason?: string;
    };
  };
}

/**
 * Verify all commits belong to Dependabot and match headSha.
 */
export function verifyDependabotCommits({
  commits,
  commitsTruncated,
  headSha,
  dependabotLogin,
  expectedDependabotId,
  expectedWebFlowId,
}: {
  readonly commits: readonly DependabotCommitRecord[];
  readonly commitsTruncated?: boolean | undefined;
  readonly headSha: string;
  readonly dependabotLogin: string;
  readonly expectedDependabotId?: number | undefined;
  readonly expectedWebFlowId?: number | undefined;
}): string {
  if (
    commitsTruncated === true ||
    !Array.isArray(commits) ||
    commits.length === 0
  ) {
    return "commits-unavailable-or-truncated";
  }
  const tip = commits.at(-1);
  if (
    !headSha ||
    String(tip?.sha ?? "").toLowerCase() !== headSha.toLowerCase()
  ) {
    return "head-sha-mismatch";
  }
  const lowerLogin = dependabotLogin.toLowerCase();
  for (const commit of commits) {
    const verified =
      commit?.verified ?? commit?.commit?.verification?.verified ?? false;
    const reason = String(
      commit?.verificationReason ?? commit?.commit?.verification?.reason ?? "",
    );
    const authorId = commit?.authorId ?? commit?.author?.id;
    const authorLogin = String(
      commit?.authorLogin ?? commit?.author?.login ?? "",
    ).toLowerCase();
    const committerId = commit?.committerId ?? commit?.committer?.id;
    const authorMatches = Number.isInteger(expectedDependabotId)
      ? authorId === expectedDependabotId
      : authorLogin === lowerLogin;
    const committerMatches = Number.isInteger(expectedWebFlowId)
      ? committerId === expectedWebFlowId
      : true;
    if (
      verified !== true ||
      reason !== "valid" ||
      !authorMatches ||
      !committerMatches
    ) {
      return `unverified-or-non-dependabot-commit:${String(commit?.sha ?? "").slice(0, 7)}`;
    }
  }
  return "";
}
