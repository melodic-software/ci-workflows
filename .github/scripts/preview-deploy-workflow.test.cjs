"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluate } = require("./actions-expression.cjs");
const { buildMockWorkersFetch } = require("./preview-deploy-test-helpers.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

test("release-deploy-preview.yml enforces de-vendored contract, least-privilege permissions, <= 7 inputs, and fail-soft gate", () => {
  const rawYaml = fs.readFileSync(
    path.join(REPO_ROOT, ".github/workflows/release-deploy-preview.yml"),
    "utf8",
  );
  assert.equal(rawYaml.includes("CLOUDFLARE_"), false);
  const wf = parseWorkflow(rawYaml);
  assert.deepEqual(wf.permissions, {});
  assert.ok(Object.keys(wf.on.workflow_call.inputs).length <= 7);
  assert.equal(wf.on.workflow_call.inputs.lifecycle.default, "ephemeral");
  assert.equal(wf.on.workflow_call.inputs.lifecycle.type, "string");
  assert.ok(wf.on.workflow_call.outputs.lifecycle);
  assert.deepEqual(
    Object.keys(wf.on.workflow_call.secrets).sort((a, b) => a.localeCompare(b)),
    ["PREVIEW_DEPLOY_ACCOUNT_ID", "PREVIEW_DEPLOY_TOKEN"],
  );
  assert.deepEqual(wf.jobs["deploy-preview"].permissions, { contents: "read" });
  assert.match(wf.jobs["deploy-preview"].concurrency.group, /preview-deploy-persistent-/u);
  assert.equal(wf.jobs["deploy-preview"].concurrency["cancel-in-progress"], false);
  const deployStep = wf.jobs["deploy-preview"].steps.find((s) => s.id === "deploy");
  assert.match(deployStep.if, /steps\.prepare\.outputs\.should-deploy == 'true'/u);
  assert.match(
    wf.jobs["deploy-preview"].outputs.outcome,
    /steps\.prepare\.outputs\.outcome == 'skipped-unconfigured'/u,
  );
  assert.equal(
    wf.jobs["deploy-preview"].outputs.outcome.includes("|| steps.prepare.outputs.outcome ||"),
    false,
  );
  const downloadStep = wf.jobs["deploy-preview"].steps.find((s) =>
    String(s.uses ?? "").startsWith("actions/download-artifact@"),
  );
  assert.match(downloadStep.with.path, /runner\.temp/u);
});

test("two projects in one run upload separate result archives and return their exact names", () => {
  const read = (file) => parseWorkflow(fs.readFileSync(path.join(REPO_ROOT, file), "utf8"));
  const job = read(".github/workflows/release-deploy-preview.yml").jobs["deploy-preview"];
  const action = read(".github/actions/run-preview-deploy/action.yml");
  const upload = job.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
  const namesFor = (project) => {
    const github = { run_id: "555", run_attempt: "1" };
    const outputs = {
      provider: "cloudflare-workers-assets",
      outcome: "deployed",
      "document-name": `preview-${project}.demo-n42`,
    };
    const resultName = evaluate(action.outputs["result-artifact-name"].value, {
      github,
      steps: { run: { outputs } },
    });
    const contexts = {
      github,
      steps: { deploy: { outputs: { ...outputs, "result-artifact-name": resultName } } },
    };
    const name = evaluate(upload.with.name, contexts);
    assert.ok(name);
    assert.equal(evaluate(job.outputs["artifact-name"], contexts), name);
    return name;
  };
  assert.notEqual(namesFor("docs"), namesFor("site"));
});

test("run-preview-deploy skips cleanly as skipped-unconfigured when preview secrets are absent", async () => {
  const { runPreviewDeployOperation } = await import(
    pathToFileURL(path.join(REPO_ROOT, ".github/actions/run-preview-deploy/dispatch.mjs")).href
  );
  const tmpDir = makeTemporaryDirectory("preview-skip-");
  const outFile = path.join(tmpDir, "github-output.txt");
  const sumFile = path.join(tmpDir, "summary.md");
  fs.writeFileSync(outFile, "");
  fs.writeFileSync(sumFile, "");

  const { outputs } = await runPreviewDeployOperation({
    env: {
      PREVIEW_OPERATION: "prepare",
      PREVIEW_BUILD_DIR: "dist",
      PREVIEW_TARGET_NUMBER: "42",
      PREVIEW_COMMIT_SHA: "a".repeat(40),
      PREVIEW_REPO_VISIBILITY: "public",
      GITHUB_REPOSITORY: "acme/demo-app",
      GITHUB_OUTPUT: outFile,
      GITHUB_STEP_SUMMARY: sumFile,
    },
  });

  assert.equal(outputs["should-deploy"], "false");
  assert.equal(outputs.outcome, "skipped-unconfigured");
  assert.equal(outputs["project-name"], "melodic-previews-public");
  assert.match(outputs["preview-alias"], /^demo-app-n42-[0-9a-f]{8}$/u);
  assert.match(outputs.reason, /PREVIEW_DEPLOY_TOKEN/u);
  assert.match(fs.readFileSync(sumFile, "utf8"), /skipped-unconfigured/u);
});

test("run-preview-deploy deploys static assets via Workers Static Assets Direct Upload, skips symlinks/dotfiles, passes _redirects in config, writes preview-result.json, and puts the preview document in the step summary", async () => {
  const { runPreviewDeployOperation } = await import(
    pathToFileURL(path.join(REPO_ROOT, ".github/actions/run-preview-deploy/dispatch.mjs")).href
  );
  const workspaceDir = makeTemporaryDirectory("preview-site-");
  const distDir = path.join(workspaceDir, "dist");
  const artifactDir = path.join(workspaceDir, "out");
  const summaryFile = path.join(workspaceDir, "summary.md");
  fs.mkdirSync(distDir, { recursive: true });
  fs.mkdirSync(path.join(distDir, ".git"), { recursive: true });
  fs.writeFileSync(path.join(distDir, ".git", "config"), "[core]\n");
  fs.writeFileSync(path.join(distDir, ".env.local"), "SECRET=1\n");
  fs.writeFileSync(path.join(distDir, "_redirects"), "/docs/* /guide/:splat 301\n");
  fs.writeFileSync(
    path.join(distDir, "index.html"),
    "<h1>Hello Workers Preview</h1><p>Edit .env.local</p><script>const x = this.internal; const cfg = { accessKeyId: env.K };</script>\n",
  );
  fs.symlinkSync("/etc/hosts", path.join(distDir, "escape-link"));

  const sha = "b".repeat(40);
  const prepared = await runPreviewDeployOperation({
    env: {
      PREVIEW_OPERATION: "prepare",
      PREVIEW_BUILD_DIR: "dist",
      PREVIEW_TARGET_NUMBER: "42",
      PREVIEW_COMMIT_SHA: sha,
      PREVIEW_REPO_VISIBILITY: "public",
      GITHUB_REPOSITORY: "acme/demo-app",
      PREVIEW_DEPLOY_TOKEN: "preview-test-token",
      PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
    },
  });
  const expectedAlias = prepared.outputs["preview-alias"];
  assert.match(expectedAlias, /^demo-app-n42-[0-9a-f]{8}$/u);

  const calls = [];
  const cfFetch = buildMockWorkersFetch({
    calls,
    projectName: "melodic-previews-public",
    expectedAlias,
    expectedSha: sha,
    bucketsMode: "upload",
    expectRedirects: true,
  });

  const deployed = await runPreviewDeployOperation({
    env: {
      PREVIEW_OPERATION: "deploy",
      PREVIEW_BUILD_DIR: "dist",
      PREVIEW_ALIAS: expectedAlias,
      PREVIEW_TARGET_NUMBER: "42",
      PREVIEW_COMMIT_SHA: sha,
      PREVIEW_REPO_VISIBILITY: "public",
      GITHUB_REPOSITORY: "acme/demo-app",
      WORKSPACE_DIR: workspaceDir,
      PREVIEW_ARTIFACT_DIR: artifactDir,
      GITHUB_STEP_SUMMARY: summaryFile,
      PREVIEW_DEPLOY_TOKEN: "preview-test-token",
      PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
    },
    fetchImpl: cfFetch,
  });

  const expectedUrl = `https://${expectedAlias}-melodic-previews-public.melodicacct.workers.dev/`;
  assert.equal(deployed.outputs.outcome, "deployed");
  assert.equal(deployed.outputs.lifecycle, "ephemeral");
  assert.equal(deployed.outputs["preview-url"], expectedUrl);
  assert.equal(
    deployed.outputs["document-name"],
    `preview-melodic-previews-public.${expectedAlias}`,
  );
  assert.equal(
    deployed.outputs.marker,
    `<!-- automation-preview:v1 provider=cloudflare-workers-assets url=${expectedUrl} sha=${sha} lifecycle=ephemeral -->`,
  );
  const resultJson = JSON.parse(
    fs.readFileSync(path.join(artifactDir, "preview-result.json"), "utf8"),
  );
  assert.equal(resultJson.outcome, "deployed");
  assert.equal(resultJson.lifecycle, "ephemeral");
  assert.equal(resultJson.deployment_id, "ver-uuid-777");
  assert.equal(resultJson.target_number, 42);
  assert.equal(calls.length, 4);

  const summary = fs.readFileSync(summaryFile, "utf8");
  assert.ok(summary.includes(deployed.outputs.marker));
  assert.ok(summary.includes(`[${expectedUrl}](${expectedUrl})`));
});

test("run-preview-deploy blocks _worker.js, archives, NUL-padded secrets, and machine/private-domain leaks before any upload", async () => {
  const { runPreviewDeployOperation } = await import(
    pathToFileURL(path.join(REPO_ROOT, ".github/actions/run-preview-deploy/dispatch.mjs")).href
  );
  const sha = "c".repeat(40);
  const workspaceDir = makeTemporaryDirectory("preview-scan-");
  const credDir = path.join(workspaceDir, "cred-dist");
  const machineDir = path.join(workspaceDir, "machine-dist");
  const workerDir = path.join(workspaceDir, "worker-dist");
  const archiveDir = path.join(workspaceDir, "archive-dist");
  const entityDir = path.join(workspaceDir, "entity-dist");
  const attrDir = path.join(workspaceDir, "attr-dist");
  const controlOnlyDir = path.join(workspaceDir, "control-only-dist");
  const oddBomDir = path.join(workspaceDir, "odd-bom-dist");
  fs.mkdirSync(credDir, { recursive: true });
  fs.mkdirSync(machineDir, { recursive: true });
  fs.mkdirSync(workerDir, { recursive: true });
  fs.mkdirSync(archiveDir, { recursive: true });
  fs.mkdirSync(entityDir, { recursive: true });
  fs.mkdirSync(attrDir, { recursive: true });
  fs.mkdirSync(controlOnlyDir, { recursive: true });
  fs.mkdirSync(oddBomDir, { recursive: true });
  const fakeTok = ["ghp_", "a".repeat(36)].join("");
  fs.writeFileSync(
    path.join(credDir, "blob.dat"),
    Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(fakeTok)]),
  );
  fs.writeFileSync(path.join(machineDir, "index.html"), "<p>https://nas.local/api</p>");
  fs.writeFileSync(path.join(workerDir, "_worker.js"), "export default { fetch() {} };");
  fs.writeFileSync(path.join(archiveDir, "bundle.zip"), "PK\x03\x04");
  fs.writeFileSync(
    path.join(entityDir, "index.html"),
    `foo&#10;gh<span>p_</span>${"a".repeat(36)}`,
  );
  fs.writeFileSync(
    path.join(attrDir, "index.html"),
    '<div data-props="{&quot;password&quot;:&quot;hunter2hunter2&quot;}"></div>',
  );
  fs.writeFileSync(path.join(controlOnlyDir, "_redirects"), "/docs/* /guide/:splat 301\n");
  fs.writeFileSync(path.join(oddBomDir, "weird.bin"), Buffer.from([0xfe, 0xff, 0x00, 0x41, 0x00]));
  fs.writeFileSync(path.join(oddBomDir, "index.html"), "<h1>Safe</h1>");

  let apiCalled = false;
  const neverFetch = async () => {
    apiCalled = true;
    return new Response("unexpected", { status: 500 });
  };

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "deploy",
          PREVIEW_BUILD_DIR: "cred-dist",
          PREVIEW_COMMIT_SHA: sha,
          PREVIEW_REPO_VISIBILITY: "private",
          GITHUB_REPOSITORY: "acme/priv-app",
          WORKSPACE_DIR: workspaceDir,
          PREVIEW_DEPLOY_TOKEN: "preview-test-token",
          PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
        },
        fetchImpl: neverFetch,
      }),
    /blocked by content scan at line 1: detected GitHub token/u,
  );

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "deploy",
          PREVIEW_BUILD_DIR: "machine-dist",
          PREVIEW_COMMIT_SHA: sha,
          PREVIEW_REPO_VISIBILITY: "",
          GITHUB_REPOSITORY: "acme/unknown-app",
          WORKSPACE_DIR: workspaceDir,
          PREVIEW_DEPLOY_TOKEN: "preview-test-token",
          PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
        },
        fetchImpl: neverFetch,
      }),
    /blocked by public content scan at line 1: detected private domain/u,
  );

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "deploy",
          PREVIEW_BUILD_DIR: "worker-dist",
          PREVIEW_COMMIT_SHA: sha,
          PREVIEW_REPO_VISIBILITY: "private",
          GITHUB_REPOSITORY: "acme/priv-app",
          WORKSPACE_DIR: workspaceDir,
          PREVIEW_DEPLOY_TOKEN: "preview-test-token",
          PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
        },
        fetchImpl: neverFetch,
      }),
    /_worker\.js is not supported/u,
  );

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "deploy",
          PREVIEW_BUILD_DIR: "archive-dist",
          PREVIEW_COMMIT_SHA: sha,
          PREVIEW_REPO_VISIBILITY: "private",
          GITHUB_REPOSITORY: "acme/priv-app",
          WORKSPACE_DIR: workspaceDir,
          PREVIEW_DEPLOY_TOKEN: "preview-test-token",
          PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
        },
        fetchImpl: neverFetch,
      }),
    /archive format "\.zip" is not permitted/u,
  );

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "deploy",
          PREVIEW_BUILD_DIR: "entity-dist",
          PREVIEW_COMMIT_SHA: sha,
          PREVIEW_REPO_VISIBILITY: "public",
          GITHUB_REPOSITORY: "acme/pub-app",
          WORKSPACE_DIR: workspaceDir,
          PREVIEW_DEPLOY_TOKEN: "preview-test-token",
          PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
        },
        fetchImpl: neverFetch,
      }),
    /blocked by content scan at line 2: detected GitHub token/u,
  );

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "deploy",
          PREVIEW_BUILD_DIR: "attr-dist",
          PREVIEW_COMMIT_SHA: sha,
          PREVIEW_REPO_VISIBILITY: "private",
          GITHUB_REPOSITORY: "acme/priv-app",
          WORKSPACE_DIR: workspaceDir,
          PREVIEW_DEPLOY_TOKEN: "preview-test-token",
          PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
        },
        fetchImpl: neverFetch,
      }),
    /blocked by content scan at line 1: detected password or secret assignment/u,
  );

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "deploy",
          PREVIEW_PROJECT_NAME: "melodic-previews-public",
          PREVIEW_BUILD_DIR: "odd-bom-dist",
          PREVIEW_COMMIT_SHA: sha,
          PREVIEW_REPO_VISIBILITY: "private",
          GITHUB_REPOSITORY: "acme/priv-app",
          WORKSPACE_DIR: workspaceDir,
          PREVIEW_DEPLOY_TOKEN: "preview-test-token",
          PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
        },
        fetchImpl: neverFetch,
      }),
    /Refusing to deploy private repository preview to public Worker/u,
  );

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "deploy",
          PREVIEW_BUILD_DIR: "control-only-dist",
          PREVIEW_COMMIT_SHA: sha,
          PREVIEW_REPO_VISIBILITY: "private",
          GITHUB_REPOSITORY: "acme/priv-app",
          WORKSPACE_DIR: workspaceDir,
          PREVIEW_DEPLOY_TOKEN: "preview-test-token",
          PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
        },
        fetchImpl: neverFetch,
      }),
    /no uploadable static assets after excluding control files/u,
  );
  assert.equal(apiCalled, false);

  const oddBomCalls = [];
  const oddPrep = await runPreviewDeployOperation({
    env: {
      PREVIEW_OPERATION: "prepare",
      PREVIEW_BUILD_DIR: "odd-bom-dist",
      PREVIEW_COMMIT_SHA: sha,
      PREVIEW_REPO_VISIBILITY: "private",
      GITHUB_REPOSITORY: "acme/priv-app",
      PREVIEW_DEPLOY_TOKEN: "preview-test-token",
      PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
    },
  });
  const oddRes = await runPreviewDeployOperation({
    env: {
      PREVIEW_OPERATION: "deploy",
      PREVIEW_BUILD_DIR: "odd-bom-dist",
      PREVIEW_ALIAS: oddPrep.outputs["preview-alias"],
      PREVIEW_COMMIT_SHA: sha,
      PREVIEW_REPO_VISIBILITY: "private",
      GITHUB_REPOSITORY: "acme/priv-app",
      WORKSPACE_DIR: workspaceDir,
      PREVIEW_ARTIFACT_DIR: path.join(workspaceDir, "odd-out"),
      PREVIEW_DEPLOY_TOKEN: "preview-test-token",
      PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
    },
    fetchImpl: buildMockWorkersFetch({
      calls: oddBomCalls,
      projectName: "melodic-previews-private",
      expectedAlias: oddPrep.outputs["preview-alias"],
      expectedSha: sha,
      bucketsMode: "empty",
    }),
  });
  assert.equal(oddRes.outputs.outcome, "deployed");
});

