"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

async function assertMockVersionRequest({
  init,
  bucketsMode,
  expectRedirects,
  expectedAlias,
  expectedSha,
  lifecycle = "ephemeral",
}) {
  const metadataBlob = init.body.get("metadata");
  const meta = JSON.parse(await metadataBlob.text());
  assert.equal(Object.hasOwn(meta, "main_module"), false);
  assert.equal(meta.assets.jwt, bucketsMode === "empty" ? "upload-jwt-123" : "completion-jwt-456");
  assert.equal(meta.assets.config.html_handling, "auto-trailing-slash");
  if (expectRedirects) {
    assert.match(meta.assets.config._redirects, /\/docs\/\* \/guide\/:splat 301/u);
  }
  if (lifecycle === "persistent") {
    assert.equal(Object.hasOwn(meta.annotations, "workers/alias"), false);
  } else {
    assert.equal(meta.annotations["workers/alias"], expectedAlias);
  }
  assert.equal(meta.annotations["workers/commit_sha"], expectedSha);
  assert.equal(meta.annotations["workers/tag"], expectedSha.slice(0, 12));
}

function buildMockWorkersFetch({
  calls,
  projectName,
  expectedAlias = "",
  expectedSha,
  bucketsMode,
  expectRedirects = false,
  lifecycle = "ephemeral",
  hasPreview = true,
  deploymentId = "dep-uuid-999",
}) {
  const jsonOk = (result, status = 200) =>
    new Response(JSON.stringify({ success: true, result }), { status });
  return async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET" });
    if (url.endsWith(`/workers/scripts/${projectName}/assets-upload-session`)) {
      const { manifest } = JSON.parse(String(init.body));
      assert.ok(Object.hasOwn(manifest, "/index.html"));
      assert.equal(Object.hasOwn(manifest, "/escape-link"), false);
      assert.equal(Object.hasOwn(manifest, "/.git/config"), false);
      assert.equal(Object.hasOwn(manifest, "/.env.local"), false);
      assert.equal(Object.hasOwn(manifest, "/_redirects"), false);
      assert.match(manifest["/index.html"].hash, /^[0-9a-f]{32}$/u);
      const hashes = Object.values(manifest).map((entry) => entry.hash);
      return jsonOk({
        jwt: "upload-jwt-123",
        buckets: bucketsMode === "empty" ? [] : [hashes],
      });
    }
    if (url.endsWith("/workers/assets/upload?base64=true")) {
      assert.equal(init.headers.authorization, "Bearer upload-jwt-123");
      assert.ok(init.body instanceof FormData);
      return jsonOk({ jwt: "completion-jwt-456" }, 201);
    }
    if (url.endsWith(`/workers/scripts/${projectName}/versions`)) {
      await assertMockVersionRequest({
        init,
        bucketsMode,
        expectRedirects,
        expectedAlias,
        expectedSha,
        lifecycle,
      });
      return jsonOk({ id: "ver-uuid-777", metadata: { has_preview: hasPreview } });
    }
    if (url.endsWith(`/workers/scripts/${projectName}/deployments`)) {
      assert.equal(init.method, "POST");
      assert.equal(init.headers.authorization, "Bearer preview-test-token");
      assert.equal(init.headers["content-type"], "application/json");
      const payload = JSON.parse(String(init.body));
      assert.equal(payload.strategy, "percentage");
      assert.deepEqual(payload.versions, [{ percentage: 100, version_id: "ver-uuid-777" }]);
      assert.match(
        payload.annotations["workers/message"],
        new RegExp(expectedSha.slice(0, 12), "u"),
      );
      return jsonOk({
        id: deploymentId,
        strategy: "percentage",
        versions: payload.versions,
      });
    }
    if (url.endsWith("/workers/subdomain")) {
      return jsonOk({ subdomain: "melodicacct" });
    }
    return new Response("not found", { status: 404 });
  };
}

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
  assert.deepEqual(wf.jobs["publish-preview-comment"].permissions, {
    contents: "read",
    issues: "write",
    "pull-requests": "write",
  });
  assert.match(wf.jobs["publish-preview-comment"].if, /outputs\.outcome == 'deployed'/u);
  assert.match(wf.jobs["publish-preview-comment"].if, /outputs\.target-number != ''/u);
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

