import path from "node:path";

import {
  findConfigFolder,
  findOwningRoot,
  listWorkspacePatterns,
  readOwnConfig,
} from "./knip-package-roots.mjs";

const CODES_ABOUT_USE = new Set([
  "files",
  "exports",
  "types",
  "nsExports",
  "nsTypes",
  "enumMembers",
  "namespaceMembers",
]);

export const TO_CHECK_THEM =
  'To check them: if a workflow or shell script runs them, add a package.json to the folder that holds them and name them in "entry" of a knip.json there. If another package uses them, first merge only a knip.json in the folder that holds both, with "." and that package, including its own knip settings, under "workspaces", and then add a package.json to that folder';

const describeFolder = (folder) => (folder === "." ? "the repository root" : folder);

function createEntryAdvice(rootDir, root) {
  if (listWorkspacePatterns(rootDir, root).length > 0) {
    return () =>
      `name its path inside its workspace, without wildcards, in "entry" of that workspace, under "workspaces" of the knip configuration in ${describeFolder(root)} instead`;
  }
  if (root === ".") {
    return () => 'name its path, without wildcards, in "entry" of the knip configuration instead';
  }
  const configFolder = findConfigFolder(rootDir, root);
  if (configFolder === undefined) {
    return (file) =>
      `add a knip.json with "entry": ["${path.posix.relative(root, file)}"] to ${root} instead`;
  }
  const { settings } = readOwnConfig(rootDir, configFolder);
  const setting = settings?.workspaces ? '"entry" of "." under "workspaces"' : '"entry"';
  const place = `${setting} of the knip configuration in ${describeFolder(configFolder)}`;
  return (file) => `name "${path.posix.relative(configFolder, file)}" in ${place} instead`;
}

function describeWorkspaces(rootDir, root, enclosing) {
  if (enclosing === undefined) return "";
  const member = path.posix.relative(enclosing, root);
  const listing = ` If code outside ${root} uses it, list "." and "${member}" under "workspaces" of the knip configuration in ${describeFolder(enclosing)}, and move the "entry" and "project" there under ".".`;
  return findConfigFolder(rootDir, root) === root
    ? `${listing} Then also move the settings of the knip configuration in ${root} under "${member}" there and delete it, because knip no longer reads it.`
    : listing;
}

export function createExplainer(rootDir, roots) {
  const advice = new Map(
    roots.map((root) => {
      const others = roots.filter((other) => other !== root);
      return [
        root,
        {
          adviseEntry: createEntryAdvice(rootDir, root),
          workspaces: describeWorkspaces(rootDir, root, findOwningRoot(others, root)),
        },
      ];
    }),
  );
  return (finding) => {
    const root = findOwningRoot(roots, finding.file);
    if (root === undefined) return finding;
    const { adviseEntry, workspaces } = advice.get(root);
    const message =
      finding.code === "files"
        ? `knip finds nothing that uses this file. Fix: delete it. If a workflow, a shell script or a computed path uses it, ${adviseEntry(finding.file)}. Not a fix: naming a file there that nothing uses.`
        : finding.message;
    if (workspaces === "" || !CODES_ABOUT_USE.has(finding.code)) return { ...finding, message };
    return {
      ...finding,
      message: `${message}${message.endsWith(".") ? "" : "."}${workspaces}`,
    };
  };
}
