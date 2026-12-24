import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { evaluateStaticAnalysisRatchet } from "#automation-core/checks";

import { warn } from "./baseline.mjs";
import {
  BASE_FILE_UNREADABLE,
  deferTerminationSignals,
  readBaseEntry,
  repoPrefix,
  SKIP_DIRS_PATTERN,
} from "./git-snapshots.mjs";

const MAX_LINKS_IN_PATH = 40;

function openBaseBranch(rootDir, snapshot) {
  const { resolvedBaseRef, baseRef, changedAll, renames } = snapshot;
  const prefix = repoPrefix(rootDir) ?? "";
  const entries = new Map();
  return {
    listFiles: snapshot.listBaseTreeFiles,
    contains: (file) => !path.posix.join(prefix, file).startsWith("../"),
    changedFiles: [...new Set([...changedAll, ...renames.keys()])].map((file) =>
      path.posix.relative(prefix, file),
    ),
    read: (file) => {
      const known = entries.get(file);
      if (known !== undefined) return known;
      const entry = readBaseEntry(rootDir, resolvedBaseRef, path.posix.join(prefix, file));
      if (entry !== BASE_FILE_UNREADABLE) {
        const read = { file, ...entry };
        entries.set(file, read);
        return read;
      }
      throw new Error(
        `cannot read ${file} on ${baseRef}, and a change is not judged by its own configuration alone. Fix: fetch ${baseRef} in full, then run again`,
      );
    },
  };
}

function followFirstLink(base, file) {
  const parts = file.split("/");
  for (const [depth, part] of parts.entries()) {
    if (part === "..") continue;
    const linkPath = parts.slice(0, depth + 1).join("/");
    const { link } = base.read(linkPath);
    if (link === undefined) continue;
    const folder = path.posix.dirname(linkPath);
    return { linkPath, file: path.posix.join(folder, link, ...parts.slice(depth + 1)) };
  }
  return undefined;
}

function listConfigSources(base, { isConfig, listExtended = () => [] }) {
  const sources = new Set();
  const visited = new Set();
  const readText = (file) => String(base.read(file).content ?? "");
  const pending = base.listFiles(isConfig).map((file) => ({ file, readAs: file, links: 0 }));
  const listTargets = ({ file, readAs, links }) => {
    const { content } = base.read(file);
    if (content instanceof Buffer) {
      return listExtended({
        file: readAs,
        text: String(content),
        folders: [...new Set([path.posix.dirname(file), path.posix.dirname(readAs)])],
        listOnBase: base.listFiles,
        readTextOnBase: readText,
      }).map((target) => ({ file: target, readAs: target, links: 0 }));
    }
    const followed = links < MAX_LINKS_IN_PATH ? followFirstLink(base, file) : undefined;
    if (followed === undefined) return [];
    sources.add(followed.linkPath);
    return [{ file: followed.file, readAs, links: links + 1 }];
  };
  for (const source of pending) {
    for (const target of listTargets(source)) {
      const visit = JSON.stringify([target.file, target.readAs]);
      if (visited.has(visit) || !base.contains(target.file)) continue;
      visited.add(visit);
      sources.add(target.file);
      pending.push(target);
    }
  }
  return sources;
}

function listChangedConfig(base, tool) {
  const sources = listConfigSources(base, tool);
  return base.changedFiles
    .filter((file) => sources.has(file) || (tool.isConfig(file) && !SKIP_DIRS_PATTERN.test(file)))
    .map((file) => ({ name: file, ...base.read(file) }));
}

function assertNoLinkedFolder(rootDir, file) {
  const folders = path.posix.dirname(file).split("/");
  for (const depth of folders.keys()) {
    const folder = folders.slice(0, depth + 1).join("/");
    if (folder === ".") continue;
    const stat = fs.lstatSync(path.join(rootDir, folder), {
      throwIfNoEntry: false,
    });
    if (stat?.isSymbolicLink()) {
      throw new Error(
        `${folder} is a symbolic link, so ${file} cannot be put back as the base branch has it. Fix: commit ${folder} as a folder`,
      );
    }
  }
}