test("run-preview-deploy deploys static assets via Workers Static Assets Direct Upload, skips symlinks/dotfiles, passes _redirects in config, writes preview-result.json, and upserts sticky marker comment", async () => {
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

  const updatedComments = [];
  const ghFetch = async (url, init = {}) => {
    if (init.method === "GET" && url.includes("/issues/42/comments")) {
      return new Response(
        JSON.stringify([
          {
            id: 908,
            body: "<!-- automation-preview:v1 provider=cloudflare-workers-assets url=https://other-melodic-previews-public.melodicacct.workers.dev/ sha=0000000 -->\n<!-- automation-preview-key:cloudflare-workers-assets/melodic-previews-public/other-n42 -->\nother",
            user: { login: "github-actions[bot]", type: "Bot" },
          },
          {
            id: 909,
            body: `<!-- automation-preview:v1 provider=cloudflare-workers-assets url=https://old-melodic-previews-public.melodicacct.workers.dev/ sha=0000000 -->\n<!-- automation-preview-key:cloudflare-workers-assets/melodic-previews-public/${expectedAlias} -->\nold`,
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
      GITHUB_REPOSITORY: "acme/demo-app",
      GITHUB_RUN_ID: "555",
      GH_TOKEN: "ghs_test",
      PREVIEW_PROVIDER: "cloudflare-workers-assets",
      PREVIEW_PROJECT_NAME: "melodic-previews-public",
      PREVIEW_ALIAS: expectedAlias,
      PREVIEW_COMMIT_SHA: sha,
      PREVIEW_TARGET_NUMBER: "42",
      PREVIEW_URL: expectedUrl,
      PREVIEW_DEPLOYMENT_ID: "ver-uuid-777",
    },
    fetchImpl: ghFetch,
  });

  assert.equal(updatedComments.length, 1);
  assert.match(
    updatedComments[0].body,
    new RegExp(
      `^<!-- automation-preview:v1 provider=cloudflare-workers-assets url=https://${expectedAlias}-melodic-previews-public\\.melodicacct\\.workers\\.dev/ sha=${sha} lifecycle=ephemeral -->`,
      "u",
    ),
  );
  assert.match(updatedComments[0].body, /30-day \/ 100-version sliding retention/u);
});

test("run-preview-deploy supports persistent 100% production deployments on dedicated Workers and fails closed on shared pools", async () => {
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
  const workspaceDir = makeTemporaryDirectory("preview-persistent-");
  const distDir = path.join(workspaceDir, "dist");
  const leakDir = path.join(workspaceDir, "leak-dist");
  const artifactDir = path.join(workspaceDir, "out");
  fs.mkdirSync(distDir, { recursive: true });
  fs.mkdirSync(leakDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, "index.html"), "<h1>Persistent Site</h1>\n");
  const fakeTok = ["ghp_", "z".repeat(36)].join("");
  fs.writeFileSync(path.join(leakDir, "index.html"), `<p>${fakeTok}</p>\n`);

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
  assert.equal(calls.length, 5);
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
          GITHUB_REPOSITORY: "acme/docs-site",
          WORKSPACE_DIR: workspaceDir,
          PREVIEW_DEPLOY_TOKEN: "preview-test-token",
          PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
        },
        fetchImpl: neverFetch,
      }),
    /blocked by content scan at line 1: detected GitHub token/u,
  );

  for (const forbiddenTarget of [
    "",
    "melodic-previews-public",
    "melodic-previews-private",
    "melodic-previews-friends",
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

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "publish",
          GITHUB_REPOSITORY: "acme/docs-site",
          GH_TOKEN: "ghs_test",
          PREVIEW_PROVIDER: "cloudflare-workers-assets",
          PREVIEW_LIFECYCLE: "persistent",
          PREVIEW_PROJECT_NAME: "melodic-previews-friends",
          PREVIEW_ALIAS: "",
          PREVIEW_COMMIT_SHA: sha,
          PREVIEW_TARGET_NUMBER: "77",
          PREVIEW_URL: "https://melodic-previews-friends.melodicacct.workers.dev/",
        },
        fetchImpl: neverFetch,
      }),
    /shared ephemeral pools cannot be persistent/u,
  );
  assert.equal(guardedApiCalled, false);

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

test("run-preview-deploy skips bucket upload on empty buckets, supports PREVIEW_ARTIFACT_EXTRACT_DIR, and rejects symlinks/bad publish URLs", async () => {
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

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "publish",
          GITHUB_REPOSITORY: "acme/demo-app",
          GH_TOKEN: "ghs_test",
          PREVIEW_PROVIDER: "cloudflare-workers-assets",
          PREVIEW_PROJECT_NAME: "melodic-previews-public",
          PREVIEW_ALIAS: "demo-app-n42",
          PREVIEW_COMMIT_SHA: sha,
          PREVIEW_TARGET_NUMBER: "42",
          PREVIEW_URL: "https://melodicacct.workers.dev/",
        },
      }),
    /at least 4 DNS labels/u,
  );

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "publish",
          GITHUB_REPOSITORY: "acme/demo-app",
          GH_TOKEN: "ghs_test",
          PREVIEW_PROVIDER: "cloudflare-workers-assets",
          PREVIEW_PROJECT_NAME: "melodic-previews-public",
          PREVIEW_ALIAS: "demo-app-n42",
          PREVIEW_COMMIT_SHA: sha,
          PREVIEW_TARGET_NUMBER: "42",
          PREVIEW_URL: "https://a.b.evil.example.com/",
        },
      }),
    /outside allowed host suffixes/u,
  );

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "publish",
          GITHUB_REPOSITORY: "acme/demo-app",
          GH_TOKEN: "ghs_test",
          PREVIEW_PROVIDER: "cloudflare-workers-assets",
          PREVIEW_PROJECT_NAME: "melodic-previews-public",
          PREVIEW_ALIAS: "Bad_Alias!",
          PREVIEW_COMMIT_SHA: sha,
          PREVIEW_TARGET_NUMBER: "42",
          PREVIEW_URL: "https://demo-app-n42-melodic-previews-public.melodicacct.workers.dev/",
        },
      }),
    /Invalid preview-alias/u,
  );

  await assert.rejects(
    () =>
      runPreviewDeployOperation({
        env: {
          PREVIEW_OPERATION: "publish",
          GITHUB_REPOSITORY: "acme/demo-app",
          GH_TOKEN: "ghs_test",
          PREVIEW_PROVIDER: "cloudflare-workers-assets",
          PREVIEW_PROJECT_NAME: "melodic-previews-public",
          PREVIEW_ALIAS: "demo-app-n42",
          PREVIEW_COMMIT_SHA: "not-a-sha",
          PREVIEW_TARGET_NUMBER: "42",
          PREVIEW_URL: "https://demo-app-n42-melodic-previews-public.melodicacct.workers.dev/",
        },
      }),
    /Invalid preview commit SHA/u,
  );
});
