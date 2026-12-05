#!/usr/bin/env node
/**
 * Fleet-safe static-analysis ratchet orchestrator for `factory-checks.yml`.
 * Supports single-tool (`--tool` / `STATIC_ANALYSIS_TOOL`) and single-pass batched
 * (`--tools=osv-scanner,biome,ruff,knip,vulture` / `STATIC_ANALYSIS_TOOLS`) execution
 * sharing one `git ls-files`, one `git diff`, and one base-ref resolution.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { STATIC_ANALYSIS_TOOLS } from "../../../packages/factory-core/src/slices/checks/index.mjs";
import { checkBiome } from "./tools/biome.mjs";
import {
  createRepoSnapshot,
  resolveGitBaseRef,
} from "./tools/git-snapshots.mjs";
import { checkKnip } from "./tools/knip.mjs";
import { checkOsvScanner } from "./tools/osv.mjs";
import { checkRuff } from "./tools/ruff.mjs";
import { checkVulture } from "./tools/vulture.mjs";

export { resolveGitBaseRef };

const ACTION_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOL_RUNNERS = new Map([
  ["osv-scanner", checkOsvScanner],
  ["biome", checkBiome],
  ["ruff", checkRuff],
  ["knip", checkKnip],
  ["vulture", checkVulture],
]);

/** @param {string} rootDir @param {string} configPath */
function loadRatchetConfigDocument(rootDir, configPath) {
  const abs = path.resolve(rootDir, configPath);
  if (!fs.existsSync(abs)) return {};
  const toolsObj = JSON.parse(fs.readFileSync(abs, "utf8"))?.tools;
  if (!toolsObj || typeof toolsObj !== "object") return {};
  /** @type {Record<string, { readonly maxFindings?: number; readonly mode?: "auto" | "enforcing" | "advisory" }>} */
  const out = {};
  for (const [tool, entry] of Object.entries(toolsObj)) {
    if (!entry || typeof entry !== "object") continue;
    out[tool] = {
      maxFindings:
        typeof entry.maxFindings === "number" ? entry.maxFindings : undefined,
      mode:
        entry.mode === "enforcing" ||
        entry.mode === "advisory" ||
        entry.mode === "auto"
          ? entry.mode
          : undefined,
    };
  }
  return out;
}

/** @param {string | undefined} raw @returns {"enforcing" | "advisory" | undefined} */
function normalizeExplicitMode(raw) {
  const trimmed = String(raw || "").trim();
  return trimmed === "enforcing" || trimmed === "advisory"
    ? trimmed
    : undefined;
}

/**
 * Parse requested tools from CLI flags (`--tools=...` / `--tool=...`) or env vars.
 * @param {readonly string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]}
 */
export function parseRequestedTools(argv, env = process.env) {
  let raw = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--tools=") || arg.startsWith("--tool=")) {
      raw = arg.slice(arg.indexOf("=") + 1);
    } else if ((arg === "--tools" || arg === "--tool") && i + 1 < argv.length) {
      raw = argv[++i] ?? "";
    }
  }
  if (!raw) {
    raw = (env.STATIC_ANALYSIS_TOOLS || env.STATIC_ANALYSIS_TOOL || "").trim();
  }
  const seen = new Set();
  /** @type {string[]} */
  const tools = [];
  for (const part of raw.split(",")) {
    const tool = part.trim();
    if (!tool) continue;
    if (!STATIC_ANALYSIS_TOOLS.includes(/** @type {any} */ (tool))) {
      throw new Error(`unsupported tool "${tool}"`);
    }
    if (!seen.has(tool)) {
      seen.add(tool);
      tools.push(tool);
    }
  }
  if (tools.length === 0) throw new Error(`unsupported tool "${raw}"`);
  return tools;
}

/**
 * Run one or more static-analysis tools in a single pass sharing one git snapshot.
 * @param {Record<string, any>} opts
 */
