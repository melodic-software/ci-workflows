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

export function listSome(files) {
  const more = files.length > 5 ? ` and ${String(files.length - 5)} more` : "";
  return `${files.slice(0, 5).join(", ")}${more}`;
}

export const describeFolder = (folder) => (folder === "." ? "the repository root" : folder);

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

function describeWorkspaces(rootDir, outer, members, user) {
  const own = readOwnConfig(rootDir, outer);
  const edit = own === undefined ? "a new knip.json" : `an edit of ${own.source}`;
  const names = members.map((member) => `"${path.posix.relative(outer, member)}"`);
  const member = names.length === 1 ? names[0] : "that package";
  const listing = ` If code ${user} uses it, first merge only ${edit} in ${describeFolder(outer)} that lists "." and ${member} under "workspaces" and moves the "entry" and "project" there under ".".`;
  return members.some((folder) => findConfigFolder(rootDir, folder) === folder)
    ? `${listing} In the same edit, move the knip settings that the package has of its own under ${member} there and delete them in the package, because knip no longer reads them.`
    : listing;
}

function adviseWorkspaces(rootDir, roots, root) {
  const findEnclosing = (folder) =>
    findOwningRoot(
      roots.filter((other) => other !== folder),
      folder,
    );
  const enclosing = findEnclosing(root);
  const nested = roots.filter((folder) => findEnclosing(folder) === root);
  return [
    enclosing === undefined
      ? ""
      : describeWorkspaces(rootDir, enclosing, [root], `outside ${root}`),
    nested.length === 0
      ? ""
      : describeWorkspaces(rootDir, root, nested, `in a package inside it (${listSome(nested)})`),
  ].join("");
}

export function createExplainer(rootDir, roots) {
  const advice = new Map(
    roots.map((root) => [
      root,
      {
        adviseEntry: createEntryAdvice(rootDir, root),
        workspaces: adviseWorkspaces(rootDir, roots, root),
      },
    ]),
  );
  return (finding) => {
    const root = findOwningRoot(roots, finding.file);
    if (root === undefined) return finding;
    const { adviseEntry, workspaces } = advice.get(root);
    const message =
      finding.code === "files"
        ? `knip finds nothing that uses this file. Fix: if nothing does, delete it. If a workflow, a shell script or a computed path uses it, ${adviseEntry(finding.file)}. An "entry" list replaces knip's defaults, so it must also name the files that the package starts from, such as its index file. Not a fix: naming a file there that nothing uses.`
        : finding.message;
    if (workspaces === "" || !CODES_ABOUT_USE.has(finding.code)) return { ...finding, message };
    return {
      ...finding,
      message: `${message}${message.endsWith(".") ? "" : "."}${workspaces}`,
    };
  };
}
