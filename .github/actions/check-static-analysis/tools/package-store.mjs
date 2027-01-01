import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DAYS_KEPT_WITHOUT_USE = 7;
const MS_PER_DAY = 86_400_000;

const storeOf = (env) => env.AUTOMATION_SA_PACKAGES_CACHE_DIR || undefined;

export function makeStageDir(env, parent = env.RUNNER_TEMP) {
  fs.mkdirSync(parent, { recursive: true });
  return fs.mkdtempSync(path.join(parent, "sa-deps-"));
}

export const makeInstallDir = (env) => makeStageDir(env, storeOf(env));

const isNpmSetting = (name) => name === "NODE_ENV" || /^npm_config_/iu.test(name);

function hashStage(stageDir, env, options) {
  const files = fs
    .readdirSync(stageDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort()
    .map((file) => [path.relative(stageDir, file), fs.readFileSync(file, "utf8")]);
  const settings = Object.entries(env)
    .filter(([name]) => isNpmSetting(name))
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const platform = [process.version, process.platform, process.arch];
  return createHash("sha256")
    .update(JSON.stringify([files, settings, options, platform]))
    .digest("hex");
}

export function removeUnused(store, now) {
  for (const name of fs.readdirSync(store)) {
    const entry = path.join(store, name);
    const usedAt = fs.statSync(entry, { throwIfNoEntry: false })?.mtimeMs ?? now;
    if (now - usedAt > DAYS_KEPT_WITHOUT_USE * MS_PER_DAY) {
      fs.rmSync(entry, { recursive: true, force: true });
    }
  }
}

function keep(stageDir, stored) {
  try {
    fs.renameSync(stageDir, stored);
    return stored;
  } catch (error) {
    if (!fs.existsSync(stored)) throw error;
    fs.rmSync(stageDir, { recursive: true, force: true });
    return stored;
  }
}

export function installOnce({ stageDir, env, options, install }) {
  const store = storeOf(env);
  if (!store) return { stageDir, reason: install() };
  const stored = path.join(store, hashStage(stageDir, env, options));
  if (fs.existsSync(stored)) {
    const now = new Date();
    fs.utimesSync(stored, now, now);
    fs.rmSync(stageDir, { recursive: true, force: true });
    return { stageDir: stored, reason: "" };
  }
  const reason = install();
  if (reason) return { stageDir, reason };
  removeUnused(store, Date.now());
  return { stageDir: keep(stageDir, stored), reason: "" };
}

export function copyForChanges(stageDir, env) {
  if (!storeOf(env)) return stageDir;
  const copy = makeStageDir(env);
  fs.cpSync(stageDir, copy, { recursive: true, verbatimSymlinks: true });
  return copy;
}
