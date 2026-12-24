import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { findConfigFolder, readOwnConfig } from "./knip-package-roots.mjs";

const ANY_SOURCE_FILE = "**";
const isNegated = (pattern) => pattern.startsWith("!");

function matchInside(parts, folders) {
  if (parts.length === 0) return [];
  if (folders.length === 0) return [parts.join("/")];
  const [part, ...rest] = parts;
  if (part === "**") {
    return [...matchInside(rest, folders), ...matchInside(parts, folders.slice(1))];
  }
  return path.posix.matchesGlob(folders[0], part) ? matchInside(rest, folders.slice(1)) : [];
}

export function patternsInside(patterns, folder) {
  return [patterns].flat().flatMap((pattern) => {
    const [, negation, glob] = /^(!?)(?:\.\/)?(.*)$/su.exec(pattern);
    const inside = matchInside(glob.split("/"), folder.split("/"));
    return [...new Set(inside)].map((relative) => `${negation}${relative}`);
  });
}

export function settingsInside(settings, folder) {
  const {
    entry,
    project,
    ignore,
    ignoreFiles,
    ignoreIssues,
    ignoreWorkspaces,
    workspaces,
    ...rest
  } = settings;
  const inside = (patterns = []) => patternsInside(patterns, folder);
  const entries = inside(entry);
  const projects = inside(project);
  if (entries.some((pattern) => !isNegated(pattern))) rest.entry = entries;
  if (projects.length > 0) {
    rest.project = projects.every(isNegated) ? [ANY_SOURCE_FILE, ...projects] : projects;
  }
  if (workspaces) rest.workspaces = { ".": settingsInside(workspaces["."] ?? {}, folder) };
  return {
    ...rest,
    ignore: inside(ignore),
    ignoreFiles: inside(ignoreFiles),
    ignoreIssues: Object.fromEntries(
      Object.entries(ignoreIssues ?? {}).flatMap(([pattern, types]) =>
        inside(pattern).map((relative) => [relative, types]),
      ),
    ),
  };
}

export function withInheritedConfig(rootDir, folder, run) {
  const configFolder = findConfigFolder(rootDir, folder);
  if (configFolder === undefined || configFolder === folder) return run([]);
  const { codeFile, settings } = readOwnConfig(rootDir, configFolder);
  if (codeFile) {
    throw new Error(
      `${folder} has no knip configuration of its own, and ${codeFile} above it is code, whose path patterns cannot be applied to ${folder}. Fix: delete ${codeFile} and write its settings to knip.json in the same folder. Not a fix: turning knip off`,
    );
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-knip-"));
  try {
    const file = path.join(tmpDir, "knip.json");
    const inherited = settingsInside(settings, path.posix.relative(configFolder, folder));
    fs.writeFileSync(file, JSON.stringify(inherited));
    return run(["--config", file]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
