/**
 * ast-grep structural pattern adapter for `check-static-analysis`.
 */

import fs from "node:fs";
import path from "node:path";

import {
  evaluateStaticAnalysisRatchet,
  parseAstGrepJsonFindings,
} from "#automation-core/checks";

import { runFileScopedRatchet } from "./file-scoped.mjs";
import { AST_GREP_PATTERN } from "./git-snapshots.mjs";
import {
  assertValidJsonPayload,
  resolveTrustedNpmBinary,
  runScanner,
} from "./npm-provisioner.mjs";

const PINNED_AST_GREP_VERSION = "0.51.4";

/**
 * Resolve `ast-grep` config path checking repo root, synced standards, and downloaded standards.
 * @param {string} rootDir
 * @param {string} standardsDir
 * @returns {string}
 */
export function resolveAstGrepConfig(rootDir, standardsDir) {
  const candidates = [
    path.join(rootDir, "sgconfig.yaml"),
    path.join(rootDir, "sgconfig.yml"),
    path.join(rootDir, ".github", "standards", "ast-grep", "sgconfig.yaml"),
    standardsDir
      ? path.join(standardsDir, "components", "ast-grep", "sgconfig.yaml")
      : "",
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) ?? "";
}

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
    command: [
      ...inv.cmd,
      "scan",
      "--config",
      inv.configPath,
      "--json=compact",
      ...targets,
    ],
    cwd,
    env,
    findingsExitCodes: [1],
    parse: ({ stdout }) => {
      assertValidJsonPayload("ast-grep", stdout, "array");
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
  const configPath = resolveAstGrepConfig(rootDir, standardsDir);
  if (!configPath) {
    if (mode === "enforcing") {
      throw new Error(
        "ast-grep enforcing mode requires sgconfig.yaml or standards checkout",
      );
    }
    return evaluateStaticAnalysisRatchet({
      tool: "ast-grep",
      findings: [],
      mode,
      skippedReason: "No sgconfig.yaml configuration found",
    });
  }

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
