import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { evaluateStaticAnalysisRatchet, parseKnipJsonFindings } from "#automation-core/checks";
import { JS_TS_PATTERN } from "#automation-core/types";

import { findingKey, judgeWithOwnAndBaseConfig } from "./base-config.mjs";
import { warn } from "./baseline.mjs";
import { listIgnoredTrackedFiles, withBaseTree } from "./git-snapshots.mjs";
import { parseJsonConfig, parseManifest } from "./json-config.mjs";
import { openKnipCache, openKnipResults, openRootCache } from "./knip-cache.mjs";
import {
  compareKnipConfigs,
  createBaseConfigLookup,
  listFormerFolders,
  movedManifests,
  packageField,
  withKnipField,
  workingFile,
} from "./knip-config-changes.mjs";
import { createExplainer, describeFolder, listSome, TO_CHECK_THEM } from "./knip-explanations.mjs";
import { withInheritedConfig } from "./knip-inherited-config.mjs";
import {
  CODE_CONFIG_PATTERN,
  contains,
  findConfigFolder,
  findOwningRoot,
  KNIP_CONFIG_FILES,
  listPackageRoots,
  MANIFEST_PATTERN,
  withEnclosingFolders,
} from "./knip-package-roots.mjs";
import { resolveTrustedNpmBinary, runScanner } from "./npm-provisioner.mjs";
import {
  installPackageRootDependencies,
  isReachedThroughLink,
  lacksPackages,
  linkInstalledPackages,
  linkPackageFolders,
} from "./package-deps.mjs";
import { withWorkCopy } from "./work-copy.mjs";

export { compareKnipConfig } from "./knip-config-changes.mjs";

const PINNED_KNIP_VERSION = "6.58.0";
export const KNIP = { binary: "knip", npmPackage: "knip", version: PINNED_KNIP_VERSION };

const isLinkedFolder = (rootDir, folder) =>
  fs.existsSync(path.join(rootDir, folder)) && isReachedThroughLink(rootDir, folder);

function assertNothingSkipped(stderr) {
  const skipped = /Skipping workspace .*/u.exec(stderr)?.[0];
  if (skipped === undefined) return;
  throw new Error(
    `knip left a package out: ${skipped}. Fix: correct that package.json. Not a fix: turning knip off`,
  );
}