export function runStaticAnalysisBatch(opts) {
  const rootDir = path.resolve(opts.rootDir || process.cwd());
  const env = opts.env || process.env;
  const ratchetDoc = loadRatchetConfigDocument(
    rootDir,
    opts.ratchetConfig || ".github/static-analysis-ratchets.json",
  );
  const snapshot =
    opts.tools.length > 0
      ? createRepoSnapshot(rootDir, opts.baseRef || "")
      : null;
  const standardsDir = (opts.standardsDir || "").trim();
  const includePlugins = opts.includePlugins !== false;

  /** @type {Record<string, any>} */
  const resultsByTool = {};
  let allOk = true;

  for (const tool of opts.tools) {
    const runner = TOOL_RUNNERS.get(tool);
    if (!runner) throw new Error(`unsupported tool "${tool}"`);
    const ratchetCfg = ratchetDoc[tool] ?? {};
    const mode =
      normalizeExplicitMode(opts.modesByTool?.[tool]) ??
      normalizeExplicitMode(opts.mode) ??
      ratchetCfg.mode ??
      "auto";
    try {
      const result = runner({
        rootDir,
        env,
        mode,
        maxFindings: ratchetCfg.maxFindings,
        snapshot,
        standardsDir,
        includePlugins,
        actionDir: ACTION_DIR,
      });
      resultsByTool[tool] = result;
      if (!result.ok) allOk = false;
    } catch (error) {
      if (!opts.isolateErrors) throw error;
      const message = error instanceof Error ? error.message : String(error);
      allOk = false;
      resultsByTool[tool] = {
        tool,
        ok: false,
        mode,
        skipped: false,
        blockingFindings: [],
        advisoryFindings: [],
        report: { summary: `execution error: ${message}` },
        summaryMarkdown: `### ${tool} (${mode})\n\n- **Status:** fail\n- **Error:** ${message}\n`,
        errorMessage: message,
      };
    }
  }
  return { ok: allOk, orderedTools: [...opts.tools], resultsByTool, snapshot };
}

/**
 * Run a single static-analysis tool check with shrinking-ratchet evaluation against `rootDir`.
 * @param {Record<string, any>} opts
 */
export function runStaticAnalysisCheck(opts) {
  return runStaticAnalysisBatch({
    ...opts,
    tools: [opts.tool],
    isolateErrors: false,
  }).resultsByTool[opts.tool];
}

/** @param {string} tool */
const envKeyForTool = (tool) => tool.toUpperCase().replaceAll("-", "_");

function main() {
  /** @type {string[]} */
  let requestedTools;
  try {
    requestedTools = parseRequestedTools(process.argv.slice(2), process.env);
  } catch (error) {
    process.stderr.write(
      `check-static-analysis: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(2);
  }

  const activeTools = requestedTools.filter(
    (tool) =>
      process.env[`STATIC_ANALYSIS_ENABLED_${envKeyForTool(tool)}`] !== "false",
  );
  const defaultMode = normalizeExplicitMode(process.env.STATIC_ANALYSIS_MODE);
  /** @type {Record<string, "enforcing" | "advisory">} */
  const modesByTool = {};
  for (const tool of activeTools) {
    const explicit = normalizeExplicitMode(
      process.env[`STATIC_ANALYSIS_MODE_${envKeyForTool(tool)}`],
    );
    if (explicit) modesByTool[tool] = explicit;
  }

  const batch = runStaticAnalysisBatch({
    tools: activeTools,
    rootDir: process.env.ROOT_DIR || process.cwd(),
    ...(defaultMode ? { mode: defaultMode } : {}),
    modesByTool,
    baseRef: process.env.BASE_REF || "",
    standardsDir: process.env.STANDARDS_DIR || "",
    includePlugins: process.env.INCLUDE_PLUGINS !== "false",
    ratchetConfig:
      process.env.RATCHET_CONFIG || ".github/static-analysis-ratchets.json",
    isolateErrors: requestedTools.length > 1,
  });

  if (process.env.GITHUB_OUTPUT) {
    const lines = STATIC_ANALYSIS_TOOLS.map((tool) => {
      const res = batch.resultsByTool[tool];
      return `${tool}-outcome=${!res ? "skipped" : res.ok ? "success" : "failure"}`;
    });
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `${lines.join("\n")}\n`,
      "utf8",
    );
  }

  for (const tool of batch.orderedTools) {
    const result = batch.resultsByTool[tool];
    if (process.env.GITHUB_STEP_SUMMARY && result.summaryMarkdown) {
      fs.appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `${result.summaryMarkdown}\n`,
        "utf8",
      );
    }
    if (result.errorMessage) {
      process.stderr.write(`[error] ${tool}: ${result.errorMessage}\n`);
    }
    for (const item of result.blockingFindings) {
      process.stderr.write(
        `[error] ${item.file}${item.line ? `:${String(item.line)}` : ""}: [${item.code}] ${item.message}\n`,
      );
    }
    for (const item of result.advisoryFindings.slice(0, 25)) {
      process.stdout.write(
        `[advisory] ${item.file}${item.line ? `:${String(item.line)}` : ""}: [${item.code}] ${item.message}\n`,
      );
    }
    process.stdout.write(
      `${tool} (${result.mode}): ${result.report.summary}.\n`,
    );
  }

  if (!batch.ok) process.exit(1);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
