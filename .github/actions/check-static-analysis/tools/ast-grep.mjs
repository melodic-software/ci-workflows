import { parseAstGrepJsonFindings } from "#automation-core/checks";

import { runFileScopedRatchet } from "./file-scoped.mjs";
import { AST_GREP_PATTERN } from "./git-snapshots.mjs";
import { assertValidJsonPayload, resolveTrustedNpmBinary, runScanner } from "./npm-provisioner.mjs";
import { requireStandardsConfig } from "./standards-config.mjs";

const PINNED_AST_GREP_VERSION = "0.51.4";
export const AST_GREP = {
  binary: "ast-grep",
  npmPackage: "@ast-grep/cli",
  version: PINNED_AST_GREP_VERSION,
};

const isPositiveConditionFirst = ({ code }) => code.startsWith("positive-condition-first-");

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

export function checkAstGrep(ctx) {
  const { rootDir, env, mode, maxFindings, snapshot, standardsDir } = ctx;
  let inv = null;
  return runFileScopedRatchet({
    tool: "ast-grep",
    rootDir,
    mode,
    maxFindings,
    snapshot,
    filePattern: AST_GREP_PATTERN,
    heldToBase: isPositiveConditionFirst,
    emptyMessage: "No files in a language with ast-grep rules",
    scanDir: (cwd, targets) => {
      if (!inv) {
        const configPath = requireStandardsConfig(
          "ast-grep",
          standardsDir,
          "components/ast-grep/sgconfig.yaml",
        );
        const cmd = resolveTrustedNpmBinary(AST_GREP, env);
        inv = { cmd, configPath };
      }
      return runAstGrep(cwd, targets, inv, env);
    },
  });
}
