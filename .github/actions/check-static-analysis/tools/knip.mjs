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

/** Files knip reads as its configuration, plus the explicit-config forms this action detects. */
const KNIP_CONFIG_FILES = [
  "knip.json",
  "knip.jsonc",
  ".knip.json",
  ".knip.jsonc",
  "knip.ts",
  "knip.js",
  "knip.config.ts",
  "knip.config.js",
  "knip.config.mjs",
  "knip.config.cjs",
];

/**
 * The `knip` field of a `package.json`, serialized for comparison: `undefined` when the file
 * is absent or has no `knip` field, and `null` when it is not valid JSON.
 * @param {Buffer | string | null} content
 * @returns {string | undefined | null}
 */
function knipField(content) {
  if (content === null) return undefined;
  try {
    const pkg = JSON.parse(content.toString().replace(/^\uFEFF/u, ""));
    return JSON.stringify(
      pkg && typeof pkg === "object" ? pkg.knip : undefined,
    );
  } catch {
    return null;
  }
}

/** Marks a path that exists in the working tree but is not a regular file. */
const NOT_A_REGULAR_FILE = Symbol("not a regular file");

/**
 * The bytes of `relPath` under `rootDir` as knip would read them, `null` when it is absent,
 * or {@link NOT_A_REGULAR_FILE}.
 * @param {string} rootDir
 * @param {string} relPath
 * @returns {Buffer | null | typeof NOT_A_REGULAR_FILE}
 */
function workingFile(rootDir, relPath) {
  const abs = path.join(rootDir, relPath);
  let stats;
  try {
    stats = fs.lstatSync(abs);
  } catch {
    return null;
  }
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
 * Why knip can't run here with the base branch's knip configuration, or `undefined` when
 * every file knip reads as its configuration, and the `knip` field of `package.json`, is
 * byte-for-byte as on the base branch. The working tree is compared, not the diff, so
 * renames, untracked files and other letter cases are all seen. Only these files are
 * compared: modules that a JavaScript or TypeScript configuration imports are not.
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
  const differs = configs
    .filter(({ head, base }) =>
      head instanceof Buffer && base instanceof Buffer
        ? !head.equals(base)
        : head !== base,
    )
    .map(({ name }) => name);
  if (differs.length > 0) return `this change edits ${differs.join(", ")}`;
  if (pkg.head === NOT_A_REGULAR_FILE)
    return "package.json is not a regular file";
  const head = knipField(pkg.head);
  return head === null || head !== knipField(pkg.base)
    ? "this change edits the knip field of package.json"
    : undefined;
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
  if (!fs.existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return Boolean(pkg && typeof pkg === "object" && "knip" in pkg);
  } catch {
    return false;
  }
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
