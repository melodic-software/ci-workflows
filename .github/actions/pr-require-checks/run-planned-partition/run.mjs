import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const MAX_EXPRESSION_CHARS = 21000;
const PARTITION_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const RUNNER_RE = /^[A-Za-z0-9._-]{1,64}$/u;
const TOOLCHAIN_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/u;

const ALLOWED_OPTION_KEYS = new Set([
  "allow-empty",
  "extra-args",
  "max-inline-chars",
  "partition-json",
  "suites-output-file",
  "working-directory",
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validatePartitionSlug(id) {
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    id.length > 32 ||
    !PARTITION_SLUG_RE.test(id)
  ) {
    throw new Error(
      `run-planned-partition: invalid partition slug '${String(id)}' (must match [a-z0-9-]+, kebab-case, <= 32 chars)`,
    );
  }
  return id;
}

export function validateMatrixItem(item) {
  if (!isPlainObject(item)) {
    throw new Error("run-planned-partition: matrix item must be an object");
  }
  const extra = Object.keys(item).filter(
    (k) => !["id", "runner", "toolchains"].includes(k),
  );
  if (extra.length > 0) {
    throw new Error(
      `run-planned-partition: compact matrix item has unsupported key(s): ${extra.join(", ")} (store suites in plan file/artifact)`,
    );
  }
  const id = validatePartitionSlug(item.id);
  if (typeof item.runner !== "string" || !RUNNER_RE.test(item.runner)) {
    throw new Error(
      `run-planned-partition: partition '${id}' has invalid runner '${String(item.runner)}'`,
    );
  }
  if (!Array.isArray(item.toolchains)) {
    throw new Error(
      `run-planned-partition: partition '${id}' toolchains must be an array`,
    );
  }
  for (const tc of item.toolchains) {
    if (typeof tc !== "string" || !TOOLCHAIN_RE.test(tc)) {
      throw new Error(
        `run-planned-partition: partition '${id}' has invalid toolchain '${String(tc)}'`,
      );
    }
  }
  return { id, runner: item.runner, toolchains: [...new Set(item.toolchains)] };
}

export function validateMatrixPayload(
  matrixJson,
  maxChars = MAX_EXPRESSION_CHARS,
) {
  const raw =
    typeof matrixJson === "string" ? matrixJson : JSON.stringify(matrixJson);
  if (raw.length > maxChars) {
    throw new Error(
      `run-planned-partition: matrix JSON exceeds ${maxChars} characters (got ${raw.length})`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("run-planned-partition: matrix JSON is not valid JSON");
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(
      "run-planned-partition: matrix array must be non-empty (guard against GitHub Actions fromJSON('[]') crash)",
    );
  }
  const seen = new Set();
  const validated = [];
  for (const entry of parsed) {
    const item = validateMatrixItem(entry);
    if (seen.has(item.id)) {
      throw new Error(
        `run-planned-partition: duplicate partition id '${item.id}' in matrix`,
      );
    }
    seen.add(item.id);
    validated.push(item);
  }
  return validated;
}

function parseOptions(optionsJson) {
  let parsed = {};
  if (optionsJson?.trim()) {
    try {
      parsed = JSON.parse(optionsJson);
    } catch {
      throw new Error("run-planned-partition: options-json must be valid JSON");
    }
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      "run-planned-partition: options-json must be a JSON object",
    );
  }
  const unknown = Object.keys(parsed).filter(
    (k) => !ALLOWED_OPTION_KEYS.has(k),
  );
  if (unknown.length > 0) {
    throw new Error(
      `run-planned-partition: unsupported options-json key(s): ${unknown.join(", ")}`,
    );
  }
  const extraArgs = parsed["extra-args"] ?? [];
  if (
    !Array.isArray(extraArgs) ||
    !extraArgs.every((a) => typeof a === "string")
  ) {
    throw new Error(
      "run-planned-partition: extra-args must be an array of strings",
    );
  }
  const maxInlineChars = Number(
    parsed["max-inline-chars"] ?? MAX_EXPRESSION_CHARS,
  );
  if (!Number.isInteger(maxInlineChars) || maxInlineChars < 1) {
    throw new Error(
      "run-planned-partition: max-inline-chars must be a positive integer",
    );
  }
  return {
    allowEmpty: Boolean(parsed["allow-empty"]),
    extraArgs,
    maxInlineChars,
    partitionJson: parsed["partition-json"] ?? "",
    suitesOutputFile: String(parsed["suites-output-file"] ?? ""),
    workingDirectory: String(parsed["working-directory"] ?? ""),
  };
}

function validateSuiteList(suites, partitionId, allowEmpty) {
  if (!Array.isArray(suites)) {
    throw new Error(
      `run-planned-partition: partition '${partitionId}' suites must be an array`,
    );
  }
  if (suites.length === 0 && !allowEmpty) {
    throw new Error(
      `run-planned-partition: partition '${partitionId}' has no suites; refusing empty partition`,
    );
  }
  for (const suite of suites) {
    if (
      typeof suite !== "string" ||
      suite.length === 0 ||
      /[\r\n\0]/u.test(suite)
    ) {
      throw new Error(
        `run-planned-partition: partition '${partitionId}' contains invalid suite path`,
      );
    }
  }
  return suites;
}

function loadRawPlan({ planFile, planJson, maxInlineChars }) {
  if (planFile) {
    return JSON.parse(readFileSync(planFile, "utf8"));
  }
  if (!planJson?.trim()) {
    throw new Error(
      "run-planned-partition: either plan-file or plan-json is required",
    );
  }
  if (planJson.length > maxInlineChars) {
    throw new Error(
      `run-planned-partition: inline plan-json exceeds ${maxInlineChars} characters (got ${planJson.length}); pass plan-file from an artifact`,
    );
  }
  return JSON.parse(planJson);
}

function resolveSchemaV1Entry({ plan, id, toolchains, allowEmpty }) {
  if (plan.partitions.length === 0) {
    throw new Error(
      "run-planned-partition: plan partitions array must be non-empty",
    );
  }
  const found = plan.partitions.find((p) => isPlainObject(p) && p.id === id);
  if (!found) {
    throw new Error(
      `run-planned-partition: partition '${id}' not found in plan`,
    );
  }
  const meta = validateMatrixItem({
    id: found.id,
    runner: found.runner,
    toolchains: found.toolchains ?? [],
  });
  const suites = validateSuiteList(found.suites, id, allowEmpty);
  return {
    partitionId: id,
    runner: meta.runner,
    toolchains: toolchains.length > 0 ? toolchains : meta.toolchains,
    suites,
  };
}

export function resolvePartitionSuites({
  partitionId,
  planFile,
  planJson,
  partitionJson = "",
  allowEmpty = false,
  maxInlineChars = MAX_EXPRESSION_CHARS,
}) {
  const id = validatePartitionSlug(partitionId);
  let toolchains = [];
  if (partitionJson) {
    const item = validateMatrixItem(
      typeof partitionJson === "string"
        ? JSON.parse(partitionJson)
        : partitionJson,
    );
    if (item.id !== id) {
      throw new Error(
        `run-planned-partition: partition-id '${id}' does not match partition-json id '${item.id}'`,
      );
    }
    toolchains = item.toolchains;
  }

  const plan = loadRawPlan({ planFile, planJson, maxInlineChars });
  if (!isPlainObject(plan)) {
    throw new Error(
      "run-planned-partition: plan payload must be a JSON object",
    );
  }

  if (plan.schemaVersion === 1 && Array.isArray(plan.partitions)) {
    return resolveSchemaV1Entry({ plan, id, toolchains, allowEmpty });
  }

  if (!Object.hasOwn(plan, id)) {
    throw new Error(
      `run-planned-partition: partition '${id}' not found in plan`,
    );
  }
  const suites = validateSuiteList(plan[id], id, allowEmpty);
  return { partitionId: id, runner: "", toolchains, suites };
}

function buildCommandInvocation({
  command,
  suitesArg,
  extraArgs,
  suitesFile,
  suites,
}) {
  const args = [...extraArgs];
  let input;
  if (suitesArg === "positional") {
    args.push(suitesFile);
  } else if (suitesArg === "stdin") {
    input = `${suites.join("\n")}\n`;
  } else if (suitesArg !== "env") {
    args.push(suitesArg, suitesFile);
  }
  return { command, args, input };
}

export function runPlannedPartition(params) {
  const {
    partitionId,
    planFile = "",
    planJson = "",
    command = "",
    suitesArg = "--suites-from",
    optionsJson = "{}",
    runnerTemp = os.tmpdir(),
    env = process.env,
  } = params;
  const options = parseOptions(optionsJson);
  const resolved = resolvePartitionSuites({
    partitionId,
    planFile,
    planJson,
    partitionJson: options.partitionJson,
    allowEmpty: options.allowEmpty,
    maxInlineChars: options.maxInlineChars,
  });

  const suitesFile =
    options.suitesOutputFile ||
    path.join(runnerTemp, `partition-${resolved.partitionId}-suites.txt`);
  mkdirSync(path.dirname(suitesFile), { recursive: true });
  writeFileSync(
    suitesFile,
    resolved.suites.length > 0 ? `${resolved.suites.join("\n")}\n` : "",
  );

  let status = 0;
  if (command) {
    const inv = buildCommandInvocation({
      command,
      suitesArg,
      extraArgs: options.extraArgs,
      suitesFile,
      suites: resolved.suites,
    });
    const child = spawnSync(inv.command, inv.args, {
      cwd: options.workingDirectory || process.cwd(),
      stdio:
        inv.input !== undefined ? ["pipe", "inherit", "inherit"] : "inherit",
      input: inv.input,
      env: {
        ...env,
        PARTITION_ID: resolved.partitionId,
        PARTITION_SUITES_FILE: suitesFile,
        PARTITION_SUITE_COUNT: String(resolved.suites.length),
        PARTITION_TOOLCHAINS: resolved.toolchains.join(","),
      },
    });
    if (child.error) throw child.error;
    status = child.status ?? 1;
  }

  return {
    partitionId: resolved.partitionId,
    suiteCount: resolved.suites.length,
    suitesFile,
    toolchains: resolved.toolchains.join(","),
    status,
  };
}

export function main(env = process.env) {
  try {
    const result = runPlannedPartition({
      partitionId: env.PARTITION_ID ?? "",
      planFile: env.PLAN_FILE ?? "",
      planJson: env.PLAN_JSON ?? "",
      command: env.COMMAND ?? "",
      suitesArg: env.SUITES_ARG || "--suites-from",
      optionsJson: env.OPTIONS_JSON ?? "{}",
      runnerTemp: env.RUNNER_TEMP || os.tmpdir(),
      env,
    });
    if (env.GITHUB_OUTPUT) {
      appendFileSync(
        env.GITHUB_OUTPUT,
        `partition-id=${result.partitionId}\nsuite-count=${result.suiteCount}\nsuites-file=${result.suitesFile}\ntoolchains=${result.toolchains}\n`,
      );
    }
    return result.status;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`::error::${msg}\n`);
    return 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exit(main());
}