function moveFolderAside(abs) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-folder-"));
  const aside = path.join(tmpDir, "folder");
  const copy = (from, to) => fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
  copy(abs, aside);
  fs.rmSync(abs, { recursive: true });
  return () => {
    copy(aside, abs);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };
}

function replaceFile(abs, { content, link }) {
  const head = fs.lstatSync(abs, { throwIfNoEntry: false });
  const headLink = head?.isSymbolicLink() ? fs.readlinkSync(abs) : undefined;
  const bytes = head?.isFile() ? fs.readFileSync(abs) : undefined;
  const createdDir =
    content === null ? undefined : fs.mkdirSync(path.dirname(abs), { recursive: true });
  const putFolderBack = head?.isDirectory() ? moveFolderAside(abs) : undefined;
  fs.rmSync(abs, { force: true });
  if (link !== undefined) fs.symlinkSync(link, abs);
  else if (content !== null) fs.writeFileSync(abs, content);
  return () => {
    fs.rmSync(createdDir ?? abs, { recursive: true, force: true });
    putFolderBack?.();
    if (headLink !== undefined) fs.symlinkSync(headLink, abs);
    if (bytes !== undefined) fs.writeFileSync(abs, bytes, { mode: head.mode });
  };
}

const removalsFirst = (one, other) => Number(other.content === null) - Number(one.content === null);

