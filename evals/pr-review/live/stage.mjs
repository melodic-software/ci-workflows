import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { runOptIn, runStage } from "#actions/collect-review-standards/collect.mjs";
import { executeCommandAsync } from "#actions/run-automation-core/cli.ts";
import { BUNDLED_ROOT } from "#actions/run-automation-core/commands/shared.ts";
import { buildPolicyDiscoveryPlan, sha256Hex } from "#automation-core";
import { DEFAULT_STAGE_ROUTING, SECTIONED_PROMPT_STAGES } from "#automation-core/config";
import { runPrPayloadAction } from "#scripts/stage-pr-payloads.mjs";

import { laneSettings, SPEC_LANE } from "./lanes.mjs";
import { withTrialOverrides } from "./overrides.mjs";
import { plantFault } from "./plant.mjs";
import { prepareCheckout } from "./prepare.mjs";
import { hasCriterion } from "./spec.mjs";

const OWNER = "melodic-software";
const FETCH_TIMEOUT_MS = 600_000;
const HEAD_REF = "refs/staging/head";
const STANDARDS_CHECKOUT = path.join(
  BUNDLED_ROOT,
  ".github/actions/download-standards/checkout.sh",
);

const DIFF_PREFIX = ["--literal-pathspecs", "-c", "core.quotePath=false"];
export const RAW_DIFF_ARGS = Object.freeze([
  ...DIFF_PREFIX,
  ..."diff --raw --numstat --no-abbrev -z --find-renames --find-copies-harder --ignore-submodules=none".split(
    " ",
  ),
]);
export const PATCH_DIFF_ARGS = Object.freeze([
  ...DIFF_PREFIX,
  ..."diff --no-color --no-ext-diff --no-textconv --no-renames --unified=3".split(" "),
]);

const PRODUCTION_PROMPT_FILES = JSON.stringify(
  Object.fromEntries(
    SECTIONED_PROMPT_STAGES.map((stage) => [stage, DEFAULT_STAGE_ROUTING[stage].prompt]),
  ),
);

class StagingError extends Error {
  constructor(failureClass, message, options) {
    super(message, options);
    this.name = "StagingError";
    this.failureClass = failureClass;
  }
}

const execFileAsync = promisify(execFile);

export async function runGit(args, { cwd, env }) {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "buffer",
    maxBuffer: Number.POSITIVE_INFINITY,
    timeout: FETCH_TIMEOUT_MS,
    env: {
      ...process.env,
      ...env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return stdout;
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value));

async function orFail(failureClass, what, action) {
  try {
    return await action();
  } catch (error) {
    throw new StagingError(failureClass, `${what}: ${error.message}`, { cause: error });
  }
}

