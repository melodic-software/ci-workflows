/**
 * ast-grep structural pattern adapter for `check-static-analysis`.
 */

import { parseAstGrepJsonFindings } from "#automation-core/checks";

import { runFileScopedRatchet } from "./file-scoped.mjs";
import { AST_GREP_PATTERN } from "./git-snapshots.mjs";
import { assertValidJsonPayload, resolveTrustedNpmBinary, runScanner } from "./npm-provisioner.mjs";
import { requireStandardsConfig } from "./standards-config.mjs";

const PINNED_AST_GREP_VERSION = "0.51.4";
export const AST_GREP = { binary: "ast-grep", version: PINNED_AST_GREP_VERSION };

/**
 * Execute `ast-grep scan --config <cfg> --json=compact` over `targets` in `cwd`.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {{ readonly cmd: readonly string[]; readonly configPath: string }} inv
 * @param {NodeJS.ProcessEnv} env
 */
function runAstGrep(cwd, targets, inv, env) {
  if (targets.length === 0) return [];
  return runScanner({
    tool: "ast-grep",
    command: [...inv.cmd, "scan", "--config", inv.configPath, "--json=compact", "--", ...targets],
    cwd,
    env,
    findingsExitCodes: [1],
    parse: ({ stdout, stderr }) => {
      assertValidJsonPayload("ast-grep", stdout, "array", stderr);
      return parseAstGrepJsonFindings(stdout, cwd);
    },
  });
}

/**
 * Run ast-grep structural check against `ctx.rootDir` using the shared snapshot.
 * @param {Record<string, any>} ctx
 */
export function checkAstGrep(ctx) {
  const { rootDir, env, mode, maxFindings, snapshot, standardsDir } = ctx;
  /** @type {{ readonly cmd: readonly string[]; readonly configPath: string } | null} */
  let inv = null;
  return runFileScopedRatchet({
    tool: "ast-grep",
    rootDir,
    mode,
    maxFindings,
    snapshot,
    filePattern: AST_GREP_PATTERN,
    emptyMessage: "No JS/TS files found for ast-grep",
    scanDir: (cwd, targets) => {
      if (!inv) {
        const configPath = requireStandardsConfig(
          "ast-grep",
          standardsDir,
          "components/ast-grep/sgconfig.yaml",
        );
        const cmd = resolveTrustedNpmBinary(
          "ast-grep",
          `@ast-grep/cli@${PINNED_AST_GREP_VERSION}`,
          env,
        );
        inv = { cmd, configPath };
      }
      return runAstGrep(cwd, targets, inv, env);
    },
  });
}
