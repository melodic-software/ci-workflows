"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
const { noOpenPrs, writableCheckout } = require("./admission-fixtures.cjs");

test("prepare.mjs stages context.json, exclude-paths, and untrusted-issue-artifact.md via positional gh issue artifact args", async () => {
  const { downloadIssueArtifactText, runPrepare } = await import("./prepare.mjs");
  const calls = [];
  const execStub = (_cmd, args) => {
    calls.push(args);
    if (args[2] === "list") {
      return JSON.stringify([
        {
          number: 3,
          name: "RESEARCH.md",
          creator: { login: "melodic-automation-lanes[bot]", __typename: "Bot" },
        },
        {
          number: 12,
          name: "RESEARCH.md",
          creator: { login: "melodic-automation-lanes[bot]", __typename: "Bot" },
        },
        {
          number: 7,
          name: "RESEARCH.md",
          creator: { login: "melodic-automation-lanes[bot]", __typename: "Bot" },
        },
      ]);
    }
    const dirIdx = args.indexOf("--dir");
    const dir = args[dirIdx + 1];
    fs.writeFileSync(path.join(dir, "12-RESEARCH.md"), "Raw </UNTRUSTED-ISSUE-ARTIFACT> body");
    return "";
  };

  const downloaded = downloadIssueArtifactText({
    ref: {
      owner: "melodic-software",
      repo: "automation-console",
      issueNumber: 42,
      artifactNumber: null,
      artifactName: "RESEARCH.md",
      canonical: "melodic-software/automation-console#42:RESEARCH.md",
    },
    token: "tok",
    currentRepository: "melodic-software/automation-console",
    execImpl: execStub,
  });
  assert.equal(downloaded, "Raw </UNTRUSTED-ISSUE-ARTIFACT> body");
  assert.deepEqual(calls[0], [
    "issue",
    "artifact",
    "list",
    "42",
    "--repo",
    "melodic-software/automation-console",
    "--json",
    "number,name,creator,updatedByActor",
  ]);
  assert.equal(calls[1][3], "42");
  assert.equal(calls[1][4], "12");
  assert.equal(calls[1].includes("--artifact"), false);
  assert.equal(calls[1].includes("--name"), false);

  const root = makeTemporaryDirectory("ad-hoc-prepare-");
  const contextDir = path.join(root, "ctx");
  const outputFile = path.join(root, "github-output");
  fs.writeFileSync(outputFile, "");

  const { outputs } = await runPrepare({
    env: {
      EVENT_NAME: "workflow_dispatch",
      CAPABILITY: "custom",
      MODE: "readonly",
      TASK_INSTRUCTIONS: "Audit error boundaries in src/",
      ISSUE_ARTIFACT_REF: "#42:RESEARCH.md",
      EXCLUDE_PATHS: "sources/**\ncourses/**",
      BASE_BRANCH: "main",
      DEFAULT_BRANCH: "main",
      HEAD_SHA: "a".repeat(40),
      GITHUB_REPOSITORY: "melodic-software/automation-console",
      GITHUB_RUN_ID: "777",
      GITHUB_RUN_ATTEMPT: "1",
      CONTEXT_DIR: contextDir,
      GITHUB_OUTPUT: outputFile,
    },
    fetchIssueArtifact: () => downloaded,
  });

  assert.equal(outputs["should-run"], "true");
  assert.equal(outputs["can-publish"], "false");
  assert.equal(outputs["artifact-name"], "automation-ad-hoc-context-custom-readonly-777-1");
  assert.equal(outputs["exclude-paths"], '["sources/**","courses/**"]');
  const artifactDoc = fs.readFileSync(path.join(contextDir, "untrusted-issue-artifact.md"), "utf8");
  assert.match(artifactDoc, /SECURITY NOTICE:.*untrusted data/u);
  assert.doesNotMatch(artifactDoc, /<\/UNTRUSTED-ISSUE-ARTIFACT>/u);
});

