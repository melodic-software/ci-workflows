/**
 * Knip JS/TS dead-code static-analysis adapter for `check-static-analysis`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  evaluateStaticAnalysisRatchet,
  parseKnipJsonFindings,
} from "../../../../packages/factory-core/src/slices/checks/index.mjs";
import { JS_TS_PATTERN, stageBaseSnapshots } from "./git-snapshots.mjs";
import {
  assertProcessSucceeded,
  assertValidJsonPayload,
  resolveTrustedNpmBinary,
} from "./npm-provisioner.mjs";

const PINNED_KNIP_VERSION = "6.49.0";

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
    ...(baseFindings !== undefined ? { baseFindings } : {}),
    ...(changedJs ? { changedFiles: changedJs } : {}),
    ...(maxFindings !== undefined ? { maxFindings } : {}),
    mode,
  });
}
