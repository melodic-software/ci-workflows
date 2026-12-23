import fs from "node:fs";
import path from "node:path";

import { warn } from "./baseline.mjs";
import {
  BASE_FILE_UNREADABLE,
  deferTerminationSignals,
  readBaseFile,
  SKIP_DIRS_PATTERN,
  withBaseTree,
} from "./git-snapshots.mjs";

const QUOTED_PATTERN = /["']([^"'\n]+)["']/gu;

function readOnBase(rootDir, { resolvedBaseRef, baseRef }, file) {
  const content = readBaseFile(rootDir, resolvedBaseRef, file);
  if (content !== BASE_FILE_UNREADABLE) return content;
  throw new Error(
    `cannot read ${file} on ${baseRef} as a regular file, and a change is not judged by its own configuration alone`,
  );
}

function listExtendedOnBase(rootDir, snapshot, { isConfig, extendsPattern }) {
  const extended = new Set();
  if (!extendsPattern) return extended;
  const pending = snapshot.listBaseTreeFiles(isConfig);
  for (const file of pending) {
    const text = String(readOnBase(rootDir, snapshot, file) ?? "");
    const names = [...text.matchAll(extendsPattern)].flatMap(([, value]) =>
      [...value.matchAll(QUOTED_PATTERN)].map(([, name]) => name),
    );
    for (const name of names) {
      const target = path.posix.join(path.posix.dirname(file), name);
      if (extended.has(target)) continue;
      extended.add(target);
      pending.push(target);
    }
  }
  return extended;
}

function listChangedConfig(rootDir, snapshot, tool) {
  if (!snapshot.resolvedBaseRef || !snapshot.changedAll) return [];
  const extended = listExtendedOnBase(rootDir, snapshot, tool);
  const changed = new Set([...snapshot.changedAll, ...snapshot.renames.keys()]);
  return [...changed]
    .filter(
      (file) =>
        extended.has(file) ||
        (tool.isConfig(file) && !SKIP_DIRS_PATTERN.test(file)),
    )
    .map((file) => ({
      file,
      name: file,
      content: readOnBase(rootDir, snapshot, file),
    }));
}

function assertNoLinkedFolder(rootDir, file) {
  const folders = path.posix.dirname(file).split("/");
  for (const depth of folders.keys()) {
    const folder = folders.slice(0, depth + 1).join("/");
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

function replaceFile(abs, content) {
  const head = fs.lstatSync(abs, { throwIfNoEntry: false });
  const link = head?.isSymbolicLink() ? fs.readlinkSync(abs) : undefined;
  const bytes = head?.isFile() ? fs.readFileSync(abs) : undefined;
  const createdDir =
    content === null
      ? undefined
      : fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.rmSync(abs, { force: true });
  if (content !== null) fs.writeFileSync(abs, content);
  return () => {
    fs.rmSync(createdDir ?? abs, { recursive: true, force: true });
    if (link !== undefined) fs.symlinkSync(link, abs);
    if (bytes !== undefined) fs.writeFileSync(abs, bytes, { mode: head.mode });
  };
}

export function withFilesReplaced(rootDir, contents, run) {
  const replaced = [];
  deferTerminationSignals();
  let outcome;
  try {
    for (const { file, content } of contents) {
      assertNoLinkedFolder(rootDir, file);
      const restore = replaceFile(path.join(rootDir, file), content);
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
    throw new Error(
      `could not restore the content of this change: ${unrestored.join(", ")}`,
    );
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

function failsOnUnchangedBase(rootDir, { resolvedBaseRef }, scanBase) {
  return withBaseTree(rootDir, resolvedBaseRef, (baseDir) => {
    try {
      scanBase(baseDir);
      return false;
    } catch {
      return true;
    }
  });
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
  const kept = base.blockingFindings.filter(
    (item) => !known.has(findingKey(item)),
  );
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
    advisoryFindings: own.advisoryFindings.filter(
      (item) => !keptKeys.has(findingKey(item)),
    ),
    remedy: [...own.remedy, ...remedy],
    summaryMarkdown: `${own.summaryMarkdown}\n${base.summaryMarkdown}\n${remedy.join("\n")}\n`,
  };
}

export function judgeWithOwnAndBaseConfig(ctx, tool, judge) {
  const { rootDir, snapshot, exclusionsOf, limitsOnBase } = ctx;
  const changed =
    tool.changedConfig ?? listChangedConfig(rootDir, snapshot, tool);
  if (changed.length === 0) return judge(ctx);
  const settingsOf = (side) =>
    exclusionsOf
      ? { snapshot: { ...snapshot, exclusions: exclusionsOf[side] } }
      : {};
  const own = judge({ ...ctx, ...settingsOf("head") });
  if ((limitsOnBase ?? ctx).mode === "advisory") return own;
  const baseCtx = {
    ...ctx,
    ...settingsOf("base"),
    ...limitsOnBase,
    hasBaseConfig: true,
    ...tool.readChange?.(own),
  };
  const files = changed.map(({ name }) => name).join(", ");
  let base;
  try {
    base = withFilesReplaced(rootDir, changed, () => judge(baseCtx));
  } catch (error) {
    if (!failsOnUnchangedBase(rootDir, snapshot, tool.scanBase)) {
      throw new Error(
        `with ${files} as on ${snapshot.baseRef}: ${error.message}`,
        { cause: error },
      );
    }
    warn(
      ctx,
      `the tool also fails on ${snapshot.baseRef} itself, so only the configuration of this change applies until a corrected one merges: ${error.message}`,
    );
    return own;
  }
  return requireBoth(own, base, files, snapshot.baseRef);
}