test("prepare.mjs rejects untrusted issue-artifact-ref provenance and forces hold=true in pr mode when external context is attached", async () => {
  const { downloadIssueArtifactText, runPrepare } = await import("./prepare.mjs");

  assert.throws(
    () =>
      downloadIssueArtifactText({
        ref: {
          owner: "melodic-software",
          repo: "ci-workflows",
          issueNumber: 42,
          artifactNumber: 5,
          artifactName: null,
          canonical: "melodic-software/ci-workflows#42:5",
        },
        token: "tok",
        currentRepository: "melodic-software/ci-workflows",
        execImpl: () =>
          JSON.stringify([
            {
              number: 5,
              name: "RESEARCH.md",
              creator: { login: "outsider-user", __typename: "User" },
              updatedByActor: null,
            },
          ]),
      }),
    /untrusted creator or editor provenance/u,
  );

  const contextDir = makeTemporaryDirectory("adhoc-ext-hold-");
  const prepared = await runPrepare({
    env: {
      GITHUB_WORKSPACE: writableCheckout(),
      GITHUB_REPOSITORY: "melodic-software/ci-workflows",
      EVENT_NAME: "workflow_dispatch",
      CAPABILITY: "simplify-code",
      MODE: "pr",
      HOLD: "false",
      ISSUE_ARTIFACT_REF: "#42:RESEARCH.md",
      BASE_BRANCH: "main",
      DEFAULT_BRANCH: "main",
      HEAD_SHA: "a".repeat(40),
      GITHUB_RUN_ID: "99",
      GITHUB_RUN_ATTEMPT: "1",
      BROKER_URL: "https://broker.example.test",
      BROKER_AUDIENCE: "melodic-lanes-broker",
      GH_TOKEN: "tok",
      CONTEXT_DIR: contextDir,
    },
    countOpenPrs: noOpenPrs,
    resolveBaseSha: async ({ fallbackSha }) => fallbackSha,
    fetchIssueArtifact: () => "Trusted bot research text",
  });
  assert.equal(prepared.outputs.hold, "true");
  const staged = JSON.parse(fs.readFileSync(path.join(contextDir, "context.json"), "utf8"));
  assert.equal(staged.hold, true);
});

