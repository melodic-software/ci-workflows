#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  assertPureVendorFile,
  COMPILER_PACKAGE,
  collectResolverSources,
  compareCodeUnits,
  compileResolverBundle,
  resolveTscPath,
  SOURCE_EXPORTS,
  SOURCE_PACKAGE,
  SOURCE_REPO,
  SOURCE_SCHEMAS_PATH,
  walkFiles,
  writeTextFile,
} from "./bundle-compiler.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SOURCE_ROOT = resolve(HERE, "..", "..", "..");

const SHA_PATTERN = /^[0-9a-f]{40}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function resolveSourceCommit(sourceRoot, explicitCommit = "") {
  if (explicitCommit) {
    if (!SHA_PATTERN.test(explicitCommit)) {
      throw new Error(`--source-commit must be a 40-char hex SHA (got ${explicitCommit})`);
    }
    return explicitCommit;
  }
  const sha = execFileSync("git", ["-C", sourceRoot, "rev-parse", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (!SHA_PATTERN.test(sha)) {
    throw new Error(`Resolved HEAD is not a 40-char hex SHA: ${sha}`);
  }
  return sha;
}

function readPackageVersion(sourceRoot) {
  const pkgPath = join(sourceRoot, "packages", "automation-core", "package.json");
  if (!existsSync(pkgPath)) return "0.1.0";
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  return typeof pkg?.version === "string" ? pkg.version : "0.1.0";
}

export function buildManifest({
  sourceCommit,
  compilerVersion,
  sourcePaths,
  modules,
  version = "0.1.0",
  exportsList = SOURCE_EXPORTS,
}) {
  const files = {};
  for (const name of [...modules.keys()].sort(compareCodeUnits)) {
    files[name] = sha256(modules.get(name));
  }
  return {
    package: SOURCE_PACKAGE,
    exports: [...exportsList],
    version,
    compiler: { package: COMPILER_PACKAGE, version: compilerVersion },
    sourceRepository: SOURCE_REPO,
    sourceCommit,
    sourcePaths: [...sourcePaths],
    files,
  };
}

export function collectUpstreamSchemas(sourceRoot) {
  const schemasDir = join(sourceRoot, SOURCE_SCHEMAS_PATH);
  if (!existsSync(schemasDir)) {
    throw new Error(`Missing upstream schemas directory: ${schemasDir}`);
  }
  const out = new Map();
  for (const rel of walkFiles(schemasDir)) {
    out.set(rel, readFileSync(join(schemasDir, rel), "utf8").replace(/\r\n/g, "\n"));
  }
  return out;
}

export function replaceDirectory(dir, files) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [rel, text] of files) {
    writeTextFile(dir, rel, text);
  }
}

function checkManifestHeader(manifest, expectedCompilerVersion, errors) {
  if (manifest?.package !== SOURCE_PACKAGE) {
    errors.push(`manifest.json package must equal ${SOURCE_PACKAGE}`);
  }
  if (
    manifest?.compiler?.package !== COMPILER_PACKAGE ||
    (expectedCompilerVersion && manifest?.compiler?.version !== expectedCompilerVersion)
  ) {
    errors.push(
      `manifest.json compiler mismatch (got ${manifest?.compiler?.package}@${manifest?.compiler?.version})`,
    );
  }
  if (!SHA_PATTERN.test(String(manifest?.sourceCommit ?? ""))) {
    errors.push("manifest.json sourceCommit must be a 40-char hex SHA");
  }
}

