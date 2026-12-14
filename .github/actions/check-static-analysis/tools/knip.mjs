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
  baseFile,
  JS_TS_PATTERN,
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
 * The `knip` field of a `package.json`, serialized for comparison, or `null` when the file
 * is not valid JSON.
 * @param {Buffer | string | null} content
 * @returns {string | undefined | null}
 */
function knipField(content) {
  if (content === null) return undefined;
  try {
    const pkg = JSON.parse(content.toString());
    return JSON.stringify(
      pkg && typeof pkg === "object" ? pkg.knip : undefined,
    );
  } catch {
    return null;
  }
}

/**
 * Why this change can't be checked with the base branch's knip configuration, or
 * `undefined` when it leaves that configuration as it is on the base branch.
 * @param {string} rootDir
 * @param {Record<string, any>} snapshot
 * @returns {string | undefined}
 */
export function knipConfigChange(rootDir, snapshot) {
  if (!snapshot.resolvedBaseRef) return undefined;
  if (!snapshot.changedAll) return "the changed files could not be listed";
  const changed = snapshot.changedAll.filter((p) =>
    KNIP_CONFIG_FILES.includes(p),
  );
  if (changed.length > 0) return `this change edits ${changed.join(", ")}`;
  if (!snapshot.changedAll.includes("package.json")) return undefined;
  const pkgPath = path.join(rootDir, "package.json");
  const head = knipField(
    fs.existsSync(pkgPath) ? fs.readFileSync(pkgPath) : null,
  );
  const base = knipField(
    baseFile(rootDir, snapshot.resolvedBaseRef, "package.json"),
  );
  return head === null || base === null || head !== base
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
    [
      "knip.json",
      "knip.jsonc",
      "knip.config.js",
      "knip.config.mjs",
      "knip.config.cjs",
      "knip.config.ts",
    ].some((name) => fs.existsSync(path.join(rootDir, name)))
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
      skippedReason: `Skipped: ${reason}`,
    });
  }
  const configured = hasExplicitKnipConfig(rootDir);
  if (!configured && mode === "auto" && maxFindings === undefined) {
    return evaluateStaticAnalysisRatchet({
      tool: "knip",
      findings: [],
      mode,
      skippedReason:
        "No explicit knip config (knip.json/package.json#knip) or ratchet ceiling found",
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
