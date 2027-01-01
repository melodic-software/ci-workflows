import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { KNIP_CONFIG_FILES } from "./knip-package-roots.mjs";
import { removeUnused } from "./package-store.mjs";

const KEY_FILE = "settings-key";
const SETTINGS_PATTERN =
  /^(?:package\.json|[jt]sconfig.*\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock)$/u;

const isSettingsFile = (file) => {
  const name = path.posix.basename(file);
  return SETTINGS_PATTERN.test(name) || KNIP_CONFIG_FILES.includes(name);
};

const extendedNames = (content) =>
  [...content.matchAll(/"extends"\s*:\s*(?:"[^"]*"|\[[^\]]*\])/gu)]
    .flatMap(([setting]) => [...setting.matchAll(/"([^"]+)"/gu)].slice(1))
    .map(([, target]) => `${path.posix.basename(target, ".json")}.json`);

function readSettings(rootDir, repoFiles) {
  const settings = new Map();
  let files = repoFiles.filter(isSettingsFile);
  while (files.length > 0) {
    const names = new Set();
    for (const file of files) {
      const content = fs.readFileSync(path.join(rootDir, file), "utf8");
      settings.set(file, content);
      for (const name of extendedNames(content)) names.add(name);
    }
    files = repoFiles.filter((file) => names.has(path.posix.basename(file)) && !settings.has(file));
  }
  return settings;
}

const hashSettings = (rootDir, repoFiles) =>
  createHash("sha256")
    .update(JSON.stringify([...readSettings(rootDir, repoFiles)]))
    .digest("hex");

const readKey = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined);

export function openKnipCache({ rootDir, env, snapshot }) {
  const parent = env.AUTOMATION_SA_RESULTS_CACHE_DIR;
  if (!parent) return undefined;
  const cacheDir = path.resolve(parent, "knip");
  const keyFile = path.join(cacheDir, KEY_FILE);
  const key = hashSettings(rootDir, snapshot.repoFiles);
  if (readKey(keyFile) !== key) {
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(keyFile, key);
  }
  return cacheDir;
}

export function openRootCache(cacheDir, root) {
  const location = path.join(cacheDir, `root-${encodeURIComponent(root)}`);
  return { args: ["--cache", "--cache-location", location], isNew: !fs.existsSync(location) };
}

const readNames = (folder) => fs.readdirSync(folder).sort();

const PACKAGES_FOLDER = "node_modules";
const isInPackages = (file) => file.split("/").includes(PACKAGES_FOLDER);

function describeInstalled(folder, { mtimeMs }) {
  const manifest = path.join(folder, "package.json");
  return fs.existsSync(manifest) ? fs.readFileSync(manifest, "utf8") : [readNames(folder), mtimeMs];
}

function listContent(folder, ownCache) {
  if (folder === ownCache) return [];
  return readNames(folder)
    .filter((name) => name !== PACKAGES_FOLDER)
    .map((name) => {
      const abs = path.join(folder, name);
      const stat = fs.lstatSync(abs);
      return [name, stat.isDirectory() ? listContent(abs, ownCache) : [stat.size, stat.mtimeMs]];
    });
}

function describeOutside(link, { file, ownCache }) {
  const stat = fs.statSync(link, { throwIfNoEntry: false });
  if (stat === undefined) return "absent";
  if (!stat.isDirectory()) return [stat.size, stat.mtimeMs];
  return isInPackages(file)
    ? describeInstalled(link, stat)
    : listContent(fs.realpathSync(link), ownCache);
}

function describeEntry(abs, stat, place) {
  if (!stat.isSymbolicLink()) return [stat.mode, fs.readFileSync(abs)];
  const target = fs.readlinkSync(abs);
  return path.isAbsolute(target) ? [describeOutside(abs, place)] : [target];
}

function addFolder(tree, folder) {
  const { hash, top, ownCache } = tree;
  for (const name of readNames(path.join(top, folder))) {
    const file = path.posix.join(folder, name);
    const abs = path.join(top, file);
    const stat = fs.lstatSync(abs);
    if (file === ".git") continue;
    if (stat.isDirectory()) addFolder(tree, file);
    else addParts(hash, [file, ...describeEntry(abs, stat, { file, ownCache })]);
  }
}

function addParts(hash, parts) {
  for (const part of parts) {
    const bytes = part instanceof Buffer ? part : Buffer.from(JSON.stringify(part));
    hash.update(`${String(bytes.length)}:`).update(bytes);
  }
}

const GIT_EXCLUDE_FILE = path.join(".git", "info", "exclude");

function hashTree(top, ownCache) {
  const hash = createHash("sha256");
  try {
    addParts(hash, [readKey(path.join(top, GIT_EXCLUDE_FILE)) ?? ""]);
    addFolder({ hash, top, ownCache }, "");
  } catch (error) {
    if (error.code === undefined) throw error;
    return undefined;
  }
  return hash.digest("hex");
}

function storeResult(file, result) {
  const unfinished = `${file}.${String(process.pid)}`;
  fs.writeFileSync(unfinished, JSON.stringify(result));
  fs.renameSync(unfinished, file);
}

export function openKnipResults(env, version) {
  const parent = env.AUTOMATION_SA_RESULTS_CACHE_DIR;
  if (!parent) return undefined;
  const store = path.resolve(parent, "knip-results");
  fs.mkdirSync(store, { recursive: true });
  removeUnused(store, Date.now());
  const ownCache = fs.realpathSync(parent);
  return (top, folder) => {
    const tree = hashTree(top, ownCache);
    if (tree === undefined) return undefined;
    return (root, run) => {
      const key = [version, process.version, tree, path.relative(top, folder), root];
      const name = createHash("sha256").update(JSON.stringify(key)).digest("hex");
      const file = path.join(store, `${name}.json`);
      if (fs.existsSync(file)) {
        const now = new Date();
        fs.utimesSync(file, now, now);
        return JSON.parse(fs.readFileSync(file, "utf8"));
      }
      const result = run();
      storeResult(file, result);
      return result;
    };
  };
}