function checkManifestEntry({ resolverDir, diskSet, manifest, name, checkPurity, errors }) {
  if (!diskSet.has(name)) {
    errors.push(`manifest.json lists missing vendored file: ${name}`);
    return;
  }
  const digest = manifest.files[name];
  if (typeof digest !== "string" || !DIGEST_PATTERN.test(digest)) {
    errors.push(`manifest.json invalid SHA-256 digest for ${name}`);
    return;
  }
  const text = readFileSync(join(resolverDir, name), "utf8");
  const actual = sha256(text);
  if (actual !== digest) {
    errors.push(`SHA-256 mismatch for ${name}: manifest=${digest} actual=${actual}`);
  }
  if (checkPurity) {
    try {
      assertPureVendorFile(name, text);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
}

export function verifyManifestOnDisk(
  resolverDir,
  { expectedCompilerVersion = "", checkPurity = true } = {},
) {
  const errors = [];
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(resolverDir, "manifest.json"), "utf8"));
  } catch (error) {
    return {
      ok: false,
      errors: [
        `manifest.json unreadable: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
  checkManifestHeader(manifest, expectedCompilerVersion, errors);
  if (!manifest?.files || typeof manifest.files !== "object" || Array.isArray(manifest.files)) {
    errors.push("manifest.json files must be an object");
    return { ok: false, errors };
  }
  const diskFiles = walkFiles(resolverDir).filter((name) => name !== "manifest.json");
  const diskSet = new Set(diskFiles);
  for (const name of diskFiles) {
    if (!Object.hasOwn(manifest.files, name)) {
      errors.push(`extra vendored file not listed in manifest.json: ${name}`);
    }
  }
  for (const name of Object.keys(manifest.files).sort(compareCodeUnits)) {
    checkManifestEntry({ resolverDir, diskSet, manifest, name, checkPurity, errors });
  }
  return { ok: errors.length === 0, errors, manifest };
}

function diffDirectory(targetDir, expectedFiles, { ignoreNames = new Set() } = {}) {
  const errors = [];
  const localFiles = walkFiles(targetDir).filter((name) => !ignoreNames.has(name));
  const localSet = new Set(localFiles);
  for (const name of [...expectedFiles.keys()].sort(compareCodeUnits)) {
    if (!localSet.has(name)) {
      errors.push(`missing file: ${name}`);
      continue;
    }
    const actual = readFileSync(join(targetDir, name), "utf8").replace(/\r\n/g, "\n");
    if (actual !== expectedFiles.get(name)) {
      errors.push(`content drift: ${name}`);
    }
  }
  for (const name of localFiles) {
    if (!expectedFiles.has(name)) {
      errors.push(`unexpected extra file: ${name}`);
    }
  }
  return errors;
}

export function buildConsumerContracts({
  sourceRoot = DEFAULT_SOURCE_ROOT,
  sourceCommit = "",
  layout = "flat",
  includeRetry = false,
  includeManifest = true,
  includeSchemas = false,
  checkPurity = true,
  tscPath = "",
}) {
  const commit = resolveSourceCommit(sourceRoot, sourceCommit);
  const resolvedTsc = resolveTscPath(sourceRoot, tscPath);
  const { tsModules, sourcePaths } = collectResolverSources(sourceRoot, {
    includeRetry,
    checkPurity,
  });
  const { compilerVersion, modules } = compileResolverBundle(tsModules, {
    tscPath: resolvedTsc,
    layout,
    checkPurity,
    ...(includeRetry
      ? {
          typeRoots: [join(sourceRoot, "node_modules", "@types")],
          types: ["node"],
        }
      : {}),
  });
  const exportsList = includeRetry ? [...SOURCE_EXPORTS, "./runtime/retry"] : SOURCE_EXPORTS;
  const manifest = includeManifest
    ? buildManifest({
        sourceCommit: commit,
        compilerVersion,
        sourcePaths,
        modules,
        version: readPackageVersion(sourceRoot),
        exportsList,
      })
    : null;
  const schemas = includeSchemas ? collectUpstreamSchemas(sourceRoot) : null;
  return { sourceCommit: commit, compilerVersion, modules, manifest, schemas };
}

export function syncConsumerTargets(targets, contracts) {
  if (targets.resolverDir) {
    replaceDirectory(targets.resolverDir, contracts.modules);
    if (contracts.manifest) {
      writeFileSync(
        join(targets.resolverDir, "manifest.json"),
        `${JSON.stringify(contracts.manifest, null, 2)}\n`,
        "utf8",
      );
    }
  }
  if (targets.schemasDir && contracts.schemas) {
    replaceDirectory(targets.schemasDir, contracts.schemas);
  }
}

function diffManifestMetadata(actual, expected) {
  if (!actual || !expected) return [];
  const errors = [];
  for (const field of ["version", "sourceRepository"]) {
    if (actual[field] !== expected[field]) {
      errors.push(
        `manifest.json ${field} drift: local=${JSON.stringify(actual[field])} upstream=${JSON.stringify(expected[field])}`,
      );
    }
  }
  for (const field of ["exports", "sourcePaths"]) {
    if (JSON.stringify(actual[field]) !== JSON.stringify(expected[field])) {
      errors.push(
        `manifest.json ${field} drift: local=${JSON.stringify(actual[field])} upstream=${JSON.stringify(expected[field])}`,
      );
    }
  }
  return errors;
}

export function checkConsumerTargets(
  targets,
  contracts,
  { checkPurity = true, expectManifest = true } = {},
) {
  const errors = [];
  if (targets.resolverDir) {
    if (expectManifest) {
      const manifestResult = verifyManifestOnDisk(targets.resolverDir, {
        expectedCompilerVersion: contracts.compilerVersion,
        checkPurity,
      });
      errors.push(...manifestResult.errors);
      errors.push(...diffManifestMetadata(manifestResult.manifest, contracts.manifest));
    }
    const ignoreNames = expectManifest ? new Set(["manifest.json"]) : new Set();
    for (const err of diffDirectory(targets.resolverDir, contracts.modules, {
      ignoreNames,
    })) {
      errors.push(`resolver: ${err}`);
    }
  }
  if (targets.schemasDir && contracts.schemas) {
    for (const err of diffDirectory(targets.schemasDir, contracts.schemas)) {
      errors.push(`schemas: ${err}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export function parseCli(argv) {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      check: { type: "boolean", default: false },
      sync: { type: "boolean", default: false },
      "verify-manifest-only": { type: "boolean", default: false },
      source: { type: "string", default: DEFAULT_SOURCE_ROOT },
      "source-commit": { type: "string", default: "" },
      "resolver-dir": { type: "string", default: "" },
      "schemas-dir": { type: "string", default: "" },
      layout: { type: "string", default: "flat" },
      manifest: { type: "boolean", default: true },
      "no-manifest": { type: "boolean", default: false },
      "include-retry": { type: "boolean", default: false },
      "no-purity": { type: "boolean", default: false },
      tsc: { type: "string", default: "" },
      "json-summary": { type: "boolean", default: false },
    },
  });
  return {
    mode: values.sync ? "sync" : "check",
    verifyManifestOnly: values["verify-manifest-only"],
    sourceRoot: resolve(values.source),
    sourceCommit: values["source-commit"],
    resolverDir: values["resolver-dir"] ? resolve(values["resolver-dir"]) : "",
    schemasDir: values["schemas-dir"] ? resolve(values["schemas-dir"]) : "",
    layout: values.layout,
    includeManifest: values["no-manifest"] ? false : values.manifest,
    includeRetry: values["include-retry"],
    checkPurity: !values["no-purity"],
    tscPath: values.tsc ? resolve(values.tsc) : "",
    jsonSummary: values["json-summary"],
  };
}

