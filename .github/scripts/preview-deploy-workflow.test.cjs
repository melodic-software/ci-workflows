"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

test("preview-deploy.yml enforces least-privilege permissions, <= 7 inputs, and fail-soft readiness gate", () => {
  const wf = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/preview-deploy.yml"), "utf8"),
  );
  assert.deepEqual(wf.permissions, {});
  assert.ok(Object.keys(wf.on.workflow_call.inputs).length <= 7);
  assert.deepEqual(wf.jobs["deploy-preview"].permissions, { contents: "read" });
  assert.deepEqual(wf.jobs["publish-preview-comment"].permissions, {
    contents: "read",
    "pull-requests": "write",
  });
  assert.match(wf.jobs["publish-preview-comment"].if, /outputs\.outcome == 'deployed'/u);
  const deployStep = wf.jobs["deploy-preview"].steps.find((s) => s.id === "deploy");
  assert.match(deployStep.if, /steps\.prepare\.outputs\.should-deploy == 'true'/u);
});

test("run-preview-deploy skips cleanly as skipped-unconfigured when Cloudflare secrets are absent", async () => {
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
      PREVIEW_PROVIDER: "cloudflare-pages",
      PREVIEW_PROJECT_NAME: "demo-preview",
      PREVIEW_BUILD_DIR: "dist",
      PREVIEW_PR_NUMBER: "42",
      PREVIEW_COMMIT_SHA: "a".repeat(40),
      GITHUB_OUTPUT: outFile,
      GITHUB_STEP_SUMMARY: sumFile,
    },
  });

  assert.equal(outputs["should-deploy"], "false");
  assert.equal(outputs.outcome, "skipped-unconfigured");
  assert.match(outputs.reason, /CLOUDFLARE_API_TOKEN/u);
  assert.match(fs.readFileSync(sumFile, "utf8"), /skipped-unconfigured/u);
});

test("run-preview-deploy deploys static assets via Cloudflare Direct Upload, skips symlinks, writes preview-result.json, and upserts sticky marker comment", async () => {
  const { runPreviewDeployOperation } = await import(
    pathToFileURL(path.join(REPO_ROOT, ".github/actions/run-preview-deploy/dispatch.mjs")).href
  );
  const workspaceDir = makeTemporaryDirectory("preview-site-");
  const distDir = path.join(workspaceDir, "dist");
  const artifactDir = path.join(workspaceDir, "out");
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, "index.html"), "<h1>Hello Preview</h1>\n");
  fs.symlinkSync("/etc/hosts", path.join(distDir, "escape-link"));

  const sha = "b".repeat(40);
  const calls = [];
  const cfFetch = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET" });
    if (url.endsWith("/upload-token")) {
      return new Response(JSON.stringify({ success: true, result: { jwt: "jwt-123" } }), {
        status: 200,
      });
    }
    if (url.endsWith("/pages/assets/check-missing")) {
      const parsed = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ success: true, result: parsed.hashes }), {
        status: 200,
      });
    }
    if (url.endsWith("/pages/assets/upload") || url.endsWith("/pages/assets/upsert-hashes")) {
      return new Response(JSON.stringify({ success: true, result: {} }), { status: 200 });
    }
    if (url.endsWith("/deployments")) {
      const manifest = JSON.parse(String(init.body.get("manifest")));
      assert.ok(Object.hasOwn(manifest, "/index.html"));
      assert.equal(Object.hasOwn(manifest, "/escape-link"), false);
      return new Response(
        JSON.stringify({
          success: true,
          result: {
            id: "dep-777",
            url: "https://pr-42.demo-preview.pages.dev",
          },
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  };

  const deployed = await runPreviewDeployOperation({
    env: {
      PREVIEW_OPERATION: "deploy",
      PREVIEW_PROVIDER: "cloudflare-pages",
      PREVIEW_PROJECT_NAME: "demo-preview",
      PREVIEW_BUILD_DIR: "dist",
      PREVIEW_PR_NUMBER: "42",
      PREVIEW_COMMIT_SHA: sha,
      WORKSPACE_DIR: workspaceDir,
      PREVIEW_ARTIFACT_DIR: artifactDir,
      CLOUDFLARE_API_TOKEN: "cf-test-token",
      CLOUDFLARE_ACCOUNT_ID: "acct-123",
    },
    fetchImpl: cfFetch,
  });

  assert.equal(deployed.outputs.outcome, "deployed");
  assert.equal(deployed.outputs["preview-url"], "https://pr-42.demo-preview.pages.dev/");
  assert.equal(
    deployed.outputs.marker,
    `<!-- automation-preview:v1 provider=cloudflare-pages url=https://pr-42.demo-preview.pages.dev/ sha=${sha} -->`,
  );
  const resultJson = JSON.parse(
    fs.readFileSync(path.join(artifactDir, "preview-result.json"), "utf8"),
  );
  assert.equal(resultJson.outcome, "deployed");
  assert.equal(resultJson.deployment_id, "dep-777");
  assert.equal(calls.length, 5);

  const updatedComments = [];
  const ghFetch = async (url, init = {}) => {
    if (init.method === "GET" && url.includes("/issues/42/comments")) {
      return new Response(
        JSON.stringify([
          {
            id: 909,
            body: "<!-- automation-preview:v1 provider=cloudflare-pages url=https://old.pages.dev/ sha=0000000 -->\nold",
            user: { login: "github-actions[bot]", type: "Bot" },
          },
        ]),
        { status: 200 },
      );
    }
    if (init.method === "PATCH" && url.endsWith("/issues/comments/909")) {
      updatedComments.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ id: 909 }), { status: 200 });
    }
    return new Response("unexpected", { status: 500 });
  };

  await runPreviewDeployOperation({
    env: {
      PREVIEW_OPERATION: "publish",
      GITHUB_REPOSITORY: "acme/demo",
      GITHUB_RUN_ID: "555",
      GH_TOKEN: "ghs_test",
      PREVIEW_PROVIDER: "cloudflare-pages",
      PREVIEW_PROJECT_NAME: "demo-preview",
      PREVIEW_COMMIT_SHA: sha,
      PREVIEW_PR_NUMBER: "42",
      PREVIEW_URL: "https://pr-42.demo-preview.pages.dev/",
      PREVIEW_DEPLOYMENT_ID: "dep-777",
    },
    fetchImpl: ghFetch,
  });

  assert.equal(updatedComments.length, 1);
  assert.match(
    updatedComments[0].body,
    new RegExp(
      `^<!-- automation-preview:v1 provider=cloudflare-pages url=https://pr-42\\.demo-preview\\.pages\\.dev/ sha=${sha} -->`,
      "u",
    ),
  );
});
