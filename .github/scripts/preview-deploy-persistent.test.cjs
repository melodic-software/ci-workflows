"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { buildMockWorkersFetch } = require("./preview-deploy-test-helpers.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

test("run-preview-deploy supports persistent 100% production deployments on dedicated Workers", async () => {
  const { runPreviewDeployOperation } = await import(
    pathToFileURL(path.join(REPO_ROOT, ".github/actions/run-preview-deploy/dispatch.mjs")).href
  );
  const workspaceDir = makeTemporaryDirectory("preview-persistent-");
  const distDir = path.join(workspaceDir, "dist");
  const artifactDir = path.join(workspaceDir, "out");
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, "index.html"), "<h1>Persistent Site</h1>\n");

  const sha = "e".repeat(40);
  const prepared = await runPreviewDeployOperation({
    env: {
      PREVIEW_OPERATION: "prepare",
      PREVIEW_LIFECYCLE: "persistent",
      PREVIEW_PROJECT_NAME: "my-docs-worker",
      PREVIEW_BUILD_DIR: "dist",
      PREVIEW_TARGET_NUMBER: "77",
      PREVIEW_COMMIT_SHA: sha,
      PREVIEW_REPO_VISIBILITY: "public",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REPOSITORY: "acme/docs-site",
      PREVIEW_DEPLOY_TOKEN: "preview-test-token",
      PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
    },
  });
  assert.equal(prepared.outputs["should-deploy"], "true");
  assert.equal(prepared.outputs.lifecycle, "persistent");
  assert.equal(prepared.outputs["project-name"], "my-docs-worker");
  assert.equal(prepared.outputs["preview-alias"], "");

  const calls = [];
  const deployed = await runPreviewDeployOperation({
    env: {
      PREVIEW_OPERATION: "deploy",
      PREVIEW_LIFECYCLE: "persistent",
      PREVIEW_PROJECT_NAME: "my-docs-worker",
      PREVIEW_BUILD_DIR: "dist",
      PREVIEW_TARGET_NUMBER: "77",
      PREVIEW_COMMIT_SHA: sha,
      PREVIEW_REPO_VISIBILITY: "public",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REPOSITORY: "acme/docs-site",
      WORKSPACE_DIR: workspaceDir,
      PREVIEW_ARTIFACT_DIR: artifactDir,
      PREVIEW_DEPLOY_TOKEN: "preview-test-token",
      PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
    },
    fetchImpl: buildMockWorkersFetch({
      calls,
      projectName: "my-docs-worker",
      expectedSha: sha,
      bucketsMode: "upload",
      lifecycle: "persistent",
      hasPreview: false,
      deploymentId: "dep-uuid-999",
    }),
  });

  const expectedUrl = "https://my-docs-worker.melodicacct.workers.dev/";
  assert.equal(deployed.outputs.outcome, "deployed");
  assert.equal(deployed.outputs.lifecycle, "persistent");
  assert.equal(deployed.outputs["preview-url"], expectedUrl);
  assert.equal(deployed.outputs["deployment-id"], "dep-uuid-999");
  assert.equal(
    deployed.outputs.marker,
    `<!-- automation-preview:v1 provider=cloudflare-workers-assets url=${expectedUrl} sha=${sha} lifecycle=persistent -->`,
  );
  assert.equal(calls.length, 6);
  assert.ok(calls.some((call) => call.url.endsWith("/workers/scripts/my-docs-worker/subdomain")));
  assert.ok(calls.some((call) => call.url.endsWith("/workers/scripts/my-docs-worker/deployments")));

  const resultJson = JSON.parse(
    fs.readFileSync(path.join(artifactDir, "preview-result.json"), "utf8"),
  );
  assert.equal(resultJson.lifecycle, "persistent");
  assert.equal(resultJson.preview_alias, "");
  assert.equal(resultJson.deployment_id, "dep-uuid-999");

  const createdComments = [];
  await runPreviewDeployOperation({
    env: {
      PREVIEW_OPERATION: "publish",
      GITHUB_REPOSITORY: "acme/docs-site",
      GITHUB_RUN_ID: "777",
      GH_TOKEN: "ghs_test",
      PREVIEW_PROVIDER: "cloudflare-workers-assets",
      PREVIEW_LIFECYCLE: "persistent",
      PREVIEW_PROJECT_NAME: "my-docs-worker",
      PREVIEW_ALIAS: "",
      PREVIEW_COMMIT_SHA: sha,
      PREVIEW_TARGET_NUMBER: "77",
      PREVIEW_URL: expectedUrl,
      PREVIEW_DEPLOYMENT_ID: "dep-uuid-999",
    },
    fetchImpl: async (url, init = {}) => {
      if (init.method === "GET" && url.includes("/issues/77/comments")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (init.method === "POST" && url.endsWith("/issues/77/comments")) {
        createdComments.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ id: 1001 }), { status: 201 });
      }
      return new Response("unexpected", { status: 500 });
    },
  });
  assert.equal(createdComments.length, 1);
  assert.match(
    createdComments[0].body,
    new RegExp(
      `^<!-- automation-preview:v1 provider=cloudflare-workers-assets url=https://my-docs-worker\\.melodicacct\\.workers\\.dev/ sha=${sha} lifecycle=persistent -->`,
      "u",
    ),
  );
  assert.match(
    createdComments[0].body,
    /<!-- automation-preview-key:cloudflare-workers-assets\/my-docs-worker -->/u,
  );
  assert.match(createdComments[0].body, /permanent 100% production deployment/u);
  assert.match(createdComments[0].body, /\*\*Deployment ID:\*\* `dep-uuid-999`/u);
});

