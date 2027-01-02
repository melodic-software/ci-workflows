import path from "node:path";

import { parseSqruffJsonFindings, SYNTAX_ERROR_CODE } from "#automation-core/checks";
import { shellQuote } from "#scripts/merge-action-options";

import { everyFinding } from "./file-findings.mjs";
import { runConfiguredFileScopedRatchet } from "./file-scoped.mjs";
import { assertValidJsonPayload, runScanner } from "./npm-provisioner.mjs";
import { readInstallerVersion, resolvePinnedTool } from "./pinned-tool.mjs";
import { requireStandardsFile } from "./standards-config.mjs";

const INSTALLER = path.join(import.meta.dirname, "../install-sqruff.sh");
export const SQRUFF = { binary: "sqruff", version: readInstallerVersion(INSTALLER) };
const SHARED_CONFIG = "components/lefthook/sqruff.cfg";
const SQRUFF_CONFIG_FILES = [
  ".sqruff",
  ".sqruffignore",
  ".sqlfluff",
  ".sqlfluffignore",
  "pyproject.toml",
];
const isSqruffConfig = (file) => SQRUFF_CONFIG_FILES.includes(path.posix.basename(file));

const describeFix = (file) =>
  `Fix: run \`sqruff --config "$STANDARDS_DIR/${SHARED_CONFIG}" fix -- ${shellQuote(file)}\` with STANDARDS_DIR set to a checkout of melodic-software/standards, and correct by hand what it leaves. If the file is not in the ANSI dialect, first set it in a .sqruff file at the repository root: [sqruff], then dialect = <name>. Not a fix: a noqa comment, or switching a rule off.`;

const UNLEXABLE_CODE = "LXR";
const isUnreadable = ({ code }) => code === UNLEXABLE_CODE || code === SYNTAX_ERROR_CODE;

const UNREADABLE_FIX =
  "sqruff could not read this file completely, so it can miss other mistakes in it. Fix: correct the SQL at this place. If the file starts with a byte order mark, remove the mark. If the file is not in the configured dialect (ANSI by default), set it in a .sqruff file at the repository root: [sqruff], then dialect = <name>. If sqruff cannot read the file even so, exclude it with the reason in automation.json: checks.staticAnalysis.tools.sqruff.exclude. Either setting counts once it is on the base branch, so merge it first. Not a fix: a noqa comment.";

function withFixOncePerFile(findings) {
  const described = new Set();
  return findings.map((finding) => {
    const { file, message } = finding;
    const fix = isUnreadable(finding) ? UNREADABLE_FIX : describeFix(file);
    const key = JSON.stringify([file, fix]);
    if (described.has(key)) return finding;
    described.add(key);
    return { ...finding, message: `${message} ${fix}` };
  });
}

function runSqruff(cwd, targets, standardsDir, env) {
  if (targets.length === 0) return [];
  const findings = runScanner({
    tool: "sqruff",
    command: [
      ...resolvePinnedTool(SQRUFF, env, () => undefined),
      "--config",
      requireStandardsFile("sqruff", standardsDir, SHARED_CONFIG),
      "lint",
      "--format",
      "json",
      "--",
      ...targets,
    ],
    cwd,
    env,
    findingsExitCodes: [1],
    parse: ({ status, stdout, stderr }) => {
      const hasOnlyWarnings = status === 0;
      if (hasOnlyWarnings) return [];
      assertValidJsonPayload("sqruff", stdout, "object", stderr);
      return parseSqruffJsonFindings(stdout, cwd);
    },
  });
  return withFixOncePerFile(findings);
}

export function checkSqruff(ctx) {
  return runConfiguredFileScopedRatchet(ctx, {
    tool: "sqruff",
    isConfig: isSqruffConfig,
    heldToBase: everyFinding,
    isUnreadable,
    emptyMessage: "No SQL files found",
    scanDir: (cwd, targets) => runSqruff(cwd, targets, ctx.standardsDir, ctx.env),
  });
}
