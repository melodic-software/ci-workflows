"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const ACTIONS_DIR = path.join(__dirname, "..", "actions");
const CHECK_CACHED_ASSET_SH = path.join(
  ACTIONS_DIR,
  "_shared",
  "check-cached-asset.sh",
);
const TOOLCHAIN_PLAN_MJS = path.join(
  ACTIONS_DIR,
  "setup-ci-toolchains",
  "plan.mjs",
);
const CACHE_USES = /^actions\/cache(?:\/(restore|save))?@/u;

function cacheSteps() {
  const found = [];
  for (const entry of fs.readdirSync(ACTIONS_DIR, { recursive: true })) {
    if (
      path.basename(entry) !== "action.yml" ||
      entry.split(path.sep).includes("node_modules")
    ) {
      continue;
    }
    const dir = path.dirname(entry);
    const file = path.join(ACTIONS_DIR, entry);
    const action = parseWorkflow(fs.readFileSync(file, "utf8"));
    for (const step of action.runs?.steps ?? []) {
      const match = CACHE_USES.exec(String(step.uses ?? ""));
      if (match) {
        found.push({ dir, step, kind: match[1] ?? "restore" });
      }
    }
  }
  return found;
}

const checkCacheFixtureDir = makeTemporaryDirectory("release-cache-trust-");
const ASSET_PAYLOAD = Buffer.from("release-cache-trust-asset");
const ASSET_SHA = crypto
  .createHash("sha256")
  .update(ASSET_PAYLOAD)
  .digest("hex");
const HIT_CACHE_DIR = path.join(checkCacheFixtureDir, "hit-cache");
const MISS_CACHE_DIR = path.join(checkCacheFixtureDir, "miss-cache");
fs.mkdirSync(HIT_CACHE_DIR, { recursive: true });
fs.mkdirSync(MISS_CACHE_DIR, { recursive: true });
fs.writeFileSync(path.join(HIT_CACHE_DIR, "asset"), ASSET_PAYLOAD);

const checkAssetCache = new Map();
function evaluateCheckCachedAsset(event, ref, defaultBranch, localHit) {
  const key = `${event}\0${ref}\0${defaultBranch}\0${localHit}`;
  if (checkAssetCache.has(key)) return checkAssetCache.get(key);
  const outFile = path.join(
    checkCacheFixtureDir,
    `out-${String(checkAssetCache.size)}`,
  );
  fs.writeFileSync(outFile, "");
  execFileSync("bash", [CHECK_CACHED_ASSET_SH], {
    env: {
      PATH: process.env.PATH,
      BIN: "demo",
      SHA256: ASSET_SHA,
      CACHE_DIR: localHit ? HIT_CACHE_DIR : MISS_CACHE_DIR,
      RUNNER_TEMP: checkCacheFixtureDir,
      GITHUB_OUTPUT: outFile,
      EVENT_NAME: event,
      GITHUB_REF: ref,
      DEFAULT_BRANCH: defaultBranch,
    },
  });
  const parsed = Object.fromEntries(
    fs
      .readFileSync(outFile, "utf8")
      .trim()
      .split(/\r?\n/u)
      .map((line) => line.split("=")),
  );
  checkAssetCache.set(key, parsed);
  return parsed;
}

let resolveCacheEventPolicyFn = null;
async function loadToolchainPolicy() {
  if (!resolveCacheEventPolicyFn) {
    const mod = await import(pathToFileURL(TOOLCHAIN_PLAN_MJS).href);
    resolveCacheEventPolicyFn = mod.resolveCacheEventPolicy;
  }
  return resolveCacheEventPolicyFn;
}

