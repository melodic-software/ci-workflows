import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { KNIP_CONFIG_FILES } from "./knip-package-roots.mjs";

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
  return {
    args: ["--cache", "--cache-location", location],
    isNew: !fs.existsSync(location),
  };
}