export function withFilesReplaced(rootDir, entries, run) {
  const replaced = [];
  deferTerminationSignals();
  let outcome;
  try {
    for (const entry of entries.toSorted(removalsFirst)) {
      const { file } = entry;
      assertNoLinkedFolder(rootDir, file);
      const restore = replaceFile(path.join(rootDir, file), entry);
      replaced.push({ file, restore });
    }
    outcome = { ok: true, value: run() };
  } catch (error) {
    outcome = { ok: false, error };
  }
  const unrestored = replaced.reverse().flatMap(({ file, restore }) => {
    try {
      restore();
      return [];
    } catch (error) {
      return [`${file} (${error.message})`];
    }
  });
  if (unrestored.length > 0) {
    throw new Error(`could not restore the content of this change: ${unrestored.join(", ")}`);
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

export const findingKey = ({ file, line, code, message }) =>
  JSON.stringify([file, line, code, message]);

function explainKeptRules(files, baseRef, marker, remedy) {
  return [
    `Blocked: this change edits ${files}, and ${baseRef} still has other rules there. A change cannot loosen its own checks, so it also has to pass with ${files} as on ${baseRef}. Findings that end in "${marker}" come from that run.`,
    ...remedy,
    `To repeat that run here, put ${files} back as on ${baseRef} (delete what ${baseRef} does not have), then undo that when the findings are gone.`,
    `If you mean to change a rule, merge the edit of ${files} alone first. If no code can satisfy both the old and the new rule, first merge an edit that only switches the old rule off.`,
  ];
}

function requireBoth(own, base, files, baseRef) {
  const run = `with ${files} as on ${baseRef}`;
  const report = {
    ...own.report,
    status: own.ok && base.ok ? own.report.status : "fail",
    summary: `${own.report.summary}; ${run}: ${base.report.summary}`,
  };
  const known = new Set(own.blockingFindings.map(findingKey));
  const kept = base.blockingFindings.filter((item) => !known.has(findingKey(item)));
  if (kept.length === 0) return { ...own, report };
  const marker = `(${run})`;
  const keptKeys = new Set(kept.map(findingKey));
  const remedy = explainKeptRules(
    files,
    baseRef,
    marker,
    base.remedy.filter((line) => !own.remedy.includes(line)),
  );
  return {
    ...own,
    ok: false,
    skipped: false,
    report,
    blockingFindings: [
      ...own.blockingFindings,
      ...kept.map((item) => ({
        ...item,
        message: `${item.message} ${marker}`,
      })),
    ],
    advisoryFindings: own.advisoryFindings.filter((item) => !keptKeys.has(findingKey(item))),
    remedy: [...own.remedy, ...remedy],
    summaryMarkdown: `${own.summaryMarkdown}\n${base.summaryMarkdown}\n${remedy.join("\n")}\n`,
  };
}

function attempt(run) {
  try {
    return { result: run() };
  } catch (error) {
    return { error };
  }
}

function judgeUnchangedBase({ rootDir, snapshot, base, changed, baseCtx, judge }) {
  const entries = new Map(
    [...changed, ...base.changedFiles.map(base.read)]
      .filter(({ isSubmodule }) => !isSubmodule)
      .map((entry) => [entry.file, entry]),
  );
  return withFilesReplaced(rootDir, [...entries.values()], () =>
    attempt(() =>
      judge({
        ...baseCtx,
        isUnchangedBase: true,
        mode: "enforcing",
        maxFindings: undefined,
        snapshot: {
          ...baseCtx.snapshot,
          repoFiles: snapshot.listBaseTreeFiles(() => true),
        },
      }),
    ),
  );
}

function withoutFindingsOfBase(ctx, tool, result, judgeBase) {
  const { baseRef, atCurrentPaths } = ctx.snapshot;
  const { result: onBase, error } = judgeBase();
  if (error) {
    warn(
      ctx,
      `${tool}: ${baseRef} itself could not be checked, so findings that it already has also count: ${error.message}`,
    );
    return result;
  }
  return evaluateStaticAnalysisRatchet({
    tool,
    mode: "auto",
    findings: result.blockingFindings,
    baseFindings: atCurrentPaths(onBase.blockingFindings),
  });
}

export function judgeWithOwnAndBaseConfig(ctx, tool, judge) {
  const { rootDir, snapshot } = ctx;
  if (!snapshot.resolvedBaseRef || !snapshot.changedAll) return judge(ctx);
  const base = openBaseBranch(rootDir, snapshot);
  const changed = tool.changedConfig ?? listChangedConfig(base, tool);
  if (changed.length === 0) return judge(ctx);
  const withChangedConfig = { ...ctx, snapshot: { ...snapshot, hasChangedSettings: true } };
  return judgeChangedConfig(withChangedConfig, tool, judge, { base, changed });
}

function judgeChangedConfig(ctx, tool, judge, { base, changed }) {
  const { rootDir, snapshot, exclusionsOf, limitsOnBase } = ctx;
  const settingsOf = (side) =>
    exclusionsOf ? { snapshot: { ...snapshot, exclusions: exclusionsOf[side] } } : {};
  const own = judge({ ...ctx, ...settingsOf("head") });
  if (ctx.isOffOnBase || (limitsOnBase ?? ctx).mode === "advisory") return own;
  const baseCtx = {
    ...ctx,
    ...settingsOf("base"),
    ...limitsOnBase,
    hasBaseConfig: true,
    ...tool.readChange?.(own),
  };
  const judgeBase = () => judgeUnchangedBase({ rootDir, snapshot, base, changed, baseCtx, judge });
  const files = changed.map(({ name }) => name).join(", ");
  const { result: withBase, error } = withFilesReplaced(rootDir, changed, () =>
    attempt(() => judge(baseCtx)),
  );
  if (error) {
    if (!judgeBase().error) {
      throw new Error(`with ${files} as on ${snapshot.baseRef}: ${error.message}`, {
        cause: error,
      });
    }
    warn(
      ctx,
      `the tool also fails on ${snapshot.baseRef} itself, so only the configuration of this change applies until a corrected one merges: ${error.message}`,
    );
    return own;
  }
  const isComparedWithBase = baseCtx.mode === "auto" && baseCtx.maxFindings === undefined;
  const introduced =
    withBase.ok || isComparedWithBase
      ? withBase
      : withoutFindingsOfBase(ctx, tool.tool, withBase, judgeBase);
  return requireBoth(own, introduced, files, snapshot.baseRef);
}