async function runs(
  { dir, step, kind },
  event,
  ref,
  defaultBranch = "main",
  output = "false",
) {
  const localHit = output === "true";
  const resolvedOutputs = new Map();
  if (dir === "setup-ci-toolchains") {
    const resolvePolicy = await loadToolchainPolicy();
    const policy = resolvePolicy({
      eventName: event,
      githubRef: ref,
      defaultBranch,
    });
    const enabled = !localHit;
    for (const cache of ["npm", "pip", "playwright"]) {
      resolvedOutputs.set(
        `steps.plan.outputs.should-restore-${cache}-cache`,
        String(policy.allowRestore && enabled),
      );
      resolvedOutputs.set(
        `steps.plan.outputs.should-save-${cache}-cache`,
        String(policy.allowSave && enabled),
      );
    }
  } else if (
    /steps\.[\w-]+-local\.outputs\.should-(?:restore|save)/u.test(
      String(step.if ?? ""),
    )
  ) {
    const checked = evaluateCheckCachedAsset(
      event,
      ref,
      defaultBranch,
      localHit,
    );
    const localStepId = /steps\.([\w-]+-local)\.outputs\./u.exec(
      String(step.if ?? ""),
    )[1];
    resolvedOutputs.set(
      `steps.${localStepId}.outputs.should-restore`,
      checked["should-restore"],
    );
    resolvedOutputs.set(
      `steps.${localStepId}.outputs.should-save`,
      checked["should-save"],
    );
    resolvedOutputs.set(`steps.${localStepId}.outputs.hit`, checked.hit);
  }

  const expression = String(step.if ?? "true")
    .replace(/^\$\{\{|\}\}$/gu, "")
    .replace(
      "format('refs/heads/{0}', github.event.repository.default_branch)",
      JSON.stringify(`refs/heads/${defaultBranch}`),
    )
    .replace(
      "startsWith(github.event_name, 'pull_request')",
      String(event.startsWith("pull_request")),
    )
    .replace(
      /contains\('([^']+)',\s*format\(',\{0\},',\s*github\.event_name\)\)/gu,
      (_match, list) => String(list.includes(`,${event},`)),
    )
    .replace(/inputs\.mode/gu, JSON.stringify(kind))
    .replace(/inputs\.cache-hit/gu, JSON.stringify(output))
    .replace(/steps\.[\w-]+\.outputs\.[\w-]+/gu, (token) =>
      JSON.stringify(resolvedOutputs.get(token) ?? output),
    )
    .replace(/github\.event_name/gu, JSON.stringify(event))
    .replace(/github\.ref\b/gu, JSON.stringify(ref))
    .replace(/([!=])=/gu, "$1==")
    .replaceAll("'", '"');
  assert.match(expression, /^[\s"a-z0-9/_=!&|()-]+$/u, expression);
  return Function(`return Boolean(${expression});`)();
}

const steps = cacheSteps();

test("the release caches are found", () => {
  const found = steps.map(({ dir, kind }) => `${dir}:${kind}`).sort();
  const expected = [
    "actionlint:restore",
    "actionlint:restore",
    "actionlint:save",
    "actionlint:save",
    "setup-ci-toolchains:restore",
    "setup-ci-toolchains:restore",
    "setup-ci-toolchains:restore",
    "setup-ci-toolchains:save",
    "setup-ci-toolchains:save",
    "setup-ci-toolchains:save",
    ...[
      "check-yaml-format",
      "editorconfig-checker",
      "gitleaks",
      "install-lychee",
      "setup-check-tool-cache",
      "shellcheck",
      "shfmt",
      "typos",
      "zizmor",
    ].flatMap((dir) => [`${dir}:restore`, `${dir}:save`]),
  ].sort();
  assert.deepEqual(found, expected);
});

test("every release cache runs on the default branch or a schedule after a miss", async () => {
  for (const entry of steps) {
    const label = `${entry.dir}: ${entry.step.name}`;
    for (const output of ["", "false"]) {
      assert.equal(
        await runs(entry, "push", "refs/heads/main", "main", output),
        true,
        label,
      );
      assert.equal(
        await runs(entry, "schedule", "refs/heads/main", "main", output),
        true,
        label,
      );
      assert.equal(
        await runs(entry, "schedule", "refs/heads/main", "", output),
        true,
        label,
      );
      assert.equal(
        await runs(
          entry,
          "workflow_dispatch",
          "refs/heads/main",
          "main",
          output,
        ),
        true,
        label,
      );
    }
  }
});

test("release cache save never runs for a pull request or another ref, while read-only restore runs on PRs and merge_group", async () => {
  const restoreAllowedOnPr = new Set(["pull_request", "merge_group"]);
  const cases = [
    ["pull_request", "refs/pull/7/merge"],
    ["pull_request_target", "refs/heads/main"],
    ["pull_request_review", "refs/heads/main"],
    ["merge_group", "refs/heads/gh-readonly-queue/main/pr-7-abc"],
    ["push", "refs/heads/feature"],
    ["push", "refs/tags/v1"],
    ["workflow_dispatch", "refs/heads/feature"],
  ];
  for (const entry of steps) {
    const label = `${entry.dir}: ${entry.step.name}`;
    const hasPriorHitGuard = /steps\.[\w-]+\.outputs\.[\w-]+/u.test(
      String(entry.step.if ?? ""),
    );
    for (const [event, ref] of cases) {
      for (const output of ["", "false", "true"]) {
        const expected =
          entry.kind === "restore" &&
          restoreAllowedOnPr.has(event) &&
          !(hasPriorHitGuard && output === "true");
        assert.equal(
          await runs(entry, event, ref, "main", output),
          expected,
          `${label} ${event} ${ref} output=${output}`,
        );
      }
    }
  }
});

test("check-cached-asset.sh honors SAVE_CACHE=false to disable saves while preserving restore", () => {
  const outFile = path.join(checkCacheFixtureDir, "out-save-cache-false");
  fs.writeFileSync(outFile, "");
  execFileSync("bash", [CHECK_CACHED_ASSET_SH], {
    env: {
      PATH: process.env.PATH,
      BIN: "demo",
      SHA256: ASSET_SHA,
      CACHE_DIR: MISS_CACHE_DIR,
      RUNNER_TEMP: checkCacheFixtureDir,
      GITHUB_OUTPUT: outFile,
      EVENT_NAME: "schedule",
      GITHUB_REF: "refs/heads/main",
      DEFAULT_BRANCH: "main",
      SAVE_CACHE: "false",
    },
  });
  const parsed = Object.fromEntries(
    fs
      .readFileSync(outFile, "utf8")
      .trim()
      .split(/\r?\n/u)
      .map((line) => line.split("=")),
  );
  assert.equal(parsed["should-restore"], "true");
  assert.equal(parsed["should-save"], "false");
});
