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
 * Resolve `golangci-lint` config precedence: the complexity preset of the standards checkout, repo
 * root `.golangci.yml`, or standards root `.golangci.yml`. A preset inside `rootDir` is ignored, so
 * a pull request cannot replace the one that judges it.
 * @param {string} rootDir
 * @param {string} standardsDir
 * @returns {string}
 */
export function resolveGolangciConfig(rootDir, standardsDir) {
  const candidates = [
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
    const candidate = path.join(
      runnerTemp,
      "ci-workflows",
      "bin",
      "golangci-lint",
    );
    if (fs.existsSync(candidate)) return candidate;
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

const EVERY_PACKAGE = ["./..."];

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

function runGolangciInModule({
  repoRoot,
  moduleDir,
  packages,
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
      ...packages,
    ],
    cwd: moduleCwd,
    env: { ...env, PWD: moduleCwd },
    findingsExitCodes: [1],
    parse: ({ stdout, stderr }) => {
      assertValidJsonPayload("golangci", stdout, "object", stderr);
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

function listPackageDirs(moduleCwd, env) {
  return runScanner({
    tool: "go list",
    command: ["go", "list", "-e", "-find", "-f", "{{.Dir}}", ...EVERY_PACKAGE],
    cwd: moduleCwd,
    env: { ...env, PWD: moduleCwd },
    findingsExitCodes: [],
    parse: ({ stdout }) =>
      stdout
        .split("\n")
        .filter(Boolean)
        .map((dir) => path.relative(moduleCwd, dir)),
  });
}

function basePackagesOf({ files, snapshot, baseDir, moduleDirs, env }) {
  const basePaths = new Map(
    [...snapshot.renames].map(([basePath, currentPath]) => [
      currentPath,
      basePath,
    ]),
  );
  const comparedDirs = new Set(
    files.map((file) => path.posix.dirname(basePaths.get(file) ?? file)),
  );
  return moduleDirs.flatMap((moduleDir) => {
    const packages = listPackageDirs(path.join(baseDir, moduleDir), env)
      .filter((dir) => comparedDirs.has(path.posix.join(moduleDir, dir)))
      .map((dir) => `./${dir}`);
    return packages.length === 0 ? [] : [{ moduleDir, packages }];
  });
}

function scanBaseModules(
  ctx,
  { findings, moduleDirs, scannedDirs, scan, selectBaseTargets },
) {
  const { rootDir, snapshot } = ctx;
  const moduleOf = (item) => nearestModuleDir(item.file, moduleDirs);
  const baseFindings = snapshot
    .atCurrentPaths(
      withBaseTree(
        rootDir,
        snapshot.diffBaseRef ?? snapshot.resolvedBaseRef,
        (baseDir) =>
          scan(
            baseDir,
            selectBaseTargets(
              listModuleDirs(snapshot.listBaseTreeFiles(() => true)),
              baseDir,
            ),
          ),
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
  const scan = (repoRoot, targets) =>
    targets.flatMap((target) =>
      runGolangciInModule({ repoRoot, ...target, configPath, binary, env }),
    );
  const everyPackage = (dirs) =>
    dirs.map((moduleDir) => ({ moduleDir, packages: EVERY_PACKAGE }));
  const findings = scan(rootDir, everyPackage(scannedDirs));
  const evaluate = (baseFindings) =>
    evaluateStaticAnalysisRatchet({
      tool: "golangci",
      findings,
      ...(baseFindings === undefined ? {} : { baseFindings }),
      ...(maxFindings === undefined ? {} : { maxFindings }),
      mode,
    });
  if (mode !== "auto" || !changedGo?.length || findings.length === 0) {
    return evaluate();
  }

  const evaluateAgainst = (selectBaseTargets) =>
    evaluate(
      scanBaseModules(ctx, {
        findings,
        moduleDirs,
        scannedDirs,
        scan,
        selectBaseTargets,
      }),
    );
  const comparedFiles = [...findings.map(({ file }) => file), ...changedGo];
  try {
    const compared = evaluateAgainst((baseModuleDirs, baseDir) =>
      basePackagesOf({
        files: comparedFiles,
        snapshot,
        baseDir,
        moduleDirs: baseModuleDirs,
        env,
      }),
    );
    if (compared.ok) return compared;
  } catch (error) {
    warn(
      ctx,
      `golangci: scanning only the compared packages on the base branch failed, so the whole module is scanned: ${error.message}`,
    );
  }
  return evaluateAgainst(everyPackage);
}
