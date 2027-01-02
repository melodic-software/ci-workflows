import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { evaluateStaticAnalysisRatchet } from "#automation-core/checks";
import { globMatchesPath } from "#automation-core/runtime";
import { STATIC_ANALYSIS_TOOL_REGISTRY } from "#automation-core/types";

import { judgeWithOwnAndBaseConfig } from "./base-config.mjs";
import { gitOutput } from "./git-files.mjs";
import { repoPrefix, withBaseContent } from "./git-snapshots.mjs";

export const leavesOut = ({ glob, rule }, { file, code }) =>
  (rule === undefined || rule === code) && globMatchesPath(glob, file);

const isExcluded = (exclusions, file) =>
  exclusions.some((exclusion) => leavesOut(exclusion, { file }));

function listChangedInFolder(rootDir, { changedAll }) {
  const prefix = repoPrefix(rootDir) ?? "";
  return changedAll
    .filter((file) => file.startsWith(prefix))
    .map((file) => file.slice(prefix.length));
}

export function collectChangedMatching(rootDir, snapshot, filePattern) {
  const { changedAll, exclusions = [] } = snapshot;
  if (!changedAll) return null;
  return listChangedInFolder(rootDir, snapshot).filter(
    (p) =>
      !snapshot.isSkipped(p) &&
      filePattern.test(p) &&
      !isExcluded(exclusions, p) &&
      fs.existsSync(path.join(rootDir, p)),
  );
}

const WHOLE_REPOSITORY = ".";
const MAX_CHANGED_FILES = 1000;

function listChangedTargets({ rootDir, snapshot, fullTargets }) {
  const { changedAll, exclusions = [] } = snapshot;
  if (!fullTargets.includes(WHOLE_REPOSITORY)) {
    const changed = new Set(changedAll);
    return fullTargets.filter((file) => changed.has(file));
  }
  const isRegularFile = (file) =>
    fs.lstatSync(path.join(rootDir, file), { throwIfNoEntry: false })?.isFile();
  return changedAll.filter((file) => !isExcluded(exclusions, file) && isRegularFile(file));
}

