/**
 * Knip JS/TS dead-code static-analysis adapter for `check-static-analysis`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  evaluateStaticAnalysisRatchet,
  parseKnipJsonFindings,
} from "#automation-core/checks";

import {
  BASE_FILE_UNREADABLE,
  JS_TS_PATTERN,
  readBaseFile,
  stageBaseSnapshots,
} from "./git-snapshots.mjs";
import {
  assertProcessSucceeded,
  assertValidJsonPayload,
  resolveTrustedNpmBinary,
} from "./npm-provisioner.mjs";

const PINNED_KNIP_VERSION = "6.49.0";

/** The files knip reads as its configuration. */
const KNIP_CONFIG_FILES = [
  "knip.json",
  "knip.jsonc",
  ".knip.json",
  ".knip.jsonc",
  "knip.ts",
  "knip.js",
  "knip.config.ts",
  "knip.config.js",
];
const CODE_CONFIG_PATTERN = /\.[jt]s$/u;
const LOCAL_IMPORT_PATTERN =
  /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'`](\.{1,2}(?:\/[^"'`]*)?)["'`]/gu;
const MODULE_SUFFIXES = [
  "ts",
  "js",
  "mts",
  "mjs",
  "cts",
  "cjs",
  "json",
].flatMap((ext) => [`.${ext}`, `/index.${ext}`]);

/**
 * One field of a `package.json`, serialized for comparison: `undefined` when the file is
 * absent or has no such field, and `null` when it is not valid JSON.
 * @param {Buffer | null} content
 * @param {"knip" | "type"} name
 * @returns {string | undefined | null}
 */
function packageField(content, name) {
  if (content === null) return undefined;
  try {
    const pkg = JSON.parse(content.toString().replace(/^\uFEFF/u, ""));
    return JSON.stringify(
      pkg && typeof pkg === "object" ? pkg[name] : undefined,
    );
  } catch {
    return null;
  }
}

/** Marks a path that exists in the working tree but is not a regular file. */
const NOT_A_REGULAR_FILE = Symbol("not a regular file");
const DIRECTORY = Symbol("directory");

/**
 * The bytes of `relPath` under `rootDir` as knip would read them, `null` when it is absent,
 * {@link DIRECTORY}, or {@link NOT_A_REGULAR_FILE} for anything else.
 * @param {string} rootDir
 * @param {string} relPath
 * @returns {Buffer | null | typeof DIRECTORY | typeof NOT_A_REGULAR_FILE}
 */
function workingFile(rootDir, relPath) {
  const abs = path.join(rootDir, relPath);
  let stats;
  try {
    stats = fs.lstatSync(abs);
  } catch {
    return null;
  }
  if (stats.isDirectory()) return DIRECTORY;
  return stats.isFile() ? fs.readFileSync(abs) : NOT_A_REGULAR_FILE;
}

/**
 * `rootDir` relative to the repository root, with a trailing slash unless it is the root,
 * or `null` when git can't tell.
 * @param {string} rootDir
 * @returns {string | null}
 */
function repoPrefix(rootDir) {
  const res = spawnSync("git", ["rev-parse", "--show-prefix"], {
    cwd: rootDir,
    encoding: "utf8",
  });
  return res.status === 0 ? res.stdout.replace(/\n$/u, "") : null;
}

/**
 * Whether a symbolic link leads to `rootDir` from the repository root, so that its files
 * are not the ones the base branch has under the same path.
 * @param {string} rootDir
 * @param {string} prefix
 * @returns {boolean}
 */
function isReachedThroughLink(rootDir, prefix) {
  const depth = prefix.split("/").length - 1;
  const top = path.resolve(rootDir, "../".repeat(depth));
  return (
    path.resolve(top, prefix) !== path.resolve(rootDir) ||
    fs.lstatSync(top).isSymbolicLink()
  );
}

/** @param {{ head: unknown; base: unknown }} file */
function isChanged({ head, base }) {
  return head instanceof Buffer && base instanceof Buffer
    ? !head.equals(base)
    : head !== base;
}

/**
 * The first local module that a JavaScript or TypeScript knip configuration imports,
 * directly or through another one, and that the working tree has in another form than the
 * base branch. Bare imports are left out, because dependencies are installed from the
 * base branch's manifest.
 * @param {(name: string) => { name: string; head: unknown; base: unknown }} read
 * @param {readonly { name: string; head: unknown; base: unknown }[]} configs
 * @returns {string | undefined}
 */
function changedConfigImport(read, configs) {
  const queue = configs.filter(({ name }) => CODE_CONFIG_PATTERN.test(name));
  const seen = new Set(KNIP_CONFIG_FILES);
  for (const { name, head } of queue) {
    if (!(head instanceof Buffer)) continue;
    for (const [, specifier] of head
      .toString()
      .matchAll(LOCAL_IMPORT_PATTERN)) {
      const target = path.posix.join(path.posix.dirname(name), specifier);
      const stem = target.replace(/\.[cm]?[jt]s$/u, "");
      for (const file of [target, ...MODULE_SUFFIXES.map((s) => stem + s)]) {
        if (seen.has(file)) continue;
        seen.add(file);
        const module = read(file);
        if (module.head !== DIRECTORY && isChanged(module)) return file;
        queue.push(module);
      }
    }
  }
  return undefined;
}

/**
 * Why knip can't run here with the base branch's knip configuration, or `undefined` when
 * every file knip reads as its configuration, and the `knip` field of `package.json`, is
 * byte-for-byte as on the base branch. The working tree is compared, not the diff, so
 * renames, untracked files and other letter cases are all seen. For a JavaScript or
 * TypeScript configuration, the local modules it imports and the `type` field of
 * `package.json`, which decides how it loads, are compared too.
 * @param {string} rootDir
 * @param {Record<string, any>} snapshot
 * @returns {string | undefined}
 */
