/**
 * Go `golangci-lint` complexity and quality adapter for `check-static-analysis`.
 */

import fs from "node:fs";
import path from "node:path";

import {
  evaluateStaticAnalysisRatchet,
  parseGolangciJsonFindings,
} from "#automation-core/checks";

import { assumeAlreadyPresent, warn } from "./baseline.mjs";
import {
  GO_MODULE_PATTERN,
  GO_PATTERN,
  SKIP_DIRS_PATTERN,
  withBaseTree,
} from "./git-snapshots.mjs";
import {
  assertValidJsonPayload,
  hasCommand,
  runScanner,
} from "./npm-provisioner.mjs";

/**
 * Resolve `golangci-lint` config precedence: synced complexity config, downloaded standards
 * complexity preset, repo root `.golangci.yml`, or standards root `.golangci.yml`.
 * @param {string} rootDir
 * @param {string} standardsDir
 * @returns {string}
 */
export function resolveGolangciConfig(rootDir, standardsDir) {
  const candidates = [
    path.join(
      rootDir,
      ".github",
      "standards",
      "go-analysis",
      "golangci-complexity.yml",
    ),
    standardsDir
      ? path.join(
          standardsDir,
          "components",
          "go-analysis",
          "golangci-complexity.yml",
        )
      : "",
    path.join(rootDir, ".golangci.yml"),
    path.join(rootDir, ".golangci.yaml"),
    standardsDir ? path.join(standardsDir, ".golangci.yml") : "",
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) ?? "";
}

/**
 * Resolve verified `golangci-lint` binary from PATH or cached RUNNER_TEMP tool bins.
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function resolveGolangciBinary(env) {
  if (hasCommand("golangci-lint", env)) return "golangci-lint";
  const runnerTemp = env.RUNNER_TEMP || "";
  if (runnerTemp) {
    for (const candidate of [
      path.join(runnerTemp, "ci-workflows", "bin", "golangci-lint"),
      path.join(runnerTemp, "ci-workflows", "golangci-lint", "golangci-lint"),
    ]) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  throw new Error(
    "golangci-lint binary not found on PATH or RUNNER_TEMP cache",
  );
}

function listModuleDirs(files) {
  return files
    .filter((p) => /(?:^|\/)go\.mod$/u.test(p))
    .map((p) => path.posix.dirname(p));
}

function nearestModuleDir(file, moduleDirs) {
  let dir = path.posix.dirname(file);
  while (dir !== "." && !moduleDirs.includes(dir))
    dir = path.posix.dirname(dir);
  return dir;
}

const COMPARABLE_OUTPUT_ARGS = [
  "--path-mode=abs",
  "--max-issues-per-linter=0",
  "--max-same-issues=0",
  "--uniq-by-line=false",
];

function repositoryPath(moduleDir, file) {
  if (path.isAbsolute(file) || file.startsWith("../")) {
    throw new Error(
      `golangci reported ${file}, which is outside the module in ${moduleDir}, so it cannot be compared with the base branch`,
    );
  }
  return path.posix.join(moduleDir, file);
}

function runGolangciInModule({ repoRoot, moduleDir, configPath, binary, env }) {
  const moduleCwd = path.join(repoRoot, moduleDir);
  return runScanner({
    tool: "golangci",
    command: [
      binary,
      "run",
      "--show-stats=false",
      "--output.json.path",
      "stdout",
      ...COMPARABLE_OUTPUT_ARGS,
      ...(configPath ? ["--config", configPath] : []),
      "./...",
    ],
    cwd: moduleCwd,
    env: { ...env, PWD: moduleCwd },
    findingsExitCodes: [1],
    parse: ({ stdout }) => {
      assertValidJsonPayload("golangci", stdout, "object");
      return parseGolangciJsonFindings(stdout, moduleCwd).map((finding) => ({
        ...finding,
        file: repositoryPath(moduleDir, finding.file),
      }));
    },
  });
}

function isGoInput(file) {
  return (
    !SKIP_DIRS_PATTERN.test(file) &&
    (GO_PATTERN.test(file) || GO_MODULE_PATTERN.test(file))
  );
}

function scanBaseModules(ctx, { findings, moduleDirs, scannedDirs, scan }) {
  const { rootDir, snapshot } = ctx;
  const moduleOf = (item) => nearestModuleDir(item.file, moduleDirs);
  const baseFindings = snapshot
    .atCurrentPaths(
      withBaseTree(
        rootDir,
        snapshot.diffBaseRef ?? snapshot.resolvedBaseRef,
        (baseDir) =>
          scan(baseDir, listModuleDirs(snapshot.listBaseTreeFiles(() => true))),
      ),
    )
    .filter((item) => scannedDirs.includes(moduleOf(item)));
  const isTypecheck = (item) => /^typecheck(?:\/|$)/u.test(item.code);
  const uncompiledDirs = new Set(
    baseFindings.filter(isTypecheck).map(moduleOf),
  );
  for (const dir of uncompiledDirs) {
    warn(
      ctx,
      `golangci: the Go module in ${dir} does not compile on the base branch, so every finding there except a compile error counts as already present`,
    );
  }
  return assumeAlreadyPresent(
    findings,
    baseFindings,
    (item) =>
      SKIP_DIRS_PATTERN.test(item.file) ||
      (!isTypecheck(item) && uncompiledDirs.has(moduleOf(item))),
  );
}

/**
 * Run `golangci` complexity & quality ratchet check across Go modules in `ctx.rootDir`.
 * @param {Record<string, any>} ctx
 */
export function checkGolangci(ctx) {
  const { rootDir, env, mode, maxFindings, snapshot, standardsDir } = ctx;
  const moduleDirs = listModuleDirs(snapshot.repoFiles);
  const goFiles = snapshot.repoFiles.filter((p) => GO_PATTERN.test(p));
  if (moduleDirs.length === 0 || goFiles.length === 0) {
    return evaluateStaticAnalysisRatchet({
      tool: "golangci",
      findings: [],
      mode,
      skippedReason: "No Go module or Go source files found",
    });
  }

  const changedGo = snapshot.changedAll?.filter(isGoInput);
  const changedModuleDirs = new Set(
    changedGo?.map((file) => nearestModuleDir(file, moduleDirs)),
  );
  const scannedDirs =
    mode === "auto" && maxFindings === undefined && changedGo
      ? moduleDirs.filter((dir) => changedModuleDirs.has(dir))
      : moduleDirs;
  if (scannedDirs.length === 0) {
    return evaluateStaticAnalysisRatchet({
      tool: "golangci",
      findings: [],
      mode,
    });
  }

  const configPath = resolveGolangciConfig(rootDir, standardsDir);
  const binary = resolveGolangciBinary(env);
  const scan = (repoRoot, dirs) =>
    dirs.flatMap((moduleDir) =>
      runGolangciInModule({ repoRoot, moduleDir, configPath, binary, env }),
    );
  const findings = scan(rootDir, scannedDirs);
  const baseFindings =
    mode === "auto" && changedGo?.length > 0
      ? scanBaseModules(ctx, { findings, moduleDirs, scannedDirs, scan })
      : undefined;

  return evaluateStaticAnalysisRatchet({
    tool: "golangci",
    findings,
    ...(baseFindings === undefined ? {} : { baseFindings }),
    ...(maxFindings === undefined ? {} : { maxFindings }),
    mode,
  });
}