function summarizeRun(opts, contracts) {
  return {
    sourceCommit: contracts.sourceCommit,
    shortCommit: contracts.sourceCommit.slice(0, 12),
    compilerVersion: contracts.compilerVersion,
    resolverFiles: opts.resolverDir ? contracts.modules.size : 0,
    schemaFiles: opts.schemasDir && contracts.schemas ? contracts.schemas.size : 0,
  };
}

function emitSummary(jsonSummary, summary, message) {
  process.stdout.write(jsonSummary ? `${JSON.stringify(summary)}\n` : `${message}\n`);
}

function runVerifyManifestOnly(opts) {
  if (!opts.resolverDir) {
    throw new Error("--verify-manifest-only requires --resolver-dir.");
  }
  const result = verifyManifestOnDisk(opts.resolverDir, {
    checkPurity: opts.checkPurity,
  });
  if (!result.ok) {
    for (const err of result.errors) process.stderr.write(`ERROR: ${err}\n`);
    return 1;
  }
  const count = Object.keys(result.manifest.files).length;
  process.stdout.write(`Verified manifest.json clean (${count} files).\n`);
  return 0;
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseCli(argv);
  if (!opts.resolverDir && !opts.schemasDir) {
    throw new Error("Pass at least one of --resolver-dir or --schemas-dir.");
  }
  if (opts.verifyManifestOnly) {
    return runVerifyManifestOnly(opts);
  }
  const contracts = buildConsumerContracts({
    sourceRoot: opts.sourceRoot,
    sourceCommit: opts.sourceCommit,
    layout: opts.layout,
    includeRetry: opts.includeRetry,
    includeManifest: opts.includeManifest,
    includeSchemas: Boolean(opts.schemasDir),
    checkPurity: opts.checkPurity,
    tscPath: opts.tscPath,
  });
  const targets = {
    resolverDir: opts.resolverDir,
    schemasDir: opts.schemasDir,
  };
  const summary = summarizeRun(opts, contracts);
  if (opts.mode === "sync") {
    syncConsumerTargets(targets, contracts);
    emitSummary(
      opts.jsonSummary,
      summary,
      `Synced ${summary.resolverFiles} resolver file(s) and ${summary.schemaFiles} schema file(s) from ${SOURCE_REPO}@${summary.shortCommit} (${COMPILER_PACKAGE}@${summary.compilerVersion})`,
    );
    return 0;
  }
  const result = checkConsumerTargets(targets, contracts, {
    checkPurity: opts.checkPurity,
    expectManifest: opts.includeManifest,
  });
  if (!result.ok) {
    for (const err of result.errors) process.stderr.write(`ERROR: ${err}\n`);
    return 1;
  }
  emitSummary(
    opts.jsonSummary,
    summary,
    `Verified clean against ${SOURCE_REPO}@${summary.shortCommit} (${summary.resolverFiles} resolver, ${summary.schemaFiles} schema file(s))`,
  );
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