export function knipConfigChange(rootDir, snapshot) {
  const baseRef = snapshot.resolvedBaseRef;
  if (!baseRef) return undefined;
  const prefix = repoPrefix(rootDir);
  if (prefix === null)
    return "the knip root could not be located in the repository";
  if (isReachedThroughLink(rootDir, prefix))
    return "the knip root is reached through a symbolic link";
  const read = (name) => ({
    name,
    head: workingFile(rootDir, name),
    base: readBaseFile(rootDir, baseRef, `${prefix}${name}`),
  });
  const configs = KNIP_CONFIG_FILES.map(read);
  const pkg = read("package.json");
  if ([...configs, pkg].some(({ base }) => base === BASE_FILE_UNREADABLE)) {
    return "the base branch's knip configuration could not be read as regular files";
  }
  const differs = configs.filter(isChanged).map(({ name }) => name);
  if (differs.length > 0) return `this change edits ${differs.join(", ")}`;
  if (pkg.head === NOT_A_REGULAR_FILE || pkg.head === DIRECTORY)
    return "package.json is not a regular file";
  const head = packageField(pkg.head, "knip");
  if (head === null || head !== packageField(pkg.base, "knip"))
    return "this change edits the knip field of package.json";
  const usesCode = configs.some(
    ({ name, head: content }) =>
      content !== null && CODE_CONFIG_PATTERN.test(name),
  );
  if (!usesCode) return undefined;
  if (packageField(pkg.head, "type") !== packageField(pkg.base, "type"))
    return "this change edits the type field of package.json";
  const imported = changedConfigImport(read, configs);
  return imported === undefined
    ? undefined
    : `this change edits ${imported}, which the knip configuration imports`;
}

/**
 * Return true when `rootDir` declares an explicit Knip configuration.
 * @param {string} rootDir
 * @returns {boolean}
 */
function hasExplicitKnipConfig(rootDir) {
  if (
    KNIP_CONFIG_FILES.some((name) => fs.existsSync(path.join(rootDir, name)))
  ) {
    return true;
  }
  const pkgPath = path.join(rootDir, "package.json");
  return (
    fs.existsSync(pkgPath) &&
    typeof packageField(fs.readFileSync(pkgPath), "knip") === "string"
  );
}

/**
 * Execute trusted `knip --reporter json` in `cwd`, failing closed on execution/parse errors.
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} env
 */
function runKnip(cwd, env) {
  const cmd = resolveTrustedNpmBinary(
    "knip",
    `knip@${PINNED_KNIP_VERSION}`,
    env,
  );
  const res = spawnSync(cmd[0], [...cmd.slice(1), "--reporter", "json"], {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assertProcessSucceeded("knip", res, [0, 1]);
  assertValidJsonPayload("knip", res.stdout || "", "object");
  return parseKnipJsonFindings(res.stdout || "", cwd);
}

/**
 * Run Knip dead-code ratchet check against `ctx.rootDir` using the shared repository snapshot.
 * @param {Record<string, any>} ctx
 */
export function checkKnip(ctx) {
  const { rootDir, env, mode, maxFindings, snapshot } = ctx;
  const pkgPath = path.join(rootDir, "package.json");
  const jsFiles = snapshot.repoFiles.filter((p) => JS_TS_PATTERN.test(p));
  if (!fs.existsSync(pkgPath) || jsFiles.length === 0) {
    return evaluateStaticAnalysisRatchet({
      tool: "knip",
      findings: [],
      mode,
      skippedReason: "No package.json with JS/TS source files found",
    });
  }
  const configChange = knipConfigChange(rootDir, snapshot);
  if (configChange !== undefined) {
    const reason = `knip runs only with the base branch's knip configuration, and ${configChange}`;
    (ctx.log ?? ((line) => process.stderr.write(`${line}\n`)))(
      `[warn] knip: skipped: ${reason}`,
    );
    return evaluateStaticAnalysisRatchet({
      tool: "knip",
      findings: [],
      mode,
      skippedReason: reason,
    });
  }
  const configured = hasExplicitKnipConfig(rootDir);
  if (!configured && mode === "auto" && maxFindings === undefined) {
    return evaluateStaticAnalysisRatchet({
      tool: "knip",
      findings: [],
      mode,
      skippedReason:
        "No explicit knip config (a knip config file or package.json#knip) or ratchet ceiling found",
    });
  }
  const findings = runKnip(rootDir, env);
  const changedJs = snapshot.changedAll
    ? snapshot.changedAll.filter((p) => JS_TS_PATTERN.test(p))
    : undefined;
  let baseFindings;
  if (snapshot.resolvedBaseRef) {
    const baseTreeFiles = snapshot.listBaseTreeFiles(() => true);
    const { tmpDir, staged } = stageBaseSnapshots(
      rootDir,
      snapshot.resolvedBaseRef,
      baseTreeFiles,
    );
    try {
      baseFindings =
        staged.length > 0 && fs.existsSync(path.join(tmpDir, "package.json"))
          ? runKnip(tmpDir, env)
          : [];
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  return evaluateStaticAnalysisRatchet({
    tool: "knip",
    findings,
    ...(baseFindings === undefined ? {} : { baseFindings }),
    ...(changedJs ? { changedFiles: changedJs } : {}),
    ...(maxFindings === undefined ? {} : { maxFindings }),
    mode,
  });
}