const isLink = (rootDir, file) =>
  fs.lstatSync(path.join(rootDir, file), { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

function explainFullScan(params) {
  const { rootDir, snapshot, maxFindings = 0, judgesFilesTogether, matchingFiles } = params;
  if (!snapshot.changedAll) return "this run has no base branch to compare with";
  if (snapshot.hasChangedSettings) return "this change edits the settings of the check";
  if (repoPrefix(rootDir) !== "") return "the checked folder is not the root of the repository";
  if (maxFindings > 0) return "the ceiling counts the findings of the whole repository";
  if (snapshot.repoFiles.some((file) => file.includes("\\"))) {
    return "a file name with a backslash cannot be found in the list of changed files";
  }
  const link = matchingFiles.find((file) => isLink(rootDir, file));
  if (link !== undefined) return `${link} is a link to another file, which this change may edit`;
  if (judgesFilesTogether) return "a change in one file can cause a finding in another";
  return snapshot.changedAll.length > MAX_CHANGED_FILES
    ? `this change has more than ${String(MAX_CHANGED_FILES)} files`
    : undefined;
}

function hasSameContentInGit(rootDir, baseDir, file) {
  const copies = [rootDir, baseDir].map((folder) => path.resolve(folder, file));
  const args = ["hash-object", `--path=${file}`, "--", ...copies];
  const [current, base] = gitOutput(rootDir, args).split("\n");
  return current === base;
}

function scanChangedFilesOnBase(params) {
  const { rootDir, snapshot, filePattern, readsWholeFolder, isUnreadable } = params;
  const { diffBaseRef, renames } = snapshot;
  const files = collectChangedMatching(rootDir, snapshot, filePattern);
  if (!files || !diffBaseRef) return undefined;
  const scanDir = (baseDir, ...scope) =>
    params
      .scanDir(baseDir, ...scope)
      .filter((item) => !isUnreadable?.(item) || hasSameContentInGit(rootDir, baseDir, item.file));
  return withBaseContent({ rootDir, diffBaseRef, files, renames, readsWholeFolder }, scanDir);
}

function compareChangedFiles(params) {
  return {
    baseFindings: scanChangedFilesOnBase(params),
    changedFiles:
      params.snapshot.changedAll && listChangedInFolder(params.rootDir, params.snapshot),
  };
}

function enforceOnScope(params) {
  const { tool, rootDir, mode, maxFindings, fullTargets, scanDir, heldToBase } = params;
  const enforce = (findings, scanScope) => ({
    ...evaluateStaticAnalysisRatchet({
      tool,
      findings,
      maxFindings,
      mode,
      heldToBase,
      reportOnly: params.reportOnly,
      isUnreadable: params.isUnreadable,
      ...(heldToBase && findings.some(heldToBase) ? compareChangedFiles(params) : {}),
    }),
    scanScope,
  });
  const reason = explainFullScan(params);
  if (reason !== undefined) {
    return enforce(scanDir(rootDir, fullTargets), `checked every file, because ${reason}`);
  }
  const changed = listChangedTargets(params);
  return enforce(
    changed.length === 0 ? [] : scanDir(rootDir, changed),
    `checked only the ${String(changed.length)} changed file(s). A run without a base branch, such as a scheduled one, checks every file`,
  );
}

function withFilesThatLoad({ rootDir, snapshot, filePattern, listLoadedFiles }) {
  if (!listLoadedFiles || !snapshot.changedAll) return snapshot;
  const prefix = repoPrefix(rootDir) ?? "";
  const loaders = snapshot.repoFiles
    .filter((file) => filePattern.test(file) && fs.existsSync(path.join(rootDir, file)))
    .map((file) => ({
      file: `${prefix}${file}`,
      loaded: listLoadedFiles(rootDir, file).map((name) => path.posix.join(prefix, name)),
    }));
  const affected = new Set([...snapshot.changedAll, ...snapshot.renames.keys()]);
  for (const affectedFile of affected) {
    for (const { file, loaded } of loaders) {
      if (loaded.includes(affectedFile)) affected.add(file);
    }
  }
  return { ...snapshot, changedAll: [...affected] };
}

export function runFileScopedRatchet(options) {
  const filePattern = STATIC_ANALYSIS_TOOL_REGISTRY[options.tool].files;
  const params = { ...options, snapshot: withFilesThatLoad({ ...options, filePattern }) };
  const { snapshot, resolveFullTargets = (files) => files } = params;
  const { exclusions = [] } = snapshot;
  const toolFiles = snapshot.repoFiles.filter(
    (p) => filePattern.test(p) && fs.existsSync(path.join(params.rootDir, p)),
  );
  const matchingFiles = toolFiles.filter((p) => !isExcluded(exclusions, p));
  const leftOut = exclusions.map((exclusion) => ({
    exclusion,
    files: new Set(toolFiles.filter((file) => leavesOut(exclusion, { file }))),
  }));
  const fullTargets = toolFiles.length === 0 ? [] : resolveFullTargets(matchingFiles);
  const scanDir = (cwd, targets, base) => {
    const findings = params.scanDir(cwd, targets, base);
    const ignoredFiles = listIgnoredFiles(cwd, [...new Set(findings.map(({ file }) => file))]);
    return findings.filter((finding) => {
      const { file } = finding;
      if (ignoredFiles.has(file)) return false;
      if (params.heldToBase?.(finding) && isLink(cwd, file)) return false;
      const matching = leftOut.filter(({ exclusion }) => leavesOut(exclusion, finding));
      for (const { files } of matching) files.add(file);
      return matching.length === 0;
    });
  };
  const result = evaluateFiles({ ...params, filePattern, matchingFiles, fullTargets, scanDir });
  return {
    ...result,
    exclusions: leftOut.map(({ exclusion, files }) => ({ ...exclusion, fileCount: files.size })),
  };
}

const LITERAL_PATH_PREFIX = "./";

function listIgnoredFiles(rootDir, files) {
  if (files.length === 0) return new Set();
  const { status, stdout } = spawnSync("git", ["check-ignore", "--stdin", "-z"], {
    cwd: rootDir,
    input: files.map((file) => `${LITERAL_PATH_PREFIX}${file}`).join("\0"),
    encoding: "utf8",
    maxBuffer: Number.POSITIVE_INFINITY,
  });
  const ignored = status === 0 ? stdout.split("\0") : [];
  return new Set(ignored.map((file) => file.slice(LITERAL_PATH_PREFIX.length)));
}

export function runConfiguredFileScopedRatchet(ctx, tool) {
  const { isUnusedSuppression, scanDir } = tool;
  return judgeWithOwnAndBaseConfig(ctx, tool, (judged) => {
    const isExpected = judged.hasBaseConfig && isUnusedSuppression;
    return runFileScopedRatchet({
      ...tool,
      readsWholeFolder: true,
      rootDir: judged.rootDir,
      mode: judged.mode,
      maxFindings: judged.maxFindings,
      snapshot: judged.snapshot,
      scanDir: (cwd, targets, base) => {
        const findings = scanDir(cwd, targets, judged, base);
        return isExpected ? findings.filter((item) => !isUnusedSuppression(item)) : findings;
      },
    });
  });
}

function evaluateFiles(params) {
  const { tool, rootDir, mode, maxFindings, snapshot, matchingFiles, fullTargets, heldToBase } =
    params;
  if (matchingFiles.length === 0 && fullTargets.length === 0) {
    return evaluateStaticAnalysisRatchet({
      tool,
      findings: [],
      mode,
      skippedReason: params.emptyMessage,
    });
  }
  if (mode === "enforcing") return enforceOnScope(params);

  const { scanDir } = params;
  const changedMatching = collectChangedMatching(rootDir, snapshot, params.filePattern);
  const useDiffScopedScan =
    mode === "auto" && maxFindings === undefined && changedMatching !== null;

  if (useDiffScopedScan && changedMatching.length === 0) {
    return evaluateStaticAnalysisRatchet({
      tool,
      findings: [],
      baseFindings: [],
      changedFiles: [],
      mode,
    });
  }

  const headTargets = useDiffScopedScan ? changedMatching : fullTargets;
  const headFindings = scanDir(rootDir, headTargets);

  const baseFindings = mode === "auto" ? scanChangedFilesOnBase(params) : undefined;

  return evaluateStaticAnalysisRatchet({
    tool,
    findings: headFindings,
    baseFindings,
    changedFiles: changedMatching,
    maxFindings,
    mode,
    heldToBase,
    reportOnly: params.reportOnly,
    isUnreadable: params.isUnreadable,
  });
}
