"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

test("release-deploy-preview.yml enforces least-privilege permissions, <= 7 inputs, and fail-soft readiness gate", () => {
  const wf = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/release-deploy-preview.yml"), "utf8"),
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

function buildMockDeployResponse(init) {
  const manifest = JSON.parse(String(init.body.get("manifest")));
  assert.ok(Object.hasOwn(manifest, "/index.html"));
  assert.equal(Object.hasOwn(manifest, "/escape-link"), false);
  assert.equal(Object.hasOwn(manifest, "/.git/config"), false);
  assert.equal(Object.hasOwn(manifest, "/.env.local"), false);
  assert.equal(Object.hasOwn(manifest, "/_redirects"), false);
  assert.ok(init.body.get("_redirects"));
  return new Response(
    JSON.stringify({
      success: true,
      result: {
        id: "dep-777",
        environment: "preview",
        latest_stage: { name: "deploy", status: "active" },
        url: "https://pr-42.demo-preview.pages.dev",
      },
    }),
    { status: 200 },
  );
}

test("run-preview-deploy deploys static assets via Cloudflare Direct Upload, skips symlinks, writes preview-result.json, and upserts sticky marker comment", async () => {
  const { runPreviewDeployOperation } = await import(
    pathToFileURL(path.join(REPO_ROOT, ".github/actions/run-preview-deploy/dispatch.mjs")).href
  );
  const workspaceDir = makeTemporaryDirectory("preview-site-");
  const distDir = path.join(workspaceDir, "dist");
  const artifactDir = path.join(workspaceDir, "out");
  fs.mkdirSync(distDir, { recursive: true });
  fs.mkdirSync(path.join(distDir, ".git"), { recursive: true });
  fs.writeFileSync(path.join(distDir, ".git", "config"), "[core]\n");
  fs.writeFileSync(path.join(distDir, ".env.local"), "SECRET=1\n");
  fs.writeFileSync(path.join(distDir, "_redirects"), "/* /index.html 200\n");
  fs.writeFileSync(path.join(distDir, "index.html"), "<h1>Hello Preview</h1>\n");
  fs.symlinkSync("/etc/hosts", path.join(distDir, "escape-link"));

  const sha = "b".repeat(40);
  const calls = [];
  let statusPolls = 0;
  const jsonOk = (result) =>
    new Response(JSON.stringify({ success: true, result }), { status: 200 });
  const cfFetch = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET" });
    if (url.endsWith("/pages/projects/demo-preview")) return jsonOk({ production_branch: "main" });
    if (url.endsWith("/upload-token")) return jsonOk({ jwt: "jwt-123" });
    if (url.endsWith("/pages/assets/check-missing")) {
      return jsonOk(JSON.parse(String(init.body)).hashes);
    }
    if (url.endsWith("/pages/assets/upload") || url.endsWith("/pages/assets/upsert-hashes")) {
      return jsonOk({});
    }
    if (url.endsWith("/deployments")) return buildMockDeployResponse(init);
    if (url.endsWith("/deployments/dep-777")) {
      statusPolls += 1;
      return jsonOk({
        id: "dep-777",
        environment: "preview",
        latest_stage: { name: "deploy", status: "success" },
        url: "https://pr-42.demo-preview.pages.dev",
      });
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
      PREVIEW_POLL_DELAY_MS: "0",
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
  assert.equal(statusPolls, 1);
  assert.equal(calls.length, 7);

  const updatedComments = [];
  const ghFetch = async (url, init = {}) => {
    if (init.method === "GET" && url.includes("/issues/42/comments")) {
      return new Response(
        JSON.stringify([
          {
            id: 908,
            body: "<!-- automation-preview:v1 provider=cloudflare-pages url=https://other.pages.dev/ sha=0000000 -->\n<!-- automation-preview-key:cloudflare-pages/other-project -->\nother",
            user: { login: "github-actions[bot]", type: "Bot" },
          },
          {
            id: 909,
            body: "<!-- automation-preview:v1 provider=cloudflare-pages url=https://old.pages.dev/ sha=0000000 -->\n<!-- automation-preview-key:cloudflare-pages/demo-preview -->\nold",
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

test("run-preview-deploy rejects invalid artifact-name, escaping symlink build-dir, and untrusted publish URLs", async () => {
  const { runPreviewDeployOperation } = await import(
    pathToFileURL(path.join(REPO_ROOT, ".github/actions/run-preview-deploy/dispatch.mjs")).href
  );
  const sha = "c".repeat(40);

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "prepare",
          PREVIEW_PROVIDER: "cloudflare-pages",
          PREVIEW_PROJECT_NAME: "demo-preview",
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
  fs.symlinkSync(outsideDir, path.join(workspaceDir, "dist"));
  fs.symlinkSync(outsideDir, path.join(workspaceDir, "site"));

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "deploy",
          PREVIEW_PROVIDER: "cloudflare-pages",
          PREVIEW_PROJECT_NAME: "demo-preview",
          PREVIEW_BUILD_DIR: "dist",
          PREVIEW_COMMIT_SHA: sha,
          WORKSPACE_DIR: workspaceDir,
          CLOUDFLARE_API_TOKEN: "cf-test-token",
          CLOUDFLARE_ACCOUNT_ID: "acct-123",
        },
      }),
    /must not traverse symlinks/u,
  );

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "deploy",
          PREVIEW_PROVIDER: "cloudflare-pages",
          PREVIEW_PROJECT_NAME: "demo-preview",
          PREVIEW_BUILD_DIR: "site/dist",
          PREVIEW_COMMIT_SHA: sha,
          WORKSPACE_DIR: workspaceDir,
          CLOUDFLARE_API_TOKEN: "cf-test-token",
          CLOUDFLARE_ACCOUNT_ID: "acct-123",
        },
      }),
    /must not traverse symlinks/u,
  );

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "publish",
          GITHUB_REPOSITORY: "acme/demo",
          GH_TOKEN: "ghs_test",
          PREVIEW_PROVIDER: "cloudflare-pages",
          PREVIEW_PROJECT_NAME: "demo-preview",
          PREVIEW_COMMIT_SHA: sha,
          PREVIEW_PR_NUMBER: "42",
          PREVIEW_URL: "https://evil.example.com/phish",
        },
      }),
    /Invalid preview URL for comment publication/u,
  );

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "publish",
          GITHUB_REPOSITORY: "acme/demo",
          GH_TOKEN: "ghs_test",
          PREVIEW_PROVIDER: "cloudflare-pages",
          PREVIEW_PROJECT_NAME: "demo-preview",
          PREVIEW_COMMIT_SHA: "not-a-sha",
          PREVIEW_PR_NUMBER: "42",
          PREVIEW_URL: "https://pr-42.demo-preview.pages.dev/",
        },
      }),
    /Invalid preview commit SHA/u,
  );
});

