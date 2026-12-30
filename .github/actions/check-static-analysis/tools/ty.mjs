import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseTyConciseFindings } from "#automation-core/checks";
import { STATIC_ANALYSIS_TOOL_REGISTRY } from "#automation-core/types";

import { runConfiguredFileScopedRatchet } from "./file-scoped.mjs";
import { baseFile } from "./git-snapshots.mjs";
import { runScanner } from "./npm-provisioner.mjs";
import { createPackageFolders } from "./pinned-packages.mjs";
import { readRequirementsVersion, resolveUvTool } from "./pinned-tool.mjs";
import {
  parseRequiresPythonTargetVersion,
  parseTomlStringEntries,
  readRegularFile,
} from "./ruff.mjs";
import { requireInStandardsIfSet } from "./standards-config.mjs";

export const TY = {
  binary: "ty",
  version: readRequirementsVersion("check-static-analysis/tools", "ty"),
};

export function buildTyEnv(standardsDir, env) {
  const cfgPath = requireInStandardsIfSet("ty", standardsDir, "components", "ty", "ty.toml");
  if (!cfgPath) return env;
  const cfgRoot = path.join(String(standardsDir).trim(), "components");
  return { ...env, XDG_CONFIG_HOME: cfgRoot, APPDATA: cfgRoot };
}

function readPythonMinor(rootDir) {
  const [tyConfig, pyproject] = ["ty.toml", "pyproject.toml"].map((name) =>
    readRegularFile(path.join(rootDir, name)),
  );
  const version =
    tyConfig === null
      ? parseTomlStringEntries(pyproject ?? "").get("tool.ty.environment.python-version")
      : parseTomlStringEntries(tyConfig).get("environment.python-version");
  const [, minor] =
    /^(?:3\.|py3)(\d+)$/u.exec(version ?? parseRequiresPythonTargetVersion(pyproject ?? "")) ?? [];
  return minor === undefined ? undefined : Number(minor);
}

const raisedVersionArgs = (cwd, changedMinor) =>
  changedMinor > readPythonMinor(cwd) ? ["--python-version", `3.${String(changedMinor)}`] : [];

const requirementsBeside = (file) => path.posix.join(path.posix.dirname(file), "requirements.txt");

function ancestorDirs(file) {
  const dirs = [];
  let dir = path.posix.dirname(file);
  while (true) {
    dirs.push(dir);
    if (dir === "." || dir === "") break;
    const parent = path.posix.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dirs;
}

function readCandidate(rootDir, file, base, candidateCache) {
  const cacheKey = `${base?.ref ?? "head"}:${file}`;
  if (candidateCache.has(cacheKey)) return candidateCache.get(cacheKey);
  let result = null;
  if (base) {
    const raw = baseFile(rootDir, base.ref, file);
    if (raw !== null) {
      result = { file, text: raw.toString("utf8"), baseRef: base.ref };
    }
  } else {
    const absolute = path.join(rootDir, file);
    const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
    if (stat?.isFile()) {
      result = { file, text: fs.readFileSync(absolute, "utf8") };
    }
  }
  candidateCache.set(cacheKey, result);
  return result;
}

function readPinsForTarget(rootDir, targetFile, base, candidateCache) {
  const reqFile = requirementsBeside(targetFile);
  const req = readCandidate(rootDir, reqFile, base, candidateCache);
  if (req !== null) return req;
  for (const dir of ancestorDirs(targetFile)) {
    const lockFile = dir === "." ? "uv.lock" : path.posix.join(dir, "uv.lock");
    const lock = readCandidate(rootDir, lockFile, base, candidateCache);
    if (lock !== null) return lock;
  }
  return { file: reqFile, text: "", ...(base ? { baseRef: base.ref } : {}) };
}

function uvLockDirs(file) {
  return ancestorDirs(file).map((dir) =>
    dir === "." ? "uv.lock" : path.posix.join(dir, "uv.lock"),
  );
}

function withFilesBesideChangedPins(snapshot) {
  const { changedAll, renames, repoFiles } = snapshot;
  if (!changedAll) return snapshot;
  const changed = new Set([...changedAll, ...renames.keys()]);
  const beside = repoFiles.filter(
    (file) =>
      STATIC_ANALYSIS_TOOL_REGISTRY.ty.files.test(file) &&
      (changed.has(requirementsBeside(file)) || uvLockDirs(file).some((lock) => changed.has(lock))),
  );
  return { ...snapshot, changedAll: [...new Set([...changedAll, ...beside])] };
}

const explainUnresolvedImport = (finding) =>
  finding.code === "import-not-found"
    ? {
        ...finding,
        message: `${finding.message}. If it is a package, pin it with its hash in ${requirementsBeside(finding.file)} (uv pip compile --generate-hashes) or uv.lock`,
      }
    : finding;

function runTy(cwd, files, packages, { standardsDir, env, changedMinor }) {
  return runScanner({
    tool: "ty",
    command: [
      ...resolveUvTool(TY, env),
      "check",
      "--force-exclude",
      "--output-format",
      "concise",
      "--no-progress",
      ...raisedVersionArgs(cwd, changedMinor),
      ...(packages === "" ? [] : ["--python", packages]),
      "--",
      ...files,
    ],
    cwd,
    env: buildTyEnv(standardsDir ?? "", env),
    findingsExitCodes: [1],
    parse: ({ stdout, stderr }) =>
      parseTyConciseFindings(`${stdout}\n${stderr}`, cwd).map(explainUnresolvedImport),
  });
}

export function checkTy(ctx) {
  const installRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sa-ty-"));
  const packageFolder = createPackageFolders(installRoot, ctx.env);
  try {
    return runConfiguredFileScopedRatchet(
      { ...ctx, snapshot: withFilesBesideChangedPins(ctx.snapshot) },
      {
        tool: "ty",
        isConfig: (file) => file === "ty.toml" || file === "pyproject.toml",
        isUnusedSuppression: ({ code }) => code === "unused-ignore-comment",
        readChange: () => ({ changedMinor: readPythonMinor(ctx.rootDir) }),
        emptyMessage: "No Python files found",
        judgesFilesTogether: true,
        scanDir: (cwd, targets, judged, base) => {
          const candidateCache = new Map();
          const packagesByPins = new Map();
          const filesByPackages = Map.groupBy(targets, (target) => {
            const targetPath = base ? base.pathOf(target) : target;
            const pins = readPinsForTarget(cwd, targetPath, base, candidateCache);
            const cacheKey = `${base?.ref ?? "head"}:${pins.file}`;
            if (!packagesByPins.has(cacheKey)) {
              packagesByPins.set(cacheKey, packageFolder(pins));
            }
            return packagesByPins.get(cacheKey);
          });
          return [...filesByPackages].flatMap(([packages, files]) =>
            runTy(cwd, files, packages, judged),
          );
        },
      },
    );
  } finally {
    fs.rmSync(installRoot, { recursive: true, force: true });
  }
}