function parseReport(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function readReport({ stdout, stderr }, root) {
  const report = /\{"issues":.*$/u.exec(stdout.trimEnd())?.[0] ?? "";
  if (Array.isArray(parseReport(report)?.issues)) return report;
  const detail = stderr.trim().slice(0, 300);
  throw new Error(
    `knip did not finish its report for ${describeFolder(root)}${detail ? ` (${detail})` : ""}, so its findings there are unknown. knip runs the code of tool configurations, such as vite.config.ts. Fix: if one of them calls process.exit() or writes to stdout when the process ends, remove that. Not a fix: turning off knip, or its plugin for that tool`,
  );
}

const RAW_TRANSFER_MIN_MEMORY_BYTES = 8 * 2 ** 30;

const usableMemory = () =>
  Math.min(os.totalmem(), process.constrainedMemory() || Number.POSITIVE_INFINITY);

export const isRawTransferDisabled = (env, memoryBytes = usableMemory()) =>
  env.KNIP_DISABLE_RAW_TRANSFER ?? (memoryBytes < RAW_TRANSFER_MIN_MEMORY_BYTES ? "1" : "0");

function runKnip(cwd, env, { root, extraArgs }) {
  const cmd = resolveTrustedNpmBinary(KNIP, env);
  return runScanner({
    tool: "knip",
    command: [...cmd, "--reporter", "json", "--no-config-hints", "--no-suppressions", ...extraArgs],
    cwd,
    env: { ...env, KNIP_DISABLE_RAW_TRANSFER: isRawTransferDisabled(env) },
    findingsExitCodes: [1],
    parse: (output) => {
      assertNothingSkipped(output.stderr);
      return parseKnipJsonFindings(readReport(output, root), cwd);
    },
  });
}

function runKnipInPackage(rootDir, root, env, cacheDir) {
  return withInheritedConfig(rootDir, root, (configArgs) => {
    const run = (cacheArgs = []) =>
      runKnip(path.join(rootDir, root), env, { root, extraArgs: [...configArgs, ...cacheArgs] });
    if (cacheDir === undefined) return run();
    const cache = openRootCache(cacheDir, root);
    const findings = run(cache.args);
    return findings.length === 0 || cache.isNew ? findings : run();
  });
}

const runAlways = (_root, run) => run();

function runKnipInPackages({ rootDir, copyTop, env, cacheDir, openResults }, roots) {
  const isolated = copyTop !== undefined;
  const findOrRun = (isolated && openResults?.(copyTop, rootDir)) || runAlways;
  return roots.flatMap((root) =>
    findOrRun(root, () => runKnipInPackage(rootDir, root, env, isolated ? undefined : cacheDir))
      .map((finding) => ({ ...finding, file: path.posix.join(root, finding.file) }))
      .filter(({ file }) => findOwningRoot(roots, file) === root),
  );
}

function reportIgnoredSource(ctx) {
  const ignored = listIgnoredTrackedFiles(ctx.rootDir).filter((file) => JS_TS_PATTERN.test(file));
  if (ignored.length === 0) return;
  const problem = `a .gitignore rule matches ${String(ignored.length)} tracked file(s), and knip leaves out what .gitignore matches: ${ignored.slice(0, 5).join(", ")}. Fix: change the rule so that it no longer matches them, or remove the files from git if they don't belong there`;
  const isFromThisChange = (ctx.snapshot.changedAll ?? []).some(
    (file) => path.posix.basename(file) === ".gitignore" || ignored.includes(file),
  );
  if (isFromThisChange) throw new Error(problem);
  warn(ctx, `knip: ${problem}`);
}

function copyKnipConfig(rootDir, baseDir, folder, folderOnBase = folder) {
  if (!fs.existsSync(path.join(baseDir, folderOnBase))) return;
  for (const name of KNIP_CONFIG_FILES) {
    const head = path.join(rootDir, folder, name);
    const base = path.join(baseDir, folderOnBase, name);
    fs.rmSync(base, { force: true });
    if (fs.existsSync(head)) fs.copyFileSync(head, base);
  }
  const manifests = [path.join(rootDir, folder), path.join(baseDir, folderOnBase)].map((dir) =>
    path.join(dir, "package.json"),
  );
  if (!manifests.every((manifest) => fs.existsSync(manifest))) return;
  const [head, base] = manifests.map((manifest) => parseManifest(fs.readFileSync(manifest)));
  fs.writeFileSync(manifests[1], JSON.stringify({ ...base, knip: head.knip }));
}

function copyKnipConfigs({ rootDir, snapshot }, baseDir, manifests) {
  const folders = [
    ...listPackageRoots(rootDir, snapshot.repoFiles),
    ...manifests.map((manifest) => path.posix.dirname(manifest)),
  ].flatMap(withEnclosingFolders);
  const formerFolders = listFormerFolders({ rootDir, snapshot });
  const movedAway = new Set(formerFolders.values());
  for (const folder of new Set([...folders, ...formerFolders.keys()])) {
    if (movedAway.has(folder) || isLinkedFolder(rootDir, folder)) continue;
    copyKnipConfig(rootDir, baseDir, folder, formerFolders.get(folder));
  }
}

function replaceInvalidManifests(rootDir, baseDir, manifests) {
  for (const manifest of manifests) {
    const [head, base] = [rootDir, baseDir].map((dir) => path.join(dir, manifest));
    try {
      parseManifest(fs.readFileSync(base));
    } catch {
      fs.rmSync(base);
      if (fs.existsSync(head)) fs.copyFileSync(head, base);
    }
  }
}

function scanBaseTree(judged) {
  const { rootDir, snapshot, packages } = judged;
  const files = snapshot.listBaseTreeFiles(() => true);
  const manifests = files.filter((p) => MANIFEST_PATTERN.test(p));
  if (manifests.length === 0) return [];
  return withBaseTree(rootDir, snapshot.diffBaseRef, (baseDir, copyTop) => {
    linkPackageFolders(baseDir, packages.onBase);
    const foldersInstalledFromBase = new Set(packages.onBase.map(({ folder }) => folder));
    for (const manifest of manifests) {
      if (foldersInstalledFromBase.has(path.posix.dirname(manifest))) continue;
      const current = snapshot.renames.get(manifest) ?? manifest;
      const installedDir = path.join(rootDir, path.dirname(current), "node_modules");
      const baseModules = path.join(baseDir, path.dirname(manifest), "node_modules");
      if (fs.existsSync(installedDir) && !fs.existsSync(baseModules)) {
        linkInstalledPackages(installedDir, baseModules);
      }
    }
    replaceInvalidManifests(rootDir, baseDir, manifests);
    if (judged.isConfigEdited) copyKnipConfigs(judged, baseDir, manifests);
    const onBase = { ...judged, rootDir: baseDir, copyTop };
    return runKnipInPackages(onBase, listActiveRoots(onBase, files));
  });
}

function listPackagesForBase({ onBase, onHead }) {
  const foldersInstalledFromBase = new Set(onBase.map(({ folder }) => folder));
  return [...onBase, ...onHead.filter(({ folder }) => !foldersInstalledFromBase.has(folder))];
}

const listPackagesInFormerFolders = ({ rootDir, snapshot }) =>
  movedManifests(snapshot)
    .filter(([former]) => fs.existsSync(path.join(rootDir, former)))
    .map(([former, current]) => ({
      installedDir: path.join(rootDir, path.dirname(current), "node_modules"),
      folder: path.posix.dirname(former),
    }));

function linkMissingPackages(judged) {
  const { rootDir, isUnchangedBase, packages } = judged;
  linkPackageFolders(rootDir, isUnchangedBase ? listPackagesForBase(packages) : packages.onHead);
  linkPackageFolders(rootDir, listPackagesInFormerFolders(judged));
}

function canRunInPlace(judged) {
  const { rootDir, packages, isConfigEdited, openResults } = judged;
  if (isConfigEdited && openResults) return false;
  const installed = [...packages.onHead, ...listPackagesInFormerFolders(judged)];
  return !installed.some((folder) => lacksPackages(rootDir, folder));
}

function withPackages(judged, run) {
  if (judged.copyTop === undefined) {
    return canRunInPlace(judged) ? run(judged) : withChangedFiles(judged, [], run);
  }
  linkMissingPackages(judged);
  return run(judged);
}

const withChangedFiles = (judged, entries, run) =>
  withWorkCopy(judged.rootDir, entries, (rootDir, copyTop) =>
    withPackages({ ...judged, rootDir, copyTop }, run),
  );

const checksEveryPackage = ({ mode, maxFindings }) => mode !== "auto" || maxFindings !== undefined;

function listActiveRoots(judged, files = judged.snapshot.repoFiles) {
  const { rootDir } = judged;
  const roots = listPackageRoots(rootDir, files);
  return checksEveryPackage(judged)
    ? roots
    : roots.filter((root) => findConfigFolder(rootDir, root) !== undefined);
}

function judgeTree(judged) {
  const { mode, maxFindings, snapshot } = judged;
  const roots = listActiveRoots(judged);
  if (roots.length === 0) {
    return evaluateStaticAnalysisRatchet({
      tool: "knip",
      findings: [],
      mode,
      skippedReason:
        "No explicit knip config (a knip config file or package.json#knip) or ratchet ceiling found",
    });
  }
  const findings = runKnipInPackages(judged, roots)
    .map(judged.explain)
    .filter((item) => !judged.clearedByNamedEntries?.has(findingKey(item)));
  const baseFindings =
    mode === "auto" && snapshot.resolvedBaseRef && findings.length > 0
      ? snapshot.atCurrentPaths(scanBaseTree(judged))
      : undefined;
  return evaluateStaticAnalysisRatchet({ tool: "knip", findings, baseFindings, maxFindings, mode });
}

const isWildcardEntry = (entry) => /[*?[(!]|\{[^}]*\.\.[^}]*\}/u.test(entry.replace(/!$/u, ""));

function withoutNamedEntries({ entry, workspaces, ...config }) {
  return {
    ...config,
    ...(entry === undefined ? {} : { entry: [entry].flat().filter(isWildcardEntry) }),
    ...(workspaces === undefined
      ? {}
      : {
          workspaces: Object.fromEntries(
            Object.entries(workspaces).map(([name, workspace]) => [
              name,
              withoutNamedEntries(workspace),
            ]),
          ),
        }),
  };
}

function withoutNamedEntriesIn(rootDir, folder) {
  const contents = KNIP_CONFIG_FILES.flatMap((name) => {
    const file = path.posix.join(folder, name);
    const content = workingFile(rootDir, file);
    return content instanceof Buffer && !CODE_CONFIG_PATTERN.test(file)
      ? [{ file, content: JSON.stringify(withoutNamedEntries(parseJsonConfig(content))) }]
      : [];
  });
  const file = path.posix.join(folder, "package.json");
  const manifest = workingFile(rootDir, file);
  const field = packageField(manifest, "knip");
  if (!field) return contents;
  const settings = JSON.stringify(withoutNamedEntries(JSON.parse(field)));
  return [...contents, { file, content: withKnipField(manifest, settings) }];
}

function findClearedByNamedEntries(judged, own) {
  const { rootDir, explain } = judged;
  const roots = listActiveRoots(judged);
  const contents = [...new Set(roots.flatMap(withEnclosingFolders))].flatMap((folder) =>
    withoutNamedEntriesIn(rootDir, folder),
  );
  if (contents.length === 0) return new Set();
  const remaining = new Set([...own.blockingFindings, ...own.advisoryFindings].map(findingKey));
  return new Set(
    withChangedFiles(judged, contents, (copy) => runKnipInPackages(copy, roots))
      .map((item) => findingKey(explain(item)))
      .filter((key) => !remaining.has(key)),
  );
}

function assertStillChecked(ctx, homeless) {
  const { rootDir, isOffOnBase, snapshot } = ctx;
  if (isOffOnBase || !snapshot.resolvedBaseRef || homeless.length === 0) return;
  const hasConfigOnBase = createBaseConfigLookup(rootDir, snapshot);
  const wasChecked = (folder) =>
    checksEveryPackage(ctx) || withEnclosingFolders(folder).some(hasConfigOnBase);
  const removed = snapshot
    .listBaseTreeFiles((file) => MANIFEST_PATTERN.test(file))
    .map((file) => path.posix.dirname(file))
    .filter((folder) => homeless.some((file) => contains(folder, file)) && wasChecked(folder));
  if (removed.length === 0) return;
  const files = homeless.filter((file) => removed.some((folder) => contains(folder, file)));
  throw new Error(
    `this change removes the package.json from ${listSome(removed)}, so knip would no longer check ${listSome(files)}. Fix: keep a package.json in that folder or in one above it, or delete the files. Not a fix: turning knip off`,
  );
}

function reportUncheckedFiles(ctx, homeless) {
  if (homeless.length === 0) return;
  warn(
    ctx,
    `knip: not checked, because they belong to no package.json: ${listSome(homeless)}. ${TO_CHECK_THEM}`,
  );
}

export function checkKnip(ctx) {
  const { rootDir, env, mode, snapshot } = ctx;
  const jsFiles = snapshot.repoFiles.filter((p) => JS_TS_PATTERN.test(p));
  const roots = listPackageRoots(rootDir, snapshot.repoFiles);
  const homeless = jsFiles.filter((file) => findOwningRoot(roots, file) === undefined);
  assertStillChecked(ctx, homeless);
  if (roots.length === 0) {
    return evaluateStaticAnalysisRatchet({
      tool: "knip",
      findings: [],
      mode,
      skippedReason:
        jsFiles.length === 0
          ? "No JavaScript or TypeScript files found"
          : `No package.json covers the JavaScript or TypeScript files (${listSome(jsFiles)}). ${TO_CHECK_THEM}`,
    });
  }
  const comparisons = compareKnipConfigs(rootDir, snapshot, roots);
  const isConfigEdited = comparisons.some(({ edited }) => edited.length > 0);
  const incomparable = comparisons.filter(({ cannotCompare }) => cannotCompare);
  const explain = createExplainer(rootDir, roots);
  if (!isConfigEdited && listActiveRoots(ctx).length === 0) return judgeTree(ctx);
  reportIgnoredSource(ctx);
  reportUncheckedFiles(ctx, homeless);
  const packages = installPackageRootDependencies(
    rootDir,
    roots,
    snapshot.resolvedBaseRef || "HEAD",
    env,
    { log: ctx.log, renames: snapshot.renames },
  );
  const cacheDir = isConfigEdited ? undefined : openKnipCache(ctx);
  const openResults = openKnipResults(env, PINNED_KNIP_VERSION);
  const checked = { ...ctx, explain, packages, cacheDir, openResults, isConfigEdited };
  const judge = (judged) => withPackages(judged, judgeTree);
  if (incomparable.length > 0) {
    warn(
      ctx,
      `knip: the configuration on ${snapshot.baseRef} cannot be used in ${listSome(incomparable.map(({ folder }) => describeFolder(folder)))}, so only the configuration of this change applies there until a corrected one merges`,
    );
  }
  const configuration = {
    tool: "knip",
    changedConfig: comparisons
      .filter((comparison) => !incomparable.includes(comparison))
      .flatMap(({ edited }) => edited),
    readChange: (own) => ({ clearedByNamedEntries: findClearedByNamedEntries(checked, own) }),
  };
  return judgeWithOwnAndBaseConfig(checked, configuration, judge);
}
