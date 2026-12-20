/**
 * OSV-Scanner static-analysis adapter for `check-static-analysis`.
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  evaluateStaticAnalysisRatchet,
  parseOsvJsonFindings,
} from "#automation-core/checks";

import { LOCKFILE_PATTERN, stageBaseSnapshots } from "./git-snapshots.mjs";
import {
  assertProcessSucceeded,
  assertValidJsonPayload,
} from "./npm-provisioner.mjs";

/**
 * Resolve preinstalled or checksum+SLSA-verified `osv-scanner` binary path once per run.
 * @param {string} actionDir
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function resolveOsvBinary(actionDir, env) {
  return execFileSync("bash", [path.join(actionDir, "install-osv.sh")], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}

/**
 * Execute `osv-scanner scan source --format=json` using the resolved binary.
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} env
 * @param {string} binary
 */
function runOsvScanner(cwd, env, binary) {
  const outFile = path.join(
    os.tmpdir(),
    `sa-osv-${String(process.pid)}-${String(process.hrtime.bigint())}.json`,
  );
  try {
    const res = spawnSync(
      binary,
      [
        "scan",
        "source",
        "--format=json",
        `--output-file=${outFile}`,
        "-r",
        ".",
      ],
      { cwd, env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    assertProcessSucceeded("osv-scanner", res, [0, 1, 128]);
    if (res.status === 128) return [];
    const jsonText = fs.existsSync(outFile)
      ? fs.readFileSync(outFile, "utf8")
      : "";
    assertValidJsonPayload("osv-scanner", jsonText, "object");
    const findings = parseOsvJsonFindings(jsonText, cwd);
    if (res.status === 1 && findings.length === 0) {
      throw new Error(
        "osv-scanner exited 1 without parseable vulnerability findings",
      );
    }
    return findings;
  } finally {
    fs.rmSync(outFile, { force: true });
  }
}

/**
 * Run OSV-Scanner check against `ctx.rootDir` using the shared repository snapshot.
 * @param {Record<string, any>} ctx
 */
export function checkOsvScanner(ctx) {
  const { rootDir, env, mode, maxFindings, snapshot, actionDir } = ctx;
  const lockfiles = snapshot.repoFiles.filter((p) => LOCKFILE_PATTERN.test(p));
  if (lockfiles.length === 0) {
    return evaluateStaticAnalysisRatchet({
      tool: "osv-scanner",
      findings: [],
      mode,
      skippedReason: "No dependency lockfiles or manifests found",
    });
  }
  const osvBinary = resolveOsvBinary(actionDir, env);
  const findings = runOsvScanner(rootDir, env, osvBinary);
  let baseFindings;
  const changedLocks = snapshot.changedAll
    ? snapshot.changedAll.filter((p) => LOCKFILE_PATTERN.test(p))
    : undefined;
  const diffBaseRef = snapshot.diffBaseRef ?? snapshot.resolvedBaseRef;
  if (diffBaseRef) {
    const baseLockfiles = snapshot.listBaseTreeFiles((p) =>
      LOCKFILE_PATTERN.test(p),
    );
    if (baseLockfiles.length === 0) {
      baseFindings = [];
    } else {
      const { tmpDir, staged } = stageBaseSnapshots(
        rootDir,
        diffBaseRef,
        baseLockfiles,
      );
      try {
        baseFindings =
          staged.length > 0 ? runOsvScanner(tmpDir, env, osvBinary) : [];
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  }
  return evaluateStaticAnalysisRatchet({
    tool: "osv-scanner",
    findings,
    ...(baseFindings === undefined ? {} : { baseFindings }),
    ...(changedLocks ? { changedFiles: changedLocks } : {}),
    ...(maxFindings === undefined ? {} : { maxFindings }),
    mode,
  });
}