test("run-preview-deploy persistent mode fails closed on shared pools, PR events, leaks, disabled routes, and subdomain failures", async () => {
  const { runPreviewDeployOperation } = await import(
    pathToFileURL(path.join(REPO_ROOT, ".github/actions/run-preview-deploy/dispatch.mjs")).href
  );
  const { deployCloudflareWorkersAssets } = await import(
    pathToFileURL(
      path.join(
        REPO_ROOT,
        ".github/actions/run-preview-deploy/adapters/cloudflare-workers-assets.mjs",
      ),
    ).href
  );
  const workspaceDir = makeTemporaryDirectory("preview-persistent-guards-");
  const distDir = path.join(workspaceDir, "dist");
  const leakDir = path.join(workspaceDir, "leak-dist");
  const machineDir = path.join(workspaceDir, "machine-dist");
  fs.mkdirSync(distDir, { recursive: true });
  fs.mkdirSync(leakDir, { recursive: true });
  fs.mkdirSync(machineDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, "index.html"), "<h1>Safe Site</h1>\n");
  const fakeTok = ["ghp_", "z".repeat(36)].join("");
  fs.writeFileSync(path.join(leakDir, "index.html"), `<p>${fakeTok}</p>\n`);
  fs.writeFileSync(path.join(machineDir, "index.html"), "<p>https://nas.local/api</p>\n");

  const sha = "f".repeat(40);
  let guardedApiCalled = false;
  const neverFetch = async () => {
    guardedApiCalled = true;
    return new Response("unexpected", { status: 500 });
  };

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "deploy",
          PREVIEW_LIFECYCLE: "persistent",
          PREVIEW_PROJECT_NAME: "my-docs-worker",
          PREVIEW_BUILD_DIR: "leak-dist",
          PREVIEW_COMMIT_SHA: sha,
          PREVIEW_REPO_VISIBILITY: "private",
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_REPOSITORY: "acme/docs-site",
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
          PREVIEW_LIFECYCLE: "persistent",
          PREVIEW_PROJECT_NAME: "my-docs-worker",
          PREVIEW_BUILD_DIR: "machine-dist",
          PREVIEW_COMMIT_SHA: sha,
          PREVIEW_REPO_VISIBILITY: "private",
          GITHUB_EVENT_NAME: "push",
          GITHUB_REPOSITORY: "acme/docs-site",
          WORKSPACE_DIR: workspaceDir,
          PREVIEW_DEPLOY_TOKEN: "preview-test-token",
          PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
        },
        fetchImpl: neverFetch,
      }),
    /blocked by public content scan at line 1: detected private domain/u,
  );

  for (const forbiddenTarget of [
    "",
    "melodic-previews-public",
    "melodic-previews-shared",
    "melodic-previews-private",
  ]) {
    await assert.rejects(
      () =>
        runPreviewDeployOperation({
          env: {
            PREVIEW_OPERATION: "prepare",
            PREVIEW_LIFECYCLE: "persistent",
            PREVIEW_PROJECT_NAME: forbiddenTarget,
            PREVIEW_BUILD_DIR: "dist",
            PREVIEW_COMMIT_SHA: sha,
            GITHUB_EVENT_NAME: "workflow_dispatch",
            PREVIEW_DEPLOY_TOKEN: "preview-test-token",
            PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
          },
          fetchImpl: neverFetch,
        }),
      /explicit dedicated project-name|cannot target shared ephemeral preview pool/u,
    );

    await assert.rejects(
      () =>
        deployCloudflareWorkersAssets({
          projectName: forbiddenTarget,
          previewAlias: "",
          lifecycle: "persistent",
          eventName: "workflow_dispatch",
          buildDir: distDir,
          workspaceDir,
          commitSha: sha,
          apiToken: "preview-test-token",
          accountId: "acct-123",
          allowedHostSuffixes: [".workers.dev"],
          minHostnameLabels: 4,
          fetchImpl: neverFetch,
        }),
      /Refusing persistent deploy/u,
    );
  }

  for (const untrustedEvent of ["", "pull_request", "pull_request_review", "issue_comment"]) {
    await assert.rejects(
      () =>
        runPreviewDeployOperation({
          env: {
            PREVIEW_OPERATION: "prepare",
            PREVIEW_LIFECYCLE: "persistent",
            PREVIEW_PROJECT_NAME: "my-docs-worker",
            PREVIEW_BUILD_DIR: "dist",
            PREVIEW_COMMIT_SHA: sha,
            GITHUB_EVENT_NAME: untrustedEvent,
            PREVIEW_DEPLOY_TOKEN: "preview-test-token",
            PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
          },
          fetchImpl: neverFetch,
        }),
      /not permitted on/u,
    );
  }

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "publish",
          GITHUB_REPOSITORY: "acme/docs-site",
          GH_TOKEN: "ghs_test",
          PREVIEW_PROVIDER: "cloudflare-workers-assets",
          PREVIEW_LIFECYCLE: "persistent",
          PREVIEW_PROJECT_NAME: "melodic-previews-shared",
          PREVIEW_ALIAS: "",
          PREVIEW_COMMIT_SHA: sha,
          PREVIEW_TARGET_NUMBER: "77",
          PREVIEW_URL: "https://melodic-previews-shared.melodicacct.workers.dev/",
        },
        fetchImpl: neverFetch,
      }),
    /shared ephemeral pools cannot be persistent/u,
  );
  assert.equal(guardedApiCalled, false);

  const disabledRouteCalls = [];
  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "deploy",
          PREVIEW_LIFECYCLE: "persistent",
          PREVIEW_PROJECT_NAME: "my-docs-worker",
          PREVIEW_BUILD_DIR: "dist",
          PREVIEW_COMMIT_SHA: sha,
          PREVIEW_REPO_VISIBILITY: "public",
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_REPOSITORY: "acme/docs-site",
          WORKSPACE_DIR: workspaceDir,
          PREVIEW_ARTIFACT_DIR: path.join(workspaceDir, "disabled-route-out"),
          PREVIEW_DEPLOY_TOKEN: "preview-test-token",
          PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
        },
        fetchImpl: buildMockWorkersFetch({
          calls: disabledRouteCalls,
          projectName: "my-docs-worker",
          expectedSha: sha,
          bucketsMode: "empty",
          lifecycle: "persistent",
          scriptSubdomainEnabled: false,
        }),
      }),
    /workers\.dev route is disabled on Worker "my-docs-worker"/u,
  );
  assert.equal(disabledRouteCalls.length, 1);

  const subdomainFailCalls = [];
  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "deploy",
          PREVIEW_LIFECYCLE: "persistent",
          PREVIEW_PROJECT_NAME: "my-docs-worker",
          PREVIEW_BUILD_DIR: "dist",
          PREVIEW_COMMIT_SHA: sha,
          PREVIEW_REPO_VISIBILITY: "public",
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_REPOSITORY: "acme/docs-site",
          WORKSPACE_DIR: workspaceDir,
          PREVIEW_ARTIFACT_DIR: path.join(workspaceDir, "sub-fail-out"),
          PREVIEW_DEPLOY_TOKEN: "preview-test-token",
          PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
        },
        fetchImpl: buildMockWorkersFetch({
          calls: subdomainFailCalls,
          projectName: "my-docs-worker",
          expectedSha: sha,
          bucketsMode: "empty",
          lifecycle: "persistent",
          accountSubdomainStatus: 500,
        }),
      }),
    /HTTP 500/u,
  );
  assert.equal(
    subdomainFailCalls.some((call) => call.url.endsWith("/deployments")),
    false,
  );

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "deploy",
          PREVIEW_LIFECYCLE: "persistent",
          PREVIEW_PROJECT_NAME: "my-docs-worker",
          PREVIEW_BUILD_DIR: "dist",
          PREVIEW_COMMIT_SHA: sha,
          PREVIEW_REPO_VISIBILITY: "public",
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_REPOSITORY: "acme/docs-site",
          WORKSPACE_DIR: workspaceDir,
          PREVIEW_ARTIFACT_DIR: path.join(workspaceDir, "missing-id-out"),
          PREVIEW_DEPLOY_TOKEN: "preview-test-token",
          PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
        },
        fetchImpl: buildMockWorkersFetch({
          calls: [],
          projectName: "my-docs-worker",
          expectedSha: sha,
          bucketsMode: "empty",
          lifecycle: "persistent",
          hasPreview: false,
          deploymentId: "",
        }),
      }),
    /deployment response missing id/u,
  );
});
