/**
 * Go `golangci-lint` complexity and quality adapter for `check-static-analysis`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  evaluateStaticAnalysisRatchet,
  normalizeFindingPath,
  parseGolangciJsonFindings,
} from "#automation-core/checks";

import {
  GO_MODULE_PATTERN,
  GO_PATTERN,
  SKIP_DIRS_PATTERN,
  stageBaseSnapshots,
} from "./git-snapshots.mjs";
import {
  assertProcessSucceeded,
  assertValidJsonPayload,
  hasCommand,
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

/**
 * Resolve unique Go package targets relative to a Go module directory.
 * @param {readonly string[]} changedModuleFiles
 * @param {string} moduleDir
 * @returns {string[]}
 */
function resolveModulePackageTargets(changedModuleFiles, moduleDir) {
  if (changedModuleFiles.some((f) => GO_MODULE_PATTERN.test(f))) {
    return ["./..."];
  }
  const dirs = new Set();
  for (const rel of changedModuleFiles) {
    const inside =
      moduleDir === "." ? rel : path.posix.relative(moduleDir, rel);
    if (!inside || inside.startsWith("..")) continue;
    const pkgDir = path.posix.dirname(inside);
    dirs.add(pkgDir === "." ? "." : `./${pkgDir}`);
  }
  return dirs.size > 0
    ? [...dirs].sort((a, b) => a.localeCompare(b))
    : ["./..."];
}

function runGolangciInModule(params) {
  const { repoRoot, moduleDir, packageTargets, configPath, binary, env } =
    params;
  const moduleCwd =
    moduleDir === "." ? repoRoot : path.join(repoRoot, moduleDir);
  if (!fs.existsSync(path.join(moduleCwd, "go.mod"))) return [];
  const args = ["run", "--show-stats=false", "--output.json.path", "stdout"];
  if (configPath) args.push("--config", configPath);
  args.push(...packageTargets);

  const res = spawnSync(binary, args, {
    cwd: moduleCwd,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assertProcessSucceeded("golangci", res, [0, 1]);
  assertValidJsonPayload("golangci", res.stdout || "", "object");
  const rawFindings = parseGolangciJsonFindings(res.stdout || "", moduleCwd);
  return rawFindings.map((f) => ({
    ...f,
    file:
      moduleDir === "."
        ? f.file
        : normalizeFindingPath(`${moduleDir}/${f.file}`),
  }));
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

function scanGolangciBaseRevision({
  rootDir,
  snapshot,
  configPath,
  binary,
  env,
}) {
  const baseGoTree = snapshot.listBaseTreeFiles(
    (p) => GO_PATTERN.test(p) || GO_MODULE_PATTERN.test(p),
  );
  const diffBaseRef = snapshot.diffBaseRef ?? snapshot.resolvedBaseRef;
  const { tmpDir, staged } = stageBaseSnapshots(
    rootDir,
    diffBaseRef,
    baseGoTree,
  );
  try {
    if (staged.length === 0) return [];
    const baseModules = staged
      .filter((p) => /(?:^|\/)go\.mod$/u.test(p))
      .map((m) => path.posix.dirname(m));
    const findings = [];
    for (const modDir of baseModules) {
      findings.push(
        ...runGolangciInModule({
          repoRoot: tmpDir,
          moduleDir: modDir,
          packageTargets: ["./..."],
          configPath,
          binary,
          env,
        }),
      );
    }
    return findings;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Run `golangci` complexity & quality ratchet check across Go modules in `ctx.rootDir`.
 * @param {Record<string, any>} ctx
 */
export function checkGolangci(ctx) {
  const { rootDir, env, mode, maxFindings, snapshot, standardsDir } = ctx;
  const goModFiles = snapshot.repoFiles.filter((p) =>
    /(?:^|\/)go\.mod$/u.test(p),
  );
  const goFiles = snapshot.repoFiles.filter((p) => GO_PATTERN.test(p));
  if (goModFiles.length === 0 || goFiles.length === 0) {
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
  const moduleDirs = goModFiles.map((mod) => {
    const dir = path.posix.dirname(mod);
    return dir === "" ? "." : dir;
  });

  const headFindings = [];
  for (const modDir of moduleDirs) {
    const packageTargets = useDiffScopedScan
      ? resolveModulePackageTargets(changedGo, modDir)
      : ["./..."];
    headFindings.push(
      ...runGolangciInModule({
        repoRoot: rootDir,
        moduleDir: modDir,
        packageTargets,
        configPath,
        binary,
        env,
      }),
    );
  }

  const diffBaseRef = snapshot.diffBaseRef ?? snapshot.resolvedBaseRef;
  const baseFindings =
    changedGo && diffBaseRef
      ? scanGolangciBaseRevision({
          rootDir,
          snapshot,
          configPath,
          binary,
          env,
        })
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