async function fetchPublicJson(resource, { token, fetchImpl }) {
  return orFail("fetch-failed", `GET ${resource}`, async () => {
    const response = await fetchImpl(`https://api.github.com/${resource}`, {
      headers: {
        accept: "application/vnd.github+json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  });
}

function recordedText(text, expectedSha256, what) {
  const value = text ?? "";
  if (sha256Hex(value) !== expectedSha256) {
    throw new StagingError(
      "source-drift",
      `${what} is not the text that was recorded for this case`,
    );
  }
  return value;
}

async function fetchMetadata(caseDef, api) {
  const repo = `repos/${OWNER}/${caseDef.repo}`;
  const pull = await fetchPublicJson(`${repo}/pulls/${caseDef.pr}`, api);
  const title = recordedText(pull.title, caseDef.titleSha256, "the title");
  const body = recordedText(pull.body, caseDef.bodySha256, "the body");
  const linkedIssues = [];
  for (const { number, bodySha256 } of caseDef.linkedIssues) {
    const issue = await fetchPublicJson(`${repo}/issues/${number}`, api);
    linkedIssues.push({ number, body: recordedText(issue.body, bodySha256, `issue #${number}`) });
  }
  return {
    pullNumber: caseDef.pr,
    baseSha: caseDef.baseSha,
    baseRef: caseDef.baseRef,
    title,
    body: `${body}${caseDef.overlay?.bodySuffix ?? ""}`,
    commitsCount: caseDef.commits,
    commitsTruncated: caseDef.commits > 250,
    linkedIssues,
  };
}

function assertCriterionIsInIssue({ fault }, linkedIssues) {
  const bodies = linkedIssues.map(({ body }) => body);
  if (fault && !hasCriterion(bodies, fault.criterion)) {
    throw new StagingError(
      "source-drift",
      `no linked issue has the criterion of this case: ${fault.criterion}`,
    );
  }
}

async function initRepository(git, { dir, repo }) {
  fs.mkdirSync(dir, { recursive: true });
  const url = `https://github.com/${OWNER}/${repo}`;
  await git(["-c", "init.defaultBranch=main", "init", "--quiet"], { cwd: dir });
  await git(["remote", "add", "origin", url], { cwd: dir });
}

const checkoutDetached = (git, cwd, commit) =>
  git(["-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", commit], { cwd });

async function fetchBaseWorkspace(git, dir, caseDef) {
  const { repo, baseSha, baseRef, headSha, fault } = caseDef;
  await initRepository(git, { dir, repo });
  await orFail("fetch-failed", `git fetch of ${repo}`, () =>
    git(
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "--depth=1",
        "origin",
        `+${baseSha}:refs/remotes/origin/${baseRef}`,
        `+${headSha}:${HEAD_REF}`,
      ],
      { cwd: dir },
    ),
  );
  await checkoutDetached(git, dir, baseSha);
  if (!fault) return headSha;
  const scratchDir = path.join(dir, ".git");
  const planted = await plantFault(git, { cwd: dir, headSha, edits: fault.edits, scratchDir });
  await git(["update-ref", HEAD_REF, planted], { cwd: dir });
  return planted;
}

function productionEnv(caseDef, { dir, standardsRoot }) {
  const at = (name) => path.join(dir, name);
  return {
    GITHUB_WORKSPACE: at("base"),
    GITHUB_REPOSITORY: `${OWNER}/${caseDef.repo}`,
    GITHUB_STEP_SUMMARY: "",
    STANDARDS_REF: caseDef.standardsRef,
    STANDARDS_DIR: standardsRoot,
    HEAD_SHA: caseDef.headSha,
    MERGE_BASE: caseDef.baseSha,
    EVENT_BASE_REF: caseDef.baseRef,
    EVENT_BASE_SHA: caseDef.baseSha,
    DEFAULT_BRANCH: caseDef.baseRef,
    OWNER_THREAT_MODEL_PREFETCHED: "true",
    ALL_AI_DISABLED: "false",
    META_FILE: at("pr-meta.json"),
    COMBINED_DIFF_FILE: at("pr-combined.bin"),
    RAW_FILE: at("pr-raw.tsv"),
    NUMSTAT_FILE: at("pr-numstat.tsv"),
    SELECT_PAYLOAD: at("select-paths-payload.json"),
    PATHS_FILE: at("paths-to-fetch.nul"),
    RENAMES_FILE: at("edited-renames.nul"),
    PATCH_FILE: at("pr-full.patch"),
    PARTITION_PAYLOAD: at("partition-payload.json"),
    RISK_FILE: at("merge-risk-input.json"),
    CONTEXT_ARTIFACT: "context",
    PARTITIONS_ARTIFACT: "partitions",
    CONTEXT_DIR: at("pr-context"),
    PARTITIONS_OUT_DIR: at("pr-partitions"),
    PROMPT_FILES: PRODUCTION_PROMPT_FILES,
  };
}

async function runCoreCommand(env, command, payloadFile) {
  const { outputs } = await executeCommandAsync({
    command,
    payloadFile,
    workspaceDir: env.GITHUB_WORKSPACE,
    allowWorkspaceOverride: false,
  });
  return outputs;
}

async function partitionDiff(git, env) {
  const range = [env.MERGE_BASE, env.HEAD_SHA];
  const inBase = { cwd: env.GITHUB_WORKSPACE };
  fs.writeFileSync(env.COMBINED_DIFF_FILE, await git([...RAW_DIFF_ARGS, ...range], inBase));
  runPrPayloadAction("diff-select-paths", env);
  await runCoreCommand(env, "select-diff-paths", env.SELECT_PAYLOAD);
  const namesIn = (file) => fs.readFileSync(file, "utf8").split("\0").filter(Boolean);
  const paths = namesIn(env.PATHS_FILE);
  fs.writeFileSync(
    env.PATCH_FILE,
    paths.length > 0 ? await git([...PATCH_DIFF_ARGS, ...range, "--", ...paths], inBase) : "",
  );
  const renames = namesIn(env.RENAMES_FILE);
  for (let i = 0; i < renames.length; i += 2) {
    const versions = [`${env.MERGE_BASE}:${renames[i]}`, `${env.HEAD_SHA}:${renames[i + 1]}`];
    fs.appendFileSync(env.PATCH_FILE, await git([...PATCH_DIFF_ARGS, ...versions, "--"], inBase));
  }
  runPrPayloadAction("pr-partition-payload", env);
  const outputs = await runCoreCommand(env, "partition-pr-diff", env.PARTITION_PAYLOAD);
  return {
    coverageMode: outputs["coverage-mode"],
    matrix: JSON.parse(outputs["partition-matrix"]).partition,
  };
}

async function assertPolicyStaged(git, env) {
  const { repoPolicyPath, fallbackThreatModelPath } = buildPolicyDiscoveryPlan({
    changedFiles: [],
  });
  const staged = (name) => fs.readFileSync(path.join(env.CONTEXT_DIR, name), "utf8");
  const listed = await git(
    ["ls-tree", "--name-only", env.MERGE_BASE, "--", repoPolicyPath, fallbackThreatModelPath],
    { cwd: env.GITHUB_WORKSPACE },
  );
  const onBase = listed.toString("utf8").split("\n").filter(Boolean);
  const missing = onBase.filter((file) =>
    file === repoPolicyPath
      ? !staged("policy-context.md").includes(`## Repository Review Policy (\`${file}\`)`)
      : staged("owner-threat-model.md") !==
        fs.readFileSync(path.join(env.GITHUB_WORKSPACE, file), "utf8"),
  );
  if (missing.length > 0) {
    throw new StagingError(
      "policy-missing",
      `the base commit has ${missing.join(" and ")}, but the fallback text was staged`,
    );
  }
}

async function stageReviewRules(git, env, overrides) {
  const { optedIn } = runOptIn({
    env: { REPOSITORY: env.GITHUB_REPOSITORY },
    cwd: env.GITHUB_WORKSPACE,
  });
  const standardsDir = optedIn
    ? await orFail("fetch-failed", "standards checkout", () =>
        execFileSync("bash", [STANDARDS_CHECKOUT], {
          env: { ...process.env, ...env },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "inherit"],
        }).trim(),
      )
    : "";
  await orFail("policy-missing", "review policy", async () => {
    runPrPayloadAction("owner-threat-model", env);
    runPrPayloadAction("review-prompts", await withTrialOverrides(git, env, overrides));
    await runStage({
      env: {
        OPTED_IN: String(optedIn),
        STANDARDS_DIR: standardsDir,
        STANDARDS_SHA: env.STANDARDS_REF,
        REPOSITORY: env.GITHUB_REPOSITORY,
        TARGET_DIRS: `${env.CONTEXT_DIR}\n${env.PARTITIONS_OUT_DIR}`,
        RAW_FILE: env.RAW_FILE,
      },
      cwd: env.GITHUB_WORKSPACE,
    });
  });
  await assertPolicyStaged(git, env);
}

async function recordSecurityCoverage(env) {
  const risk = await runCoreCommand(env, "score-merge-risk", env.RISK_FILE);
  runPrPayloadAction("security-coverage", {
    ...env,
    SECURITY_PLAN_JSON: JSON.stringify({
      STAGE: "all",
      SEC_EN: "true",
      SEC_SKIP: risk["security-review-skip"],
      SEC_CARRIED_FORWARD: "false",
      SEC_DISABLED: "false",
    }),
  });
}

function planPartitions(env, lane, matrix) {
  if (["merge-risk-classifier", SPEC_LANE].includes(lane)) {
    return [{ partitionId: "01", coverage: null, sources: [env.CONTEXT_DIR] }];
  }
  const { partitions } = readJson(path.join(env.CONTEXT_DIR, "partition-summary.json"));
  return matrix.map(({ id, artifact }) => {
    const { partitionId, requiredFilesReviewed } = partitions.find((entry) => entry.id === id);
    const root = artifact === env.CONTEXT_ARTIFACT ? env.CONTEXT_DIR : env.PARTITIONS_OUT_DIR;
    return {
      partitionId: id,
      coverage: { id, partitionId, requiredFilesReviewed },
      sources: [root, path.join(root, id)].filter((dir) => fs.existsSync(dir)),
    };
  });
}

async function checkoutPartition(git, env, { repo, workingDir, sources }) {
  await initRepository(git, { dir: workingDir, repo });
  const inPartition = { cwd: workingDir };
  const source = pathToFileURL(env.GITHUB_WORKSPACE).href;
  await git(["fetch", "--quiet", "--no-tags", "--depth=1", source, HEAD_REF], inPartition);
  await checkoutDetached(git, workingDir, env.HEAD_SHA);
  fs.rmSync(path.join(workingDir, ".git/FETCH_HEAD"));
  const contextDir = path.join(workingDir, ".automation-context");
  fs.rmSync(contextDir, { recursive: true, force: true });
  for (const dir of sources) {
    fs.cpSync(dir, contextDir, { recursive: true });
  }
  const manifest = path.join(contextDir, "manifest.json");
  return fs.existsSync(manifest) ? readJson(manifest) : null;
}

function readCheckTools(baseDir) {
  const file = path.join(baseDir, "automation.json");
  return (fs.existsSync(file) ? readJson(file).checks?.tools : undefined) ?? [];
}

async function prepareForCommands(git, { caseDir, workingDir, checkTools }) {
  const tracked = (await git(["ls-files", "-z"], { cwd: workingDir })).toString("utf8");
  const env = await orFail("fetch-failed", "preparing the checkout", () =>
    prepareCheckout({
      workingDir,
      runnerTemp: path.join(caseDir, "temp"),
      trackedFiles: tracked.split("\0").filter(Boolean),
      checkTools,
    }),
  );
  return { env };
}

async function stageInto(caseDir, caseDef, { lane, git, standardsRoot, overridesDir, api }) {
  const stagingDir = path.join(caseDir, "staging");
  const meta = await fetchMetadata(caseDef, api);
  assertCriterionIsInIssue(caseDef, meta.linkedIssues);
  const headSha = await fetchBaseWorkspace(git, path.join(stagingDir, "base"), caseDef);
  const env = productionEnv({ ...caseDef, headSha }, { dir: stagingDir, standardsRoot });
  const settings = laneSettings(lane, caseDef.repo, { repoDir: env.GITHUB_WORKSPACE });
  writeJson(env.META_FILE, meta);
  const { coverageMode, matrix } = await partitionDiff(git, env);
  await stageReviewRules(git, env, {
    dir: overridesDir,
    repo: caseDef.repo,
    indexFile: path.join(stagingDir, "trial-index"),
  });
  await recordSecurityCoverage(env);
  const checkTools = readCheckTools(env.GITHUB_WORKSPACE);
  const partitions = [];
  for (const { partitionId, coverage, sources } of planPartitions(env, lane, matrix)) {
    const workingDir = path.join(caseDir, partitionId);
    const manifest = await checkoutPartition(git, env, { repo: caseDef.repo, workingDir, sources });
    const prepared =
      lane === SPEC_LANE && (await prepareForCommands(git, { caseDir, workingDir, checkTools }));
    partitions.push({ partitionId, workingDir, coverage, manifest, ...prepared });
  }
  fs.rmSync(stagingDir, { recursive: true });
  return { caseId: caseDef.id, headSha, partitions, coverageMode, settings };
}

export async function stageCase(
  caseDef,
  { lane, workRoot, overridesDir, token, fetchImpl = fetch, git = runGit },
) {
  fs.mkdirSync(workRoot, { recursive: true });
  const name = sha256Hex(`${lane}:${caseDef.id}`).slice(0, 16);
  const caseDir = fs.mkdtempSync(path.join(workRoot, `${name}-`));
  try {
    return await stageInto(caseDir, caseDef, {
      lane,
      git,
      standardsRoot: path.join(workRoot, "standards"),
      overridesDir,
      api: { token, fetchImpl },
    });
  } catch (error) {
    fs.rmSync(caseDir, { recursive: true, force: true });
    throw error;
  }
}
