#!/usr/bin/env node
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, normalize, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  buildConsumerContracts,
  checkConsumerTargets,
  DEFAULT_SOURCE_ROOT,
  syncConsumerTargets,
} from "./build-consumer-bundle.mjs";
import { COMPILER_PACKAGE, normalizeCapabilitySlices, SOURCE_REPO } from "./bundle-compiler.mjs";

const ALLOWED_OPTION_KEYS = new Set([
  "resolverDir",
  "schemasDir",
  "layout",
  "manifest",
  "slices",
  "branch",
  "prTitle",
  "commitPrefix",
  "postMergeNote",
]);

function validateRelativeTarget(value, label) {
  if (!value) return "";
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string`);
  }
  const normalized = normalize(value).replaceAll("\\", "/").replace(/\/+$/u, "");
  const firstSegment = normalized.split("/")[0];
  if (
    isAbsolute(value) ||
    value.startsWith("/") ||
    normalized === "" ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../") ||
    firstSegment === ".git"
  ) {
    throw new Error(`${label} must be a relative path inside the workspace (got ${value})`);
  }
  return value;
}

function readOptionalBoolean(value, fallback, label) {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") {
    throw new Error(`${label} must be a boolean`);
  }
  return value;
}

function singleLineString(value, fallback, label) {
  const text = value === undefined ? fallback : value;
  if (typeof text !== "string" || /[\r\n]/u.test(text)) {
    throw new Error(`${label} must be a single-line string`);
  }
  return text;
}

export function parseSyncStepOptions(optionsJson) {
  let parsed;
  try {
    parsed = JSON.parse(optionsJson);
  } catch (error) {
    throw new Error(
      `options-json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("options-json must be a JSON object");
  }
  const unknown = Object.keys(parsed).filter((key) => !ALLOWED_OPTION_KEYS.has(key));
  if (unknown.length > 0) {
    throw new Error(`Unknown options-json key(s): ${unknown.join(", ")}`);
  }
  const resolverDir = validateRelativeTarget(parsed.resolverDir ?? "", "resolverDir");
  const schemasDir = validateRelativeTarget(parsed.schemasDir ?? "", "schemasDir");
  if (!resolverDir && !schemasDir) {
    throw new Error("options-json must specify at least one of resolverDir or schemasDir");
  }
  const layout = parsed.layout ?? "flat";
  if (layout !== "flat" && layout !== "shared") {
    throw new Error(`options-json layout must be "flat" or "shared" (got ${String(layout)})`);
  }
  const slices = parsed.slices === undefined ? [] : normalizeCapabilitySlices(parsed.slices);
  return {
    resolverDir,
    schemasDir,
    layout,
    manifest: readOptionalBoolean(parsed.manifest, true, "manifest"),
    slices,
    branch: singleLineString(parsed.branch, "chore/sync-automation-contracts", "branch"),
    prTitle: singleLineString(
      parsed.prTitle,
      "chore(contracts): sync vendored automation contracts",
      "prTitle",
    ),
    commitPrefix: singleLineString(
      parsed.commitPrefix,
      "chore(contracts): sync vendored automation contracts",
      "commitPrefix",
    ),
    postMergeNote: singleLineString(parsed.postMergeNote, "", "postMergeNote"),
  };
}

export function renderSyncPrBody({
  sourceCommit,
  compilerVersion,
  resolverCount,
  schemaCount,
  postMergeNote,
}) {
  const shortCommit = sourceCommit.slice(0, 12);
  const lines = [
    `No related issue: scheduled sync of automation contracts from ${SOURCE_REPO}.`,
    "",
    "## Summary",
    "",
    `Synchronizes vendored automation contracts with \`${SOURCE_REPO}@${sourceCommit}\`.`,
    "",
    "## Fix",
    "",
    `- Built canonical bundle via \`packages/automation-core/scripts/build-consumer-bundle.mjs\` (${resolverCount} resolver file(s), ${schemaCount} schema file(s), \`${COMPILER_PACKAGE}@${compilerVersion}\`).`,
    "- Verified module purity and contract parity with `--check`.",
    "",
    "## Verification",
    "",
    "- `build-consumer-bundle.mjs --check`: passed.",
    "",
    "## Related",
    "",
    `- Upstream source: \`${SOURCE_REPO}@${shortCommit}\`.`,
  ];
  if (postMergeNote) {
    lines.push(`- Post-merge: ${postMergeNote}`);
  }
  return `${lines.join("\n")}\n`;
}

