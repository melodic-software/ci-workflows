/**
 * Credential provider seam for `factory-monitor`:
 * Honors `GH_TOKEN`, `GITHUB_TOKEN`, or `gh-token-exec --optional -- gh auth token`.
 * Never logs or exposes token values.
 */

import { execFileSync } from "node:child_process";

/**
 * Scrub known credential strings and GitHub token shapes from error messages.
 */
export function scrubToken(
  text: string,
  token?: string | null | undefined,
): string {
  let clean = text
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/gu,
      "[REDACTED]",
    )
    .replace(/Bearer\s+\S+/giu, "Bearer [REDACTED]");
  if (typeof token === "string" && token.length >= 6) {
    clean = clean.replaceAll(token, "[REDACTED]");
  }
  return clean;
}

export interface ResolveGitHubTokenOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly execFile?: (
    file: string,
    args: readonly string[],
    options: Record<string, unknown>,
  ) => string;
}

export interface ResolvedGitHubToken {
  readonly token: string | null;
  readonly source: string;
}

/**
 * Resolve an optional GitHub token using `GH_TOKEN` / `GITHUB_TOKEN` or `gh-token-exec`.
 */
export function resolveGitHubToken(
  options: ResolveGitHubTokenOptions = {},
): ResolvedGitHubToken {
  const env = options.env ?? process.env;
  const direct = (env.GH_TOKEN ?? env.GITHUB_TOKEN ?? "").trim();
  if (direct !== "" && !/\s/u.test(direct)) {
    return Object.freeze({ token: direct, source: "env" });
  }

  const runExec =
    options.execFile ??
    ((file: string, args: readonly string[], opts: Record<string, unknown>) =>
      String(execFileSync(file, args, opts)));
  const providerMode = (env.GH_TOKEN_PROVIDER ?? "").trim();
  const args =
    providerMode !== ""
      ? ["--provider", providerMode, "--optional", "--", "gh", "auth", "token"]
      : ["--optional", "--", "gh", "auth", "token"];
  try {
    const out = String(
      runExec("gh-token-exec", args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5000,
      }),
    ).trim();
    if (out !== "" && !/\s/u.test(out)) {
      return Object.freeze({ token: out, source: "gh-token-exec" });
    }
  } catch {
    return Object.freeze({ token: null, source: "unauthenticated" });
  }

  return Object.freeze({ token: null, source: "unauthenticated" });
}