test("run-preview-deploy skips bucket upload on empty buckets, supports PREVIEW_ARTIFACT_EXTRACT_DIR, and rejects symlinks", async () => {
  const { runPreviewDeployOperation } = await import(
    pathToFileURL(path.join(REPO_ROOT, ".github/actions/run-preview-deploy/dispatch.mjs")).href
  );
  const sha = "d".repeat(40);
  const runnerTemp = makeTemporaryDirectory("preview-runner-temp-");
  const extractDir = path.join(runnerTemp, "preview-artifact");
  const outDir = path.join(runnerTemp, "preview-result");
  fs.mkdirSync(extractDir, { recursive: true });
  fs.writeFileSync(path.join(extractDir, "index.html"), "<h1>Cached Artifact</h1>");

  const prepPriv = await runPreviewDeployOperation({
    env: {
      PREVIEW_OPERATION: "prepare",
      PREVIEW_BUILD_DIR: "dist",
      PREVIEW_COMMIT_SHA: sha,
      PREVIEW_REPO_VISIBILITY: "private",
      GITHUB_REPOSITORY: "acme/priv-app",
      PREVIEW_DEPLOY_TOKEN: "preview-test-token",
      PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
    },
  });
  const privAlias = prepPriv.outputs["preview-alias"];

  const calls = [];
  const cachedRes = await runPreviewDeployOperation({
    env: {
      PREVIEW_OPERATION: "deploy",
      PREVIEW_BUILD_DIR: "dist",
      PREVIEW_ALIAS: privAlias,
      PREVIEW_COMMIT_SHA: sha,
      PREVIEW_REPO_VISIBILITY: "private",
      GITHUB_REPOSITORY: "acme/priv-app",
      RUNNER_TEMP: runnerTemp,
      PREVIEW_ARTIFACT_EXTRACT_DIR: extractDir,
      PREVIEW_ARTIFACT_DIR: outDir,
      PREVIEW_DEPLOY_TOKEN: "preview-test-token",
      PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
    },
    fetchImpl: buildMockWorkersFetch({
      calls,
      projectName: "melodic-previews-private",
      expectedAlias: privAlias,
      expectedSha: sha,
      bucketsMode: "empty",
    }),
  });
  assert.equal(cachedRes.outputs.outcome, "deployed");
  assert.equal(calls.length, 3);

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "prepare",
          PREVIEW_BUILD_DIR: "dist",
          PREVIEW_COMMIT_SHA: sha,
          OPTIONS_JSON: JSON.stringify({ "artifact-name": "../bad name!" }),
        },
      }),
    /Invalid options-json artifact-name/u,
  );

  const outsideDir = makeTemporaryDirectory("preview-outside-");
  fs.mkdirSync(path.join(outsideDir, "dist"), { recursive: true });
  fs.writeFileSync(path.join(outsideDir, "dist", "secret.txt"), "nope");
  const workspaceDir = makeTemporaryDirectory("preview-ws-");
  fs.symlinkSync(outsideDir, path.join(workspaceDir, "site"));

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "deploy",
          PREVIEW_BUILD_DIR: "site/dist",
          PREVIEW_COMMIT_SHA: sha,
          WORKSPACE_DIR: workspaceDir,
          PREVIEW_DEPLOY_TOKEN: "preview-test-token",
          PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
        },
      }),
    /must not traverse symlinks/u,
  );
});