function writeOutputs(outputPath, entries) {
  if (!outputPath) return;
  const lines = Object.entries(entries).map(([k, v]) => `${k}=${v}`);
  appendFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
}

function writePrBodyFile(prBodyPath, targets, contracts, postMergeNote) {
  if (!prBodyPath) return;
  mkdirSync(dirname(prBodyPath), { recursive: true });
  writeFileSync(
    prBodyPath,
    renderSyncPrBody({
      sourceCommit: contracts.sourceCommit,
      compilerVersion: contracts.compilerVersion,
      resolverCount: targets.resolverDir ? contracts.modules.size : 0,
      schemaCount: targets.schemasDir && contracts.schemas ? contracts.schemas.size : 0,
      postMergeNote,
    }),
    "utf8",
  );
}

function applySyncAndReport({
  targets,
  contracts,
  opts,
  workspaceDir,
  cleanupDir,
  prBodyPath,
  outputPath,
}) {
  const shortCommit = contracts.sourceCommit.slice(0, 12);
  syncConsumerTargets(targets, contracts);
  const verified = checkConsumerTargets(targets, contracts, {
    expectManifest: opts.manifest,
  });
  if (!verified.ok) {
    for (const err of verified.errors) process.stderr.write(`ERROR: ${err}\n`);
    return 1;
  }
  if (cleanupDir) {
    rmSync(resolve(workspaceDir, cleanupDir), { recursive: true, force: true });
  }
  writePrBodyFile(prBodyPath, targets, contracts, opts.postMergeNote);
  writeOutputs(outputPath, {
    drifted: "true",
    "source-commit": contracts.sourceCommit,
    "short-commit": shortCommit,
    branch: opts.branch,
    title: opts.prTitle,
    "commit-message": `${opts.commitPrefix} (${shortCommit})`,
    "body-path": prBodyPath,
  });
  return 0;
}

function resolveTargets(workspaceDir, opts) {
  return {
    resolverDir: opts.resolverDir ? resolve(workspaceDir, opts.resolverDir) : "",
    schemasDir: opts.schemasDir ? resolve(workspaceDir, opts.schemasDir) : "",
  };
}

export function runSyncStep(env = process.env) {
  const mode = env.MODE ?? "sync";
  if (mode !== "sync" && mode !== "check") {
    throw new Error(`mode must be "sync" or "check" (got "${mode}")`);
  }
  const workspaceDir = resolve(env.WORKSPACE_DIR ?? process.cwd());
  const outputPath = env.GITHUB_OUTPUT ?? "";
  const opts = parseSyncStepOptions(env.OPTIONS_JSON ?? "");
  const targets = resolveTargets(workspaceDir, opts);
  const contracts = buildConsumerContracts({
    sourceRoot: resolve(env.SOURCE_ROOT ?? DEFAULT_SOURCE_ROOT),
    layout: opts.layout,
    slices: opts.slices,
    includeManifest: opts.manifest,
    includeSchemas: Boolean(targets.schemasDir),
  });
  const shortCommit = contracts.sourceCommit.slice(0, 12);
  const initialCheck = checkConsumerTargets(targets, contracts, {
    expectManifest: opts.manifest,
  });
  if (initialCheck.ok) {
    writeOutputs(outputPath, {
      drifted: "false",
      "source-commit": contracts.sourceCommit,
      "short-commit": shortCommit,
    });
    process.stdout.write(
      `No automation contract drift detected against ${SOURCE_REPO}@${shortCommit}.\n`,
    );
    return 0;
  }
  for (const err of initialCheck.errors) process.stderr.write(`DRIFT: ${err}\n`);
  if (mode === "check") {
    writeOutputs(outputPath, {
      drifted: "true",
      "source-commit": contracts.sourceCommit,
      "short-commit": shortCommit,
    });
    process.stderr.write(
      `::error::Automation contracts drifted from ${SOURCE_REPO}@${env.UPSTREAM_REF ?? "main"}.\n`,
    );
    return 1;
  }
  if (env.DRY_RUN === "true") {
    writeOutputs(outputPath, {
      drifted: "true",
      "source-commit": contracts.sourceCommit,
      "short-commit": shortCommit,
    });
    process.stdout.write("Drift detected (dry-run=true); skipping PR creation.\n");
    return 0;
  }
  return applySyncAndReport({
    targets,
    contracts,
    opts,
    workspaceDir,
    cleanupDir: env.CLEANUP_SOURCE_DIR ?? "",
    prBodyPath: env.PR_BODY_PATH ?? "",
    outputPath,
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = runSyncStep();
  } catch (error) {
    process.stderr.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