test("run-preview-deploy blocks production_branch collisions before upload, rejects malformed check-missing, and deploys from PREVIEW_ARTIFACT_EXTRACT_DIR", async () => {
  const { runPreviewDeployOperation } = await import(
    pathToFileURL(path.join(REPO_ROOT, ".github/actions/run-preview-deploy/dispatch.mjs")).href
  );
  const sha = "d".repeat(40);
  const runnerTemp = makeTemporaryDirectory("preview-runner-temp-");
  const extractDir = path.join(runnerTemp, "preview-artifact");
  const outDir = path.join(runnerTemp, "preview-result");
  fs.mkdirSync(extractDir, { recursive: true });
  fs.writeFileSync(path.join(extractDir, "index.html"), "<h1>Artifact</h1>");

  let uploadTokenCalled = false;
  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "deploy",
          PREVIEW_PROVIDER: "cloudflare-pages",
          PREVIEW_PROJECT_NAME: "demo-preview",
          PREVIEW_BUILD_DIR: "dist",
          PREVIEW_COMMIT_SHA: sha,
          RUNNER_TEMP: runnerTemp,
          PREVIEW_ARTIFACT_EXTRACT_DIR: extractDir,
          PREVIEW_POLL_DELAY_MS: "0",
          CLOUDFLARE_API_TOKEN: "cf-test-token",
          CLOUDFLARE_ACCOUNT_ID: "acct-123",
        },
        fetchImpl: async (url) => {
          if (url.endsWith("/pages/projects/demo-preview")) {
            return new Response(
              JSON.stringify({ success: true, result: { production_branch: "preview" } }),
              { status: 200 },
            );
          }
          uploadTokenCalled = true;
          return new Response("unexpected", { status: 500 });
        },
      }),
    /matches project production_branch/u,
  );
  assert.equal(uploadTokenCalled, false);

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "deploy",
          PREVIEW_PROVIDER: "cloudflare-pages",
          PREVIEW_PROJECT_NAME: "demo-preview",
          PREVIEW_BUILD_DIR: "dist",
          PREVIEW_COMMIT_SHA: sha,
          RUNNER_TEMP: runnerTemp,
          PREVIEW_ARTIFACT_EXTRACT_DIR: extractDir,
          PREVIEW_POLL_DELAY_MS: "0",
          CLOUDFLARE_API_TOKEN: "cf-test-token",
          CLOUDFLARE_ACCOUNT_ID: "acct-123",
        },
        fetchImpl: async (url) => {
          if (url.endsWith("/pages/projects/demo-preview")) {
            return new Response(
              JSON.stringify({ success: true, result: { production_branch: "main" } }),
              { status: 200 },
            );
          }
          if (url.endsWith("/upload-token")) {
            return new Response(JSON.stringify({ success: true, result: { jwt: "jwt-1" } }), {
              status: 200,
            });
          }
          if (url.endsWith("/pages/assets/check-missing")) {
            return new Response(JSON.stringify({ success: true, result: null }), { status: 200 });
          }
          return new Response("unexpected", { status: 500 });
        },
      }),
    /check-missing response missing hash array/u,
  );

  const ok = await runPreviewDeployOperation({
    env: {
      PREVIEW_OPERATION: "deploy",
      PREVIEW_PROVIDER: "cloudflare-pages",
      PREVIEW_PROJECT_NAME: "demo-preview",
      PREVIEW_BUILD_DIR: "dist",
      PREVIEW_COMMIT_SHA: sha,
      RUNNER_TEMP: runnerTemp,
      PREVIEW_ARTIFACT_EXTRACT_DIR: extractDir,
      PREVIEW_ARTIFACT_DIR: outDir,
      PREVIEW_POLL_DELAY_MS: "0",
      CLOUDFLARE_API_TOKEN: "cf-test-token",
      CLOUDFLARE_ACCOUNT_ID: "acct-123",
    },
    fetchImpl: async (url) => {
      if (url.endsWith("/pages/projects/demo-preview")) {
        return new Response(
          JSON.stringify({ success: true, result: { production_branch: "main" } }),
          { status: 200 },
        );
      }
      if (url.endsWith("/upload-token")) {
        return new Response(JSON.stringify({ success: true, result: { jwt: "jwt-1" } }), {
          status: 200,
        });
      }
      if (url.endsWith("/pages/assets/check-missing")) {
        return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 });
      }
      if (url.endsWith("/pages/assets/upsert-hashes")) {
        return new Response(JSON.stringify({ success: true, result: {} }), { status: 200 });
      }
      if (url.endsWith("/deployments")) {
        return new Response(
          JSON.stringify({
            success: true,
            result: {
              id: "dep-art-1",
              environment: "preview",
              latest_stage: { name: "deploy", status: "success" },
              url: "https://preview.demo-preview.pages.dev",
            },
          }),
          { status: 200 },
        );
      }
      return new Response("unexpected", { status: 500 });
    },
  });
  assert.equal(ok.outputs.outcome, "deployed");
  assert.equal(ok.outputs["preview-url"], "https://preview.demo-preview.pages.dev/");
});