test("run-preview-deploy attaches /v1/* intake relay on shared pool, supports private opt-in, and rejects relay on public pool", async () => {
  const { runPreviewDeployOperation } = await import(
    pathToFileURL(path.join(REPO_ROOT, ".github/actions/run-preview-deploy/dispatch.mjs")).href
  );
  const sha = "e".repeat(40);
  const workspaceDir = makeTemporaryDirectory("preview-relay-");
  const distDir = path.join(workspaceDir, "dist");
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, "index.html"), "<h1>Shared Preview</h1>");

  const expectedRelay = {
    bindingName: "INTAKE",
    serviceName: "melodic-intake",
    assetsBindingName: "ASSETS",
    moduleName: "preview-relay-worker.mjs",
    compatibilityDate: "2026-12-01",
    runWorkerFirstPaths: ["/v1/*"],
  };

  const sharedPrep = await runPreviewDeployOperation({
    env: {
      PREVIEW_OPERATION: "prepare",
      PREVIEW_PROJECT_NAME: "melodic-previews-shared",
      PREVIEW_BUILD_DIR: "dist",
      PREVIEW_TARGET_NUMBER: "7",
      PREVIEW_COMMIT_SHA: sha,
      PREVIEW_REPO_VISIBILITY: "private",
      GITHUB_REPOSITORY: "acme/studio",
      PREVIEW_DEPLOY_TOKEN: "preview-test-token",
      PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
    },
  });

  const sharedCalls = [];
  const sharedRes = await runPreviewDeployOperation({
    env: {
      PREVIEW_OPERATION: "deploy",
      PREVIEW_PROJECT_NAME: "melodic-previews-shared",
      PREVIEW_ALIAS: sharedPrep.outputs["preview-alias"],
      PREVIEW_BUILD_DIR: "dist",
      PREVIEW_TARGET_NUMBER: "7",
      PREVIEW_COMMIT_SHA: sha,
      PREVIEW_REPO_VISIBILITY: "private",
      GITHUB_REPOSITORY: "acme/studio",
      WORKSPACE_DIR: workspaceDir,
      PREVIEW_ARTIFACT_DIR: path.join(workspaceDir, "shared-out"),
      PREVIEW_DEPLOY_TOKEN: "preview-test-token",
      PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
    },
    fetchImpl: buildMockWorkersFetch({
      calls: sharedCalls,
      projectName: "melodic-previews-shared",
      expectedAlias: sharedPrep.outputs["preview-alias"],
      expectedSha: sha,
      bucketsMode: "empty",
      expectedIntakeRelay: expectedRelay,
    }),
  });
  assert.equal(sharedRes.outputs.outcome, "deployed");
  assert.equal(sharedCalls.length, 3);

  const privateCalls = [];
  const privatePrep = await runPreviewDeployOperation({
    env: {
      PREVIEW_OPERATION: "prepare",
      PREVIEW_PROJECT_NAME: "melodic-previews-private",
      PREVIEW_BUILD_DIR: "dist",
      PREVIEW_COMMIT_SHA: sha,
      PREVIEW_REPO_VISIBILITY: "private",
      GITHUB_REPOSITORY: "acme/studio",
      OPTIONS_JSON: JSON.stringify({ "intake-service": "melodic-intake" }),
      PREVIEW_DEPLOY_TOKEN: "preview-test-token",
      PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
    },
  });
  const privateRes = await runPreviewDeployOperation({
    env: {
      PREVIEW_OPERATION: "deploy",
      PREVIEW_PROJECT_NAME: "melodic-previews-private",
      PREVIEW_ALIAS: privatePrep.outputs["preview-alias"],
      PREVIEW_BUILD_DIR: "dist",
      PREVIEW_COMMIT_SHA: sha,
      PREVIEW_REPO_VISIBILITY: "private",
      GITHUB_REPOSITORY: "acme/studio",
      OPTIONS_JSON: JSON.stringify({ "intake-service": "melodic-intake" }),
      WORKSPACE_DIR: workspaceDir,
      PREVIEW_ARTIFACT_DIR: path.join(workspaceDir, "private-out"),
      PREVIEW_DEPLOY_TOKEN: "preview-test-token",
      PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
    },
    fetchImpl: buildMockWorkersFetch({
      calls: privateCalls,
      projectName: "melodic-previews-private",
      expectedAlias: privatePrep.outputs["preview-alias"],
      expectedSha: sha,
      bucketsMode: "empty",
      expectedIntakeRelay: expectedRelay,
    }),
  });
  assert.equal(privateRes.outputs.outcome, "deployed");

  let publicApiCalled = false;
  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "deploy",
          PREVIEW_PROJECT_NAME: "melodic-previews-public",
          PREVIEW_BUILD_DIR: "dist",
          PREVIEW_COMMIT_SHA: sha,
          PREVIEW_REPO_VISIBILITY: "public",
          GITHUB_REPOSITORY: "acme/demo-app",
          OPTIONS_JSON: JSON.stringify({ "intake-relay": true }),
          WORKSPACE_DIR: workspaceDir,
          PREVIEW_DEPLOY_TOKEN: "preview-test-token",
          PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
        },
        fetchImpl: async () => {
          publicApiCalled = true;
          return new Response("unexpected", { status: 500 });
        },
      }),
    /only permitted on Access-protected preview pools/u,
  );
  assert.equal(publicApiCalled, false);
});
