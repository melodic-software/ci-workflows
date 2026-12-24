import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseTyConciseFindings } from "#automation-core/checks";

import { runConfiguredFileScopedRatchet } from "./file-scoped.mjs";
import { baseFile, TY_PATTERN } from "./git-snapshots.mjs";
import { runScanner } from "./npm-provisioner.mjs";
import { createPackageFolders } from "./pinned-packages.mjs";
import { resolveUvTool } from "./pinned-tool.mjs";
import {
  parseRequiresPythonTargetVersion,
  parseTomlStringEntries,
  readRegularFile,
} from "./ruff.mjs";

const PINNED_TY_VERSION = "1.5.0";
export const TY = { binary: "ty", version: PINNED_TY_VERSION };

export function buildTyEnv(standardsDir, env) {
  const stdDir = String(standardsDir || "").trim();
  const cfgPath = stdDir ? path.join(stdDir, "components", "ty", "ty.toml") : "";
  if (!cfgPath || !fs.existsSync(cfgPath)) return env;
  const cfgRoot = path.join(stdDir, "components");
  return {
    ...env,
    XDG_CONFIG_HOME: cfgRoot,
    APPDATA: cfgRoot,
  };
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

function readPins(rootDir, file, base) {
  if (base) {
    const text = baseFile(rootDir, base.ref, file)?.toString("utf8") ?? "";
    return { file, text, baseRef: base.ref };
  }
  const absolute = path.join(rootDir, file);
  const isRegularFile = fs.lstatSync(absolute, { throwIfNoEntry: false })?.isFile();
  return { file, text: isRegularFile ? fs.readFileSync(absolute, "utf8") : "" };
}

function withFilesBesideChangedPins(snapshot) {
  const { changedAll, renames, repoFiles } = snapshot;
  if (!changedAll) return snapshot;
  const changed = new Set([...changedAll, ...renames.keys()]);
  const beside = repoFiles.filter(
    (file) => TY_PATTERN.test(file) && changed.has(requirementsBeside(file)),
  );
  return { ...snapshot, changedAll: [...new Set([...changedAll, ...beside])] };
}

const explainUnresolvedImport = (finding) =>
  finding.code === "import-not-found"
    ? {
        ...finding,
        message: `${finding.message}. If it is a package, pin it with its hash in ${requirementsBeside(finding.file)} (uv pip compile --generate-hashes)`,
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
        filePattern: TY_PATTERN,
        emptyMessage: "No Python files found",
        judgesFilesTogether: true,
        scanDir: (cwd, targets, judged, base) => {
          const packagesByPins = new Map();
          const filesByPackages = Map.groupBy(targets, (target) => {
            const file = requirementsBeside(base ? base.pathOf(target) : target);
            if (!packagesByPins.has(file))
              packagesByPins.set(file, packageFolder(readPins(cwd, file, base)));
            return packagesByPins.get(file);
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
