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

// knip notices an edited source file by itself, but keeps results of unchanged files
// when a setting such as tsconfig paths or package.json#imports changes what they mean.
function hashSettings(rootDir, repoFiles) {
  const hash = createHash("sha256");
  for (const file of repoFiles.filter(isSettingsFile)) {
    const content = fs.readFileSync(path.join(rootDir, file));
    hash.update(`${file}\0${String(content.length)}\0`).update(content);
  }
  return hash.digest("hex");
}

const readKey = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined);

export function openKnipCache({ rootDir, env, snapshot }) {
  const parent = env.AUTOMATION_SA_RESULTS_CACHE_DIR;
  if (!parent) return undefined;
  const cacheDir = path.join(parent, "knip");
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
  const location = path.join(cacheDir, encodeURIComponent(root));
  return {
    args: ["--cache", "--cache-location", location],
    isNew: !fs.existsSync(location),
  };
}