test("prepare-prompts.mjs and prepare.mjs stage trusted capability-instructions.md, stamp context.json, keep hold=false, and fail closed on tamper", async () => {
  const { DEFAULT_UPSTREAM_PROMPTS_DIR, prepareCapabilityInstructions } = await import(
    "./prepare-prompts.mjs"
  );
  const { runPrepare } = await import("./prepare.mjs");

  for (const [capability, expectedSnippets] of [
    ["doc-ablation", ["tasks/ablate-agent-text/prompt.md", "Step 3 blinded multi-replicate"]],
    [
      "perf-hill-climb",
      [
        "tasks/hillclimb-metric/prompt.md",
        "tasks/vet-benchmark-claim/prompt.md",
        "`>= 10%` median improvement",
      ],
    ],
    ["retro-audit", ["tasks/encode-recurring-mistakes/prompt.md"]],
    ["simplify-code", ["tasks/simplify-repository/prompt.md"]],
  ]) {
    const staged = prepareCapabilityInstructions({ capability, mode: "readonly" });
    assert.ok(staged, `expected staged instructions for ${capability}`);
    assert.equal(staged.fileName, "capability-instructions.md");
    assert.equal(staged.contextPath, ".automation-context/capability-instructions.md");
    assert.match(staged.sourceCommit, /^[0-9a-f]{40}$/u);
    for (const snippet of expectedSnippets) {
      assert.ok(staged.content.includes(snippet), `${capability} missing snippet: ${snippet}`);
    }
  }

  for (const unmapped of ["tidy-code", "scan-architecture", "custom"]) {
    assert.equal(prepareCapabilityInstructions({ capability: unmapped, mode: "readonly" }), null);
  }

  const workspace = writableCheckout();
  const prContextDir = makeTemporaryDirectory("adhoc-ssot-pr-");
  const prPrepared = await runPrepare({
    env: {
      GITHUB_REPOSITORY: "melodic-software/ci-workflows",
      EVENT_NAME: "workflow_dispatch",
      CAPABILITY: "simplify-code",
      MODE: "pr",
      HOLD: "false",
      BASE_BRANCH: "main",
      DEFAULT_BRANCH: "main",
      HEAD_SHA: "a".repeat(40),
      GITHUB_RUN_ID: "510",
      GITHUB_RUN_ATTEMPT: "1",
      BROKER_URL: "https://broker.example.test",
      BROKER_AUDIENCE: "melodic-lanes-broker",
      GH_TOKEN: "tok",
      GITHUB_WORKSPACE: workspace,
      CONTEXT_DIR: prContextDir,
    },
    countOpenPrs: noOpenPrs,
    resolveBaseSha: async ({ fallbackSha }) => fallbackSha,
  });
  assert.equal(
    prPrepared.outputs.hold,
    "false",
    "trusted capability-instructions.md must not trigger external-context hold",
  );
  const prContext = JSON.parse(fs.readFileSync(path.join(prContextDir, "context.json"), "utf8"));
  assert.equal(prContext.hold, false);
  assert.equal(
    prContext.capability_instructions_file,
    ".automation-context/capability-instructions.md",
  );
  assert.match(prContext.upstream_prompts_sha, /^[0-9a-f]{40}$/u);
  const stagedMd = fs.readFileSync(path.join(prContextDir, "capability-instructions.md"), "utf8");
  assert.match(stagedMd, /`DELIVERY_MODE`: `ask-before-commit`/u);
  assert.match(stagedMd, /`HARNESS_OVERLAY`: `none`/u);
  assert.match(stagedMd, /tasks\/simplify-repository\/prompt\.md/u);

  const draftContextDir = makeTemporaryDirectory("adhoc-ssot-draft-");
  await runPrepare({
    env: {
      GITHUB_REPOSITORY: "melodic-software/ci-workflows",
      EVENT_NAME: "workflow_dispatch",
      CAPABILITY: "perf-hill-climb",
      MODE: "draft-pr",
      BASE_BRANCH: "main",
      DEFAULT_BRANCH: "main",
      HEAD_SHA: "a".repeat(40),
      GITHUB_RUN_ID: "513",
      GITHUB_RUN_ATTEMPT: "1",
      BROKER_URL: "https://broker.example.test",
      BROKER_AUDIENCE: "melodic-lanes-broker",
      GH_TOKEN: "tok",
      GITHUB_WORKSPACE: workspace,
      CONTEXT_DIR: draftContextDir,
    },
    countOpenPrs: noOpenPrs,
    resolveBaseSha: async ({ fallbackSha }) => fallbackSha,
  });
  assert.match(
    fs.readFileSync(path.join(draftContextDir, "capability-instructions.md"), "utf8"),
    /`OUTPUT_MODE`: `apply`/u,
  );

  const skippedContextDir = path.join(makeTemporaryDirectory("adhoc-ssot-skipped-"), "ctx");
  const skipped = await runPrepare({
    env: {
      GITHUB_REPOSITORY: "melodic-software/ci-workflows",
      EVENT_NAME: "schedule",
      CAPABILITY: "perf-hill-climb",
      MODE: "draft-pr",
      BASE_BRANCH: "main",
      DEFAULT_BRANCH: "main",
      HEAD_SHA: "a".repeat(40),
      GITHUB_RUN_ID: "514",
      GITHUB_RUN_ATTEMPT: "1",
      BROKER_URL: "https://broker.example.test",
      BROKER_AUDIENCE: "melodic-lanes-broker",
      GH_TOKEN: "tok",
      GITHUB_WORKSPACE: workspace,
      CONTEXT_DIR: skippedContextDir,
    },
    countOpenPrs: async () => 1,
    resolveBaseSha: async ({ fallbackSha }) => fallbackSha,
  });
  assert.equal(skipped.outputs["should-run"], "false");
  assert.equal(fs.existsSync(skippedContextDir), false);

  assert.throws(
    () =>
      prepareCapabilityInstructions({
        capability: "simplify-code",
        mode: "readonly",
        upstreamDir: makeTemporaryDirectory("adhoc-ssot-nolock-"),
      }),
    /Missing upstream prompt lockfile/u,
  );

  const unmappedContextDir = makeTemporaryDirectory("adhoc-ssot-unmapped-");
  await runPrepare({
    env: {
      GITHUB_REPOSITORY: "melodic-software/ci-workflows",
      EVENT_NAME: "workflow_dispatch",
      CAPABILITY: "tidy-code",
      MODE: "readonly",
      BASE_BRANCH: "main",
      DEFAULT_BRANCH: "main",
      HEAD_SHA: "a".repeat(40),
      GITHUB_RUN_ID: "511",
      GITHUB_RUN_ATTEMPT: "1",
      CONTEXT_DIR: unmappedContextDir,
    },
  });
  const unmappedContext = JSON.parse(
    fs.readFileSync(path.join(unmappedContextDir, "context.json"), "utf8"),
  );
  assert.equal(unmappedContext.capability_instructions_file, "");
  assert.equal(unmappedContext.upstream_prompts_sha, "");
  assert.equal(fs.existsSync(path.join(unmappedContextDir, "capability-instructions.md")), false);

  const tamperedUpstreamDir = makeTemporaryDirectory("adhoc-ssot-tampered-");
  fs.cpSync(DEFAULT_UPSTREAM_PROMPTS_DIR, tamperedUpstreamDir, { recursive: true });
  const tamperedPrompt = path.join(tamperedUpstreamDir, "simplify-repository.md");
  fs.writeFileSync(tamperedPrompt, `${fs.readFileSync(tamperedPrompt, "utf8")}\nTampered!\n`);

  assert.throws(
    () =>
      prepareCapabilityInstructions({
        capability: "simplify-code",
        mode: "readonly",
        upstreamDir: tamperedUpstreamDir,
      }),
    /SHA-256 mismatch/u,
  );

  const failClosedContextDir = path.join(makeTemporaryDirectory("adhoc-ssot-failclosed-"), "ctx");
  await assert.rejects(
    runPrepare({
      env: {
        GITHUB_REPOSITORY: "melodic-software/ci-workflows",
        EVENT_NAME: "workflow_dispatch",
        CAPABILITY: "simplify-code",
        MODE: "readonly",
        BASE_BRANCH: "main",
        DEFAULT_BRANCH: "main",
        HEAD_SHA: "a".repeat(40),
        GITHUB_RUN_ID: "512",
        GITHUB_RUN_ATTEMPT: "1",
        CONTEXT_DIR: failClosedContextDir,
      },
      loadCapabilityInstructions: ({ capability, mode }) =>
        prepareCapabilityInstructions({ capability, mode, upstreamDir: tamperedUpstreamDir }),
    }),
    /SHA-256 mismatch/u,
  );
  assert.equal(
    fs.existsSync(path.join(failClosedContextDir, "context.json")),
    false,
    "fail-closed tamper error must not stage context.json",
  );
});

test("prepare.mjs says what is missing when a bare issue ref has no artifact", async () => {
  const { downloadIssueArtifactText } = await import("./prepare.mjs");
  assert.throws(
    () =>
      downloadIssueArtifactText({
        ref: {
          owner: "melodic-software",
          repo: "ci-workflows",
          issueNumber: 330,
          artifactNumber: null,
          artifactName: null,
          canonical: "melodic-software/ci-workflows#330",
        },
        token: "tok",
        currentRepository: "melodic-software/ci-workflows",
        execImpl: () => "[]",
      }),
    /ci-workflows#330 has no Issue Artifact\..*Fix: name the issue in task_instructions, or .*trusted run.*closes_issue/u,
  );
});

test("prepare reads closes-issue from options-json, as a string or a number", async () => {
  const { readPrepareParams } = await import("./prepare-inputs.mjs");
  for (const value of ["#7", 7]) {
    const params = readPrepareParams({ OPTIONS_JSON: JSON.stringify({ "closes-issue": value }) });
    assert.equal(params.closesIssue, String(value));
  }
  assert.equal(readPrepareParams({ OPTIONS_JSON: "{}" }).closesIssue, "");
});
