"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const SHA_A = "a".repeat(40);

function sha256Hex(content) {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function parseGithubOutput(filePath) {
  const out = {};
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/u)) {
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

function copyFixtureTree(srcRoot, dstRoot) {
  const files = [
    ".github/osv-scanner-pin.json",
    ".github/actions/actionlint/action.yml",
    ".github/actions/check-comment-lint/action.yml",
    ".github/actions/check-jsonschema/action.yml",
    ".github/actions/editorconfig-checker/action.yml",
    ".github/actions/gitleaks/action.yml",
    ".github/actions/lychee-offline/action.yml",
    ".github/actions/markdownlint/action.yml",
    ".github/actions/shellcheck/action.yml",
    ".github/actions/typos/action.yml",
    ".github/actions/check-static-analysis/tools/biome.mjs",
    ".github/actions/check-static-analysis/tools/knip.mjs",
    ".github/actions/check-static-analysis/tools/ruff.mjs",
    ".github/actions/check-static-analysis/tools/vulture.mjs",
  ];
  for (const rel of files) {
    const src = path.join(srcRoot, rel);
    const dst = path.join(dstRoot, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

test("compute-cache-key.mjs is deterministic across runs and invalidates on OS, arch, or any tool pin change", async () => {
  const { computeToolCacheKey } = await import(
    path.join(
      REPO_ROOT,
      ".github",
      "actions",
      "setup-check-tool-cache",
      "compute-cache-key.mjs",
    )
  );

  const first = computeToolCacheKey({
    repoRoot: REPO_ROOT,
    runnerOs: "Linux",
    runnerArch: "X64",
  });
  const second = computeToolCacheKey({
    repoRoot: REPO_ROOT,
    runnerOs: "Linux",
    runnerArch: "X64",
  });
  assert.equal(first.cacheKey, second.cacheKey);
  assert.equal(first.manifestHash, second.manifestHash);
  assert.match(
    first.cacheKey,
    /^factory-checks-tools-Linux-X64-v1-[0-9a-f]{16}$/u,
  );
  assert.equal(first.restorePrefix, "factory-checks-tools-Linux-X64-v1-");

  const arm64 = computeToolCacheKey({
    repoRoot: REPO_ROOT,
    runnerOs: "Linux",
    runnerArch: "ARM64",
  });
  assert.notEqual(arm64.cacheKey, first.cacheKey);
  assert.equal(arm64.manifestHash, first.manifestHash);

  const tmp = makeTemporaryDirectory("tool-cache-key-");
  copyFixtureTree(REPO_ROOT, tmp);
  const baseCopy = computeToolCacheKey({
    repoRoot: tmp,
    runnerOs: "Linux",
    runnerArch: "X64",
  });
  assert.equal(baseCopy.cacheKey, first.cacheKey);

  const typosAction = path.join(tmp, ".github/actions/typos/action.yml");
  fs.writeFileSync(
    typosAction,
    fs
      .readFileSync(typosAction, "utf8")
      .replace(/default: 1\.\d+\.\d+/u, "default: 9.9.9"),
    "utf8",
  );
  const afterTypos = computeToolCacheKey({
    repoRoot: tmp,
    runnerOs: "Linux",
    runnerArch: "X64",
  });
  assert.notEqual(afterTypos.cacheKey, baseCopy.cacheKey);

  const biomeTool = path.join(
    tmp,
    ".github/actions/check-static-analysis/tools/biome.mjs",
  );
  fs.writeFileSync(
    biomeTool,
    fs
      .readFileSync(biomeTool, "utf8")
      .replace(
        /PINNED_BIOME_VERSION = "[^"]+"/u,
        'PINNED_BIOME_VERSION = "9.0.0"',
      ),
    "utf8",
  );
  const afterBiome = computeToolCacheKey({
    repoRoot: tmp,
    runnerOs: "Linux",
    runnerArch: "X64",
  });
  assert.notEqual(afterBiome.cacheKey, afterTypos.cacheKey);

  const osvPinPath = path.join(tmp, ".github/osv-scanner-pin.json");
  const osvPin = JSON.parse(fs.readFileSync(osvPinPath, "utf8"));
  osvPin.binary.sha256 = "f".repeat(64);
  fs.writeFileSync(osvPinPath, JSON.stringify(osvPin), "utf8");
  const afterOsv = computeToolCacheKey({
    repoRoot: tmp,
    runnerOs: "Linux",
    runnerArch: "X64",
  });
  assert.notEqual(afterOsv.cacheKey, afterBiome.cacheKey);

  fs.rmSync(typosAction);
  assert.throws(() =>
    computeToolCacheKey({
      repoRoot: tmp,
      runnerOs: "Linux",
      runnerArch: "X64",
    }),
  );
});

test("check-cached-asset.sh verifies SHA-256 fail-closed and detects verified binary markers", () => {
  const script = path.join(
    REPO_ROOT,
    ".github",
    "actions",
    "_shared",
    "check-cached-asset.sh",
  );
  const tmp = makeTemporaryDirectory("check-cached-asset-");
  const runnerTemp = path.join(tmp, "runner-temp");
  const cacheDir = path.join(runnerTemp, "ci-workflows-release-cache", "demo");
  const binDir = path.join(runnerTemp, "ci-workflows", "bin");
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const payload = "verified-archive-bytes\n";
  const goodSha = sha256Hex(payload);

  const probe = (sha = goodSha) => {
    const outFile = path.join(tmp, "gh-out");
    fs.writeFileSync(outFile, "", "utf8");
    const res = spawnSync("bash", [script], {
      encoding: "utf8",
      env: {
        ...process.env,
        BIN: "demo",
        SHA256: sha,
        CACHE_DIR: cacheDir,
        RUNNER_TEMP: runnerTemp,
        GITHUB_OUTPUT: outFile,
      },
    });
    assert.equal(res.status, 0, res.stderr);
    return parseGithubOutput(outFile).hit;
  };

  assert.equal(probe(), "false");

  fs.writeFileSync(path.join(cacheDir, "asset"), payload, "utf8");
  assert.equal(probe(), "true");

  fs.writeFileSync(path.join(cacheDir, "asset"), "tampered\n", "utf8");
  assert.equal(probe(), "false");

  const binPath = path.join(binDir, "demo");
  fs.writeFileSync(binPath, "#!/usr/bin/env bash\necho ok\n", { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, ".demo.sha256"), `${goodSha}\n`, "utf8");
  assert.equal(probe(), "true");
  assert.equal(probe("0".repeat(64)), "false");
});

test("install-osv.sh reuses SHA-256 verified cached assets without curl while preserving SLSA verification", () => {
  const tmp = makeTemporaryDirectory("install-osv-cache-");
  const fakeRepo = path.join(tmp, "repo");
  const actionDir = path.join(
    fakeRepo,
    ".github",
    "actions",
    "check-static-analysis",
  );
  fs.mkdirSync(actionDir, { recursive: true });
  const scriptCopy = path.join(actionDir, "install-osv.sh");
  fs.copyFileSync(
    path.join(
      REPO_ROOT,
      ".github",
      "actions",
      "check-static-analysis",
      "install-osv.sh",
    ),
    scriptCopy,
  );

  const sourcesDir = path.join(tmp, "sources");
  fs.mkdirSync(sourcesDir, { recursive: true });
  const fakeOsv = "#!/usr/bin/env bash\necho 'osv-scanner version: 2.5.1'\n";
  const fakeProv = '{"predicateType":"https://slsa.dev/provenance/v1"}\n';
  const verifierLog = path.join(tmp, "verifier.log");
  const fakeVerifier = `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >>"${verifierLog}"\necho "PASSED: SLSA verification passed"\n`;

  fs.writeFileSync(path.join(sourcesDir, "osv-scanner_linux_amd64"), fakeOsv);
  fs.writeFileSync(path.join(sourcesDir, "provenance.jsonl"), fakeProv);
  fs.writeFileSync(
    path.join(sourcesDir, "slsa-verifier-linux-amd64"),
    fakeVerifier,
  );

  fs.writeFileSync(
    path.join(fakeRepo, ".github", "osv-scanner-pin.json"),
    JSON.stringify({
      schemaVersion: 2,
      version: "2.5.1",
      binary: {
        asset: "osv-scanner_linux_amd64",
        sha256: sha256Hex(fakeOsv),
      },
      provenance: {
        asset: "provenance.jsonl",
        sha256: sha256Hex(fakeProv),
        sourceUri: "github.com/google/osv-scanner",
        sourceTag: "v2.5.1",
      },
      verifier: {
        repository: "slsa-framework/slsa-verifier",
        version: "2.7.1",
        asset: "slsa-verifier-linux-amd64",
        sha256: sha256Hex(fakeVerifier),
      },
    }),
    "utf8",
  );

  const mockBin = path.join(tmp, "mock-bin");
  fs.mkdirSync(mockBin, { recursive: true });
  const curlLog = path.join(tmp, "curl.log");
  fs.writeFileSync(
    path.join(mockBin, "curl"),
    `#!/usr/bin/env bash
set -euo pipefail
out="" url=""
while (( $# )); do
  if [[ "$1" == "--output" ]]; then out="$2"; shift 2; else url="$1"; shift; fi
done
name="\${url##*/}"
printf '%s\\n' "$name" >>"${curlLog}"
cp -- "${sourcesDir}/$name" "$out"
`,
    { mode: 0o755 },
  );

  const cacheDir = path.join(tmp, "osv-cache");
  const runnerTemp = path.join(tmp, "runner-temp");
  fs.mkdirSync(runnerTemp, { recursive: true });
  const isolatedPath = `${mockBin}:/usr/bin:/bin`;

  const runInstall = () =>
    spawnSync("bash", [scriptCopy], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: isolatedPath,
        RUNNER_TEMP: runnerTemp,
        OSV_CACHE_DIR: cacheDir,
      },
    });

  const first = runInstall();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(
    fs.readFileSync(curlLog, "utf8").trim().split(/\r?\n/u).length,
    3,
    "cold cache must download binary, provenance, and slsa-verifier",
  );
  assert.equal(
    fs.readFileSync(verifierLog, "utf8").trim().split(/\r?\n/u).length,
    1,
    "cold cache must execute slsa-verifier",
  );

  fs.writeFileSync(curlLog, "", "utf8");
  const second = runInstall();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(
    fs.readFileSync(curlLog, "utf8").trim(),
    "",
    "warm cache must skip curl downloads",
  );
  assert.equal(
    fs.readFileSync(verifierLog, "utf8").trim().split(/\r?\n/u).length,
    2,
    "warm cache must still execute slsa-verifier before running osv-scanner",
  );

  fs.writeFileSync(
    path.join(cacheDir, "osv-scanner_linux_amd64"),
    "corrupted-binary",
    "utf8",
  );
  const third = runInstall();
  assert.equal(third.status, 0, third.stderr);
  assert.deepEqual(
    fs.readFileSync(curlLog, "utf8").trim().split(/\r?\n/u),
    ["osv-scanner_linux_amd64"],
    "tampered cached binary must be rejected by SHA-256 check and re-downloaded",
  );
});

test("check-comment-lint/ensure-python.sh accepts trusted preinstalled Python >= 3.10 and rejects workspace binaries", () => {
  const script = path.join(
    REPO_ROOT,
    ".github",
    "actions",
    "check-comment-lint",
    "ensure-python.sh",
  );
  const tmp = makeTemporaryDirectory("ensure-python-");
  const workspace = path.join(tmp, "workspace");
  const goodBin = path.join(tmp, "good-bin");
  const badBin = path.join(tmp, "bad-bin");
  const wsBin = path.join(workspace, "bin");
  for (const dir of [goodBin, badBin, wsBin]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(
    path.join(goodBin, "python3"),
    "#!/usr/bin/env bash\nexit 0\n",
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(badBin, "python3"),
    "#!/usr/bin/env bash\nexit 1\n",
    { mode: 0o755 },
  );
  const wsExecutedMarker = path.join(tmp, "ws-python-executed");
  fs.writeFileSync(
    path.join(wsBin, "python3"),
    `#!/usr/bin/env bash\nprintf 'executed\\n' >"${wsExecutedMarker}"\nexit 0\n`,
    { mode: 0o755 },
  );

  const isolatedTools = path.join(tmp, "sys-tools");
  fs.mkdirSync(isolatedTools, { recursive: true });
  for (const tool of ["bash", "readlink"]) {
    const resolved = spawnSync("which", [tool], {
      encoding: "utf8",
    }).stdout.trim();
    if (resolved) fs.symlinkSync(resolved, path.join(isolatedTools, tool));
  }

  const runProbe = (pathEnv, fallbackDirs) => {
    const outFile = path.join(tmp, "gh-out");
    const ghPath = path.join(tmp, "gh-path");
    fs.writeFileSync(outFile, "", "utf8");
    fs.writeFileSync(ghPath, "", "utf8");
    const env = {
      PATH: pathEnv,
      HOME: path.join(tmp, "empty-home"),
      RUNNER_TEMP: tmp,
      RUNNER_TOOL_CACHE: path.join(tmp, "empty-tc"),
      GITHUB_WORKSPACE: workspace,
      GITHUB_OUTPUT: outFile,
      GITHUB_PATH: ghPath,
    };
    if (fallbackDirs !== undefined) {
      env.ENSURE_PYTHON_FALLBACK_DIRS = fallbackDirs;
    }
    const res = spawnSync("bash", [script], {
      encoding: "utf8",
      env,
    });
    assert.equal(res.status, 0, res.stderr);
    return {
      needsSetup: parseGithubOutput(outFile)["needs-setup"],
      githubPath: fs.readFileSync(ghPath, "utf8").trim(),
    };
  };

  const goodRes = runProbe(`${goodBin}:${isolatedTools}`, "");
  assert.equal(goodRes.needsSetup, "false");
  assert.equal(goodRes.githubPath, "");

  const wsOnlyRes = runProbe(`${wsBin}:${isolatedTools}`, "");
  assert.equal(
    fs.existsSync(wsExecutedMarker),
    false,
    "python3 inside GITHUB_WORKSPACE must never be executed",
  );
  assert.equal(
    wsOnlyRes.needsSetup,
    "true",
    "workspace python3 with empty fallback candidates must require setup",
  );
  assert.equal(wsOnlyRes.githubPath, "");

  const wsWithFallbackRes = runProbe(
    `${wsBin}:${isolatedTools}`,
    `${badBin}:${goodBin}`,
  );
  assert.equal(
    fs.existsSync(wsExecutedMarker),
    false,
    "python3 inside GITHUB_WORKSPACE must not execute when probing fallbacks",
  );
  assert.equal(
    wsWithFallbackRes.needsSetup,
    "false",
    "trusted non-workspace fallback python3 must be selected",
  );
  assert.equal(wsWithFallbackRes.githubPath, goodBin);

  const wsFallbackRejected = runProbe(`${isolatedTools}`, wsBin);
  assert.equal(
    fs.existsSync(wsExecutedMarker),
    false,
    "workspace python3 in fallback candidates must never be executed",
  );
  assert.equal(wsFallbackRejected.needsSetup, "true");
  assert.equal(wsFallbackRejected.githubPath, "");
});

test("factory-checks.yml wires unified verified actions/cache@v6 restore before checks and default-branch save after checks", () => {
  const wfText = fs.readFileSync(
    path.join(REPO_ROOT, ".github", "workflows", "factory-checks.yml"),
    "utf8",
  );
  const wf = parseWorkflow(wfText);
  const steps = wf.jobs["run-checks"].steps;
  const restoreIdx = steps.findIndex(
    (s) =>
      s.id === "tool_cache" &&
      s.uses === "$/.github/actions/setup-check-tool-cache",
  );
  const commentIdx = steps.findIndex((s) => s.id === "comment_lint");
  const enforceIdx = steps.findIndex(
    (s) => s.name === "Enforce checks outcome",
  );
  const saveIdx = steps.findIndex(
    (s) =>
      s.uses === "$/.github/actions/setup-check-tool-cache" &&
      s.with?.mode === "save",
  );
  assert.ok(restoreIdx >= 0 && restoreIdx < commentIdx);
  assert.ok(saveIdx > enforceIdx);
  assert.equal(steps[restoreIdx].with?.mode, "restore");
  assert.match(String(steps[saveIdx].if ?? ""), /default_branch/u);

  const cacheAction = parseWorkflow(
    fs.readFileSync(
      path.join(
        REPO_ROOT,
        ".github",
        "actions",
        "setup-check-tool-cache",
        "action.yml",
      ),
      "utf8",
    ),
  );
  const cacheSteps = cacheAction.runs.steps;
  const restoreStep = cacheSteps.find((s) =>
    String(s.uses ?? "").startsWith("actions/cache/restore@"),
  );
  const saveStep = cacheSteps.find((s) =>
    String(s.uses ?? "").startsWith("actions/cache/save@"),
  );
  assert.ok(restoreStep && saveStep);
  assert.equal(
    restoreStep.with?.path,
    `\${{ runner.temp }}/ci-workflows-release-cache`,
  );
  assert.equal(
    saveStep.with?.path,
    `\${{ runner.temp }}/ci-workflows-release-cache`,
  );
});

test("factory-pr-pipeline.yml pre-AI fast-path skips redundant artifacts and triage job while preserving fork fail-closed and Codex fallback", async () => {
  const wfText = fs.readFileSync(
    path.join(REPO_ROOT, ".github", "workflows", "factory-pr-pipeline.yml"),
    "utf8",
  );
  const wf = parseWorkflow(wfText);
  assert.equal(
    wf.jobs["publish-pipeline-verdict"].name,
    "Publish Pipeline Verdict",
  );

  const ctxSteps = wf.jobs["resolve-pr-context"].steps;
  const credStep = ctxSteps.find((s) => s.id === "cred");
  assert.ok(credStep?.run);

  const runCred = (envOverrides) => {
    const tmp = makeTemporaryDirectory("cred-step-");
    const outFile = path.join(tmp, "gh-out");
    fs.writeFileSync(outFile, "", "utf8");
    const res = spawnSync("bash", ["-c", credStep.run], {
      encoding: "utf8",
      env: {
        ...process.env,
        CLAUDE_DISABLED: "false",
        FACTORY_OFF: "false",
        CLAUDE_PROV_OFF: "false",
        CODEX_PROV_OFF: "false",
        GEMINI_PROV_OFF: "false",
        CODE_REVIEW_OFF: "false",
        SEC_REVIEW_OFF: "false",
        HAS_CLAUDE_KEY: "true",
        HAS_OPENAI_KEY: "false",
        HAS_GEMINI_KEY: "false",
        CODE_ADAPTER: "claude",
        SEC_ADAPTER: "claude",
        SPEC_ADAPTER: "claude",
        GITHUB_OUTPUT: outFile,
        ...envOverrides,
      },
    });
    assert.equal(res.status, 0, res.stderr);
    return parseGithubOutput(outFile);
  };

  assert.equal(runCred({ FACTORY_OFF: "true" })["all-ai-disabled"], "true");
  assert.equal(runCred({ CLAUDE_PROV_OFF: "true" })["all-ai-disabled"], "true");
  assert.equal(runCred({})["all-ai-disabled"], "false");

  const selectStep = ctxSteps.find(
    (s) => s.name === "Select reviewable paths for patch extraction",
  );
  const threatStep = ctxSteps.find(
    (s) => s.name === "Stage trusted base owner threat model into shards",
  );
  const uploadThreadsStep = ctxSteps.find(
    (s) => s.name === "Upload review threads snapshot",
  );
  const uploadCtxStep = ctxSteps.find(
    (s) => s.name === "Upload PR context artifact",
  );
  const inlineTriageStep = ctxSteps.find((s) => s.id === "triage-inline");
  assert.ok(
    selectStep &&
      threatStep &&
      uploadThreadsStep &&
      uploadCtxStep &&
      inlineTriageStep,
  );

  const fastStepCtx = {
    steps: {
      cred: { outputs: { "all-ai-disabled": "true" } },
      plan: { outputs: { "run-bugbot-triage": "true" } },
      fetch: {
        outputs: {
          "context-artifact": "factory-pr-context-1-1",
          "threads-artifact": "factory-pr-threads-1-1",
        },
      },
    },
  };
  assert.equal(evaluate(selectStep.if, fastStepCtx), false);
  assert.equal(evaluate(threatStep.if, fastStepCtx), false);
  assert.equal(evaluate(uploadThreadsStep.if, fastStepCtx), false);
  assert.equal(evaluate(uploadCtxStep.if, fastStepCtx), false);
  assert.equal(evaluate(inlineTriageStep.if, fastStepCtx), true);
  assert.equal(
    evaluate(
      wf.jobs["resolve-pr-context"].outputs["context-artifact"],
      fastStepCtx,
    ),
    "",
  );
  assert.equal(
    evaluate(
      wf.jobs["resolve-pr-context"].outputs["threads-artifact"],
      fastStepCtx,
    ),
    "",
  );

  const fastNeedsCtx = {
    needs: {
      "resolve-pr-context": {
        outputs: {
          "run-bugbot-triage": "true",
          "all-ai-disabled": "true",
          "context-artifact": "",
        },
      },
    },
  };
  assert.equal(evaluate(wf.jobs["triage-bot-threads"].if, fastNeedsCtx), false);
  const pubSteps = wf.jobs["publish-pipeline-verdict"].steps;
  const dlStructured = pubSteps.find(
    (s) => s.name === "Download all structured review outputs",
  );
  const dlOtel = pubSteps.find(
    (s) => s.name === "Download review leg telemetry outputs",
  );
  assert.equal(evaluate(dlStructured.if, fastNeedsCtx), false);
  assert.equal(evaluate(dlOtel.if, fastNeedsCtx), false);

  const aiNeedsCtx = {
    needs: {
      "resolve-pr-context": {
        outputs: {
          "run-bugbot-triage": "true",
          "all-ai-disabled": "false",
          "context-artifact": "factory-pr-context-1-1",
        },
      },
    },
  };
  assert.equal(evaluate(wf.jobs["triage-bot-threads"].if, aiNeedsCtx), true);
  assert.equal(evaluate(dlStructured.if, aiNeedsCtx), true);
  assert.equal(evaluate(dlOtel.if, aiNeedsCtx), true);

  const { executeCommand } = await import(
    path.join(REPO_ROOT, ".github", "actions", "run-factory-core", "cli.mjs")
  );
  const { CODEX_BOT_USER_ID, CODEX_BOT_USER_LOGIN } = await import(
    path.join(REPO_ROOT, "packages", "factory-core", "src", "index.mjs")
  );

  const dir = makeTemporaryDirectory("preai-fastpath-e2e-");
  const rawFile = path.join(dir, "raw.bin");
  const numstatFile = path.join(dir, "numstat.bin");
  const riskFile = path.join(dir, "risk.json");
  fs.writeFileSync(rawFile, ":100644 100644 1111 2222 M\0src/app.ts\0");
  fs.writeFileSync(numstatFile, "5\t2\tsrc/app.ts\0");

  const partitioned = executeCommand({
    command: "partition-pr-diff",
    workspaceDir: dir,
    payload: {
      rawFile,
      numstatFile,
      patchFile: "",
      requireFullPatches: false,
      prNumber: 42,
      headSha: SHA_A,
      riskInputOutFile: riskFile,
    },
  });
  const compactSummary = JSON.parse(
    partitioned.outputs["partition-summary-json"],
  );
  assert.equal(compactSummary.coverage_mode, "full");
  assert.equal(compactSummary.shards.length, 1);
  assert.equal(fs.existsSync(riskFile), true);

  const sameRepoOff = JSON.parse(
    executeCommand({
      command: "reduce-pr-verdicts",
      workspaceDir: dir,
      payload: {
        headSha: SHA_A,
        ctxResult: "success",
        stage: "all",
        runCodeReview: true,
        runSecurityReview: true,
        runSpecVerify: false,
        specEnabled: false,
        specSkip: true,
        partitionSummaryFile: path.join(dir, "nonexistent-summary.json"),
        partitionSummary: compactSummary,
        isSameRepo: true,
        degradation: { isSameRepo: true, factoryLanesOff: true },
        codeClaudeDisabled: true,
        securityClaudeDisabled: true,
      },
    }).outputs["result-json"],
  );
  assert.equal(sameRepoOff.pipelineOutcome, "pass");
  assert.equal(sameRepoOff.codeProvenance, "factory-off-deterministic");
  assert.equal(sameRepoOff.securityProvenance, "factory-off-deterministic");

  const forkOff = JSON.parse(
    executeCommand({
      command: "reduce-pr-verdicts",
      workspaceDir: dir,
      payload: {
        headSha: SHA_A,
        ctxResult: "success",
        stage: "all",
        runCodeReview: true,
        runSecurityReview: true,
        runSpecVerify: false,
        specEnabled: false,
        specSkip: true,
        partitionSummaryFile: path.join(dir, "nonexistent-summary.json"),
        partitionSummary: compactSummary,
        isSameRepo: false,
        degradation: { isSameRepo: false, factoryLanesOff: true },
        codeClaudeDisabled: true,
        securityClaudeDisabled: true,
      },
    }).outputs["result-json"],
  );
  assert.equal(forkOff.pipelineOutcome, "fail");
  assert.equal(forkOff.shouldSetFailed, true);

  const codexClean = JSON.parse(
    executeCommand({
      command: "reduce-pr-verdicts",
      workspaceDir: dir,
      payload: {
        headSha: SHA_A,
        ctxResult: "success",
        stage: "all",
        runCodeReview: true,
        runSecurityReview: false,
        runSpecVerify: false,
        specEnabled: false,
        specSkip: true,
        partitionSummaryFile: path.join(dir, "nonexistent-summary.json"),
        partitionSummary: compactSummary,
        isSameRepo: true,
        degradation: {
          isSameRepo: true,
          factoryLanesOff: false,
          codeProviderDisabled: true,
        },
        codeClaudeDisabled: true,
        comments: [
          {
            id: 701,
            user: {
              id: CODEX_BOT_USER_ID,
              login: CODEX_BOT_USER_LOGIN,
              type: "Bot",
            },
            body: `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${SHA_A}","has_any_findings":false,"has_unresolved_findings":false,"status":"completed"},"security_review":null} -->`,
          },
        ],
      },
    }).outputs["result-json"],
  );
  assert.equal(codexClean.pipelineOutcome, "pass");
  assert.equal(codexClean.codeVerdict, "pass");
  assert.equal(codexClean.codeProvenance, "codex-fallback");

  const codexFindings = JSON.parse(
    executeCommand({
      command: "reduce-pr-verdicts",
      workspaceDir: dir,
      payload: {
        headSha: SHA_A,
        ctxResult: "success",
        stage: "all",
        runCodeReview: true,
        runSecurityReview: false,
        runSpecVerify: false,
        specEnabled: false,
        specSkip: true,
        partitionSummaryFile: path.join(dir, "nonexistent-summary.json"),
        partitionSummary: compactSummary,
        isSameRepo: true,
        degradation: {
          isSameRepo: true,
          factoryLanesOff: false,
          codeProviderDisabled: true,
        },
        codeClaudeDisabled: true,
        comments: [
          {
            id: 702,
            user: {
              id: CODEX_BOT_USER_ID,
              login: CODEX_BOT_USER_LOGIN,
              type: "Bot",
            },
            body: `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${SHA_A}","has_any_findings":true,"has_unresolved_findings":true,"status":"completed"},"security_review":null} -->`,
          },
        ],
      },
    }).outputs["result-json"],
  );
  assert.equal(codexFindings.pipelineOutcome, "fail");
  assert.equal(codexFindings.shouldSetFailed, true);
});

test("actions overriding UV_CACHE_DIR disable setup-uv post-job cache", () => {
  for (const rel of [
    ".github/actions/check-jsonschema/action.yml",
    ".github/actions/check-static-analysis/action.yml",
  ]) {
    const doc = parseWorkflow(
      fs.readFileSync(path.join(REPO_ROOT, rel), "utf8"),
    );
    const uvSteps = (doc.runs?.steps ?? []).filter((step) =>
      String(step.uses ?? "").startsWith("astral-sh/setup-uv@"),
    );
    assert.equal(uvSteps.length, 1, `${rel} should declare one setup-uv step`);
    assert.equal(
      uvSteps[0].with?.["enable-cache"],
      false,
      `${rel} must set enable-cache: false when overriding UV_CACHE_DIR`,
    );
  }
});
