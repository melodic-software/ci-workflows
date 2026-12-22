/**
 * Go `golangci-lint` complexity and quality adapter for `check-static-analysis`.
 */

import fs from "node:fs";
import path from "node:path";

import {
  evaluateStaticAnalysisRatchet,
  parseGolangciJsonFindings,
} from "#automation-core/checks";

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

function resolveChangedScans(changedFiles, moduleDirs) {
  return moduleDirs.flatMap((moduleDir) => {
    const files = changedFiles.filter(
      (file) => nearestModuleDir(file, moduleDirs) === moduleDir,
    );
    if (files.length === 0) return [];
    if (files.some((file) => GO_MODULE_PATTERN.test(file))) {
      return [{ moduleDir, packageTargets: ["./..."] }];
    }
    const packageTargets = new Set(
      files.map((file) => {
        const dir = path.posix.relative(moduleDir, path.posix.dirname(file));
        return dir === "" ? "." : `./${dir}`;
      }),
    );
    return [
      {
        moduleDir,
        packageTargets: [...packageTargets].sort((a, b) => a.localeCompare(b)),
      },
    ];
  });
}

const COMPARABLE_OUTPUT_ARGS = [
  "--path-mode=abs",
  "--max-issues-per-linter=0",
  "--max-same-issues=0",
];

function repositoryPath(moduleDir, file) {
  if (path.isAbsolute(file) || file.startsWith("../")) {
    throw new Error(
      `golangci reported ${file}, which is outside its module, so it cannot be matched with a changed file`,
    );
  }
  return path.posix.join(moduleDir, file);
}

function runGolangciInModule({
  repoRoot,
  moduleDir,
  packageTargets,
  configPath,
  binary,
  env,
}) {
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
      ...packageTargets,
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

function collectChangedGoFiles(rootDir, changedAll) {
  if (!changedAll) return null;
  return changedAll.filter(
    (p) =>
      !SKIP_DIRS_PATTERN.test(p) &&
      (GO_PATTERN.test(p) || GO_MODULE_PATTERN.test(p)) &&
      fs.existsSync(path.join(rootDir, p)),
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

  const changedGo = collectChangedGoFiles(rootDir, snapshot.changedAll);
  const useDiffScopedScan =
    mode === "auto" && maxFindings === undefined && changedGo !== null;
  if (useDiffScopedScan && changedGo.length === 0) {
    return evaluateStaticAnalysisRatchet({
      tool: "golangci",
      findings: [],
      baseFindings: [],
      changedFiles: [],
      mode,
    });
  }

  const configPath = resolveGolangciConfig(rootDir, standardsDir);
  const binary = resolveGolangciBinary(env);
  const scanModules = (repoRoot, scans) =>
    scans.flatMap((scan) =>
      runGolangciInModule({ repoRoot, configPath, binary, env, ...scan }),
    );
  const wholeModules = (dirs) =>
    dirs.map((moduleDir) => ({ moduleDir, packageTargets: ["./..."] }));

  const headFindings = scanModules(
    rootDir,
    useDiffScopedScan
      ? resolveChangedScans(changedGo, moduleDirs)
      : wholeModules(moduleDirs),
  );

  const diffBaseRef = snapshot.diffBaseRef ?? snapshot.resolvedBaseRef;
  const baseFindings =
    mode === "auto" && changedGo && diffBaseRef
      ? withBaseTree(rootDir, diffBaseRef, (baseDir) =>
          scanModules(
            baseDir,
            wholeModules(
              listModuleDirs(snapshot.listBaseTreeFiles(() => true)),
            ),
          ),
        )
      : undefined;

  return evaluateStaticAnalysisRatchet({
    tool: "golangci",
    findings: headFindings,
    ...(baseFindings === undefined ? {} : { baseFindings }),
    ...(changedGo ? { changedFiles: changedGo } : {}),
    ...(maxFindings === undefined ? {} : { maxFindings }),
    mode,
  });
}
