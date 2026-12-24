/**
 * OSV-Scanner static-analysis adapter for `check-static-analysis`.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { evaluateStaticAnalysisRatchet, parseOsvJsonFindings } from "#automation-core/checks";

import { judgeWithOwnAndBaseConfig } from "./base-config.mjs";
import { assumeAlreadyPresent, warn } from "./baseline.mjs";
import { LOCKFILE_PATTERN, SKIP_DIRS_PATTERN, stageBaseSnapshots } from "./git-snapshots.mjs";
import { assertValidJsonPayload, runScanner } from "./npm-provisioner.mjs";
import { resolvePinnedTool } from "./pinned-tool.mjs";

const PIN_FILE = path.join(import.meta.dirname, "../../../osv-scanner-pin.json");
export const OSV_SCANNER = {
  binary: "osv-scanner",
  version: JSON.parse(fs.readFileSync(PIN_FILE, "utf8")).version,
};

/**
 * Resolve the pinned `osv-scanner` from PATH, or its checksum+SLSA-verified download, once per run.
 * @param {string} actionDir
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function resolveOsvBinary(actionDir, env) {
  const [command] = resolvePinnedTool(OSV_SCANNER, env, () => [
    execFileSync("bash", [path.join(actionDir, "install-osv.sh")], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }).trim(),
  ]);
  return command;
}

const NO_PACKAGES_EXIT_CODE = 128;
const EXTRACTION_ERROR = /^Error during extraction: \(extracting as [^)]+\) (.+?): .*$/gmu;

function listUnreadableManifests(stderr, cwd) {
  const fileSystemRoot = path.parse(cwd).root;
  return [...stderr.matchAll(EXTRACTION_ERROR)].map(([error, file]) => ({
    error,
    file: path.relative(cwd, path.join(fileSystemRoot, file)).replaceAll("\\", "/"),
  }));
}

function assertAllReadable(unreadable) {
  if (unreadable.length === 0) return;
  throw new Error(
    `osv-scanner could not read ${unreadable.map(({ file }) => file).join(", ")}, so its packages were not checked: ${unreadable[0].error}`,
  );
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
  let unreadable = [];
  try {
    const findings = runScanner({
      tool: "osv-scanner",
      command: [binary, "scan", "source", "--format=json", `--output-file=${outFile}`, "-r", "."],
      cwd,
      env,
      findingsExitCodes: [1],
      noFindingsExitCodes: [0, NO_PACKAGES_EXIT_CODE],
      parse: ({ status, stderr }) => {
        unreadable = listUnreadableManifests(stderr, cwd);
        if (status === NO_PACKAGES_EXIT_CODE) return [];
        const jsonText = fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8") : "";
        assertValidJsonPayload("osv-scanner", jsonText, "object", stderr);
        return parseOsvJsonFindings(jsonText, cwd);
      },
    });
    return { findings, unreadable };
  } finally {
    fs.rmSync(outFile, { force: true });
  }
}

/**
 * Scan the base revision with OSV-Scanner for `diffBaseRef` when in `auto` mode.
 * Skips staging and scanning when `changedLocks` is empty or no changed lockfile
 * exists on the base revision.
 * @param {{
 *   readonly rootDir: string;
 *   readonly env: NodeJS.ProcessEnv;
 *   readonly osvBinary: string;
 *   readonly snapshot: Record<string, any>;
 *   readonly diffBaseRef: string;
 *   readonly changedLocks: readonly string[] | undefined;
 * }} params
 */
function scanBaseOsv({ rootDir, env, osvBinary, snapshot, diffBaseRef, changedLocks }) {
  const nothingScanned = { findings: [], unreadable: [] };
  if (changedLocks !== undefined && changedLocks.length === 0) return nothingScanned;
  const changedLockSet = changedLocks === undefined ? null : new Set(changedLocks);
  const baseLockfiles = snapshot.listBaseTreeFiles(
    (p) =>
      LOCKFILE_PATTERN.test(p) &&
      (changedLockSet === null || changedLockSet.has(snapshot.renames.get(p) ?? p)),
  );
  if (baseLockfiles.length === 0) return nothingScanned;
  const { tmpDir, staged } = stageBaseSnapshots(rootDir, diffBaseRef, baseLockfiles);
  try {
    return staged.length > 0 ? runOsvScanner(tmpDir, env, osvBinary) : nothingScanned;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function collectBaseFindings(ctx, findings, scan) {
  const { snapshot } = ctx;
  const base = scanBaseOsv(scan);
  const unreadable = snapshot.atCurrentPaths(base.unreadable);
  for (const { file, error } of unreadable) {
    warn(
      ctx,
      `osv-scanner: the base revision of ${file} could not be read, so its findings count as already present: ${error}`,
    );
  }
  const unreadableFiles = new Set(unreadable.map(({ file }) => file));
  return assumeAlreadyPresent(findings, snapshot.atCurrentPaths(base.findings), ({ file }) =>
    unreadableFiles.has(file),
  );
}

function judgeLockfiles(ctx, osvBinary) {
  const { rootDir, env, mode, maxFindings, snapshot } = ctx;
  const effectiveMode = mode === "enforcing" || mode === "advisory" ? mode : "auto";
  const { findings, unreadable } = runOsvScanner(rootDir, env, osvBinary);
  assertAllReadable(unreadable);
  const changedLocks = snapshot.changedAll
    ? snapshot.changedAll.filter((p) => !SKIP_DIRS_PATTERN.test(p) && LOCKFILE_PATTERN.test(p))
    : undefined;
  const diffBaseRef = snapshot.diffBaseRef ?? snapshot.resolvedBaseRef;
  const baseFindings =
    effectiveMode === "auto" && diffBaseRef
      ? collectBaseFindings(ctx, findings, {
          rootDir,
          env,
          osvBinary,
          snapshot,
          diffBaseRef,
          changedLocks,
        })
      : undefined;
  return evaluateStaticAnalysisRatchet({
    tool: "osv-scanner",
    findings,
    ...(baseFindings === undefined ? {} : { baseFindings }),
    ...(changedLocks ? { changedFiles: changedLocks } : {}),
    ...(maxFindings === undefined ? {} : { maxFindings }),
    mode,
  });
}

const OSV_CONFIG_PATTERN = /(?:^|\/)(?:osv-scanner\.toml|\.gitignore)$/u;

/**
 * Run OSV-Scanner check against `ctx.rootDir` using the shared repository snapshot.
 * @param {Record<string, any>} ctx
 */
export function checkOsvScanner(ctx) {
  const { env, mode, snapshot, actionDir } = ctx;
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
  const configuration = {
    tool: "osv-scanner",
    isConfig: (file) => OSV_CONFIG_PATTERN.test(file),
  };
  return judgeWithOwnAndBaseConfig(ctx, configuration, (judged) =>
    judgeLockfiles(judged, osvBinary),
  );
}
