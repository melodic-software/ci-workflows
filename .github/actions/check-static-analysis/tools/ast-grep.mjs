import fs from "node:fs";
import path from "node:path";

import { parseAstGrepJsonFindings } from "#automation-core/checks";
import workflowYaml from "#scripts/workflow-yaml";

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

const AST_GREP_DIR = "components/ast-grep";
const YAML_DOCUMENT_MARKER = /^(?:---|\.\.\.)(?=\s|$)/mu;
const REPORT = "report";
const NEW_ONLY = "new-only";
const fallbackGateForLegacyStandards = (code) =>
  code.startsWith("positive-condition-first-") ? NEW_ONLY : undefined;

function parseRule(document, file, lineOffset) {
  try {
    return workflowYaml.parseWorkflow(document);
  } catch (cause) {
    if (!(cause instanceof workflowYaml.WorkflowYamlError)) throw cause;
    const { lineNumber, message } = cause;
    const detail =
      lineNumber === undefined
        ? message
        : message.replace(`line ${lineNumber}:`, `line ${lineOffset + lineNumber}:`);
    throw new Error(`${file}: ${detail}`, { cause });
  }
}

function readRuleGates(standardsDir) {
  const gates = new Map();
  const files = fs.globSync(`${AST_GREP_DIR}/rules/**/*.{yaml,yml}`, { cwd: standardsDir });
  for (const file of files) {
    const source = fs.readFileSync(path.join(standardsDir, file), "utf8");
    let lineOffset = 0;
    for (const document of source.split(YAML_DOCUMENT_MARKER)) {
      const rule = parseRule(document, file, lineOffset);
      lineOffset += document.split("\n").length - 1;
      const gate = rule?.metadata?.gate;
      if (gate === undefined) continue;
      if (gate !== REPORT && gate !== NEW_ONLY) {
        throw new Error(
          `${file} has invalid metadata.gate ${JSON.stringify(gate)} for ${rule.id}. Set it to ${REPORT} or ${NEW_ONLY}.`,
        );
      }
      gates.set(rule.id, gate);
    }
  }
  return gates;
}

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
  const gateFor = ({ code }) => inv.gates.get(code) ?? fallbackGateForLegacyStandards(code);
  return runFileScopedRatchet({
    tool: "ast-grep",
    rootDir,
    mode,
    maxFindings,
    snapshot,
    filePattern: AST_GREP_PATTERN,
    heldToBase: (finding) => gateFor(finding) === NEW_ONLY,
    reportOnly: (finding) => gateFor(finding) === REPORT,
    emptyMessage: "No files in a language with ast-grep rules",
    scanDir: (cwd, targets) => {
      if (!inv) {
        const configPath = requireStandardsConfig(
          "ast-grep",
          standardsDir,
          `${AST_GREP_DIR}/sgconfig.yaml`,
        );
        const gates = readRuleGates(standardsDir);
        const cmd = resolveTrustedNpmBinary(AST_GREP, env);
        inv = { cmd, configPath, gates };
      }
      return runAstGrep(cwd, targets, inv, env);
    },
  });
}
