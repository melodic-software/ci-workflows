"use strict";

const assert = require("node:assert/strict");

async function assertMockVersionRequest({
  init,
  bucketsMode,
  expectRedirects,
  expectedAlias,
  expectedSha,
  lifecycle = "ephemeral",
  expectedIntakeRelay = null,
}) {
  const metadataBlob = init.body.get("metadata");
  const meta = JSON.parse(await metadataBlob.text());
  if (expectedIntakeRelay) {
    assert.equal(meta.main_module, expectedIntakeRelay.moduleName);
    assert.equal(meta.compatibility_date, expectedIntakeRelay.compatibilityDate);
    assert.deepEqual(meta.bindings, [
      { type: "assets", name: expectedIntakeRelay.assetsBindingName },
      {
        type: "service",
        name: expectedIntakeRelay.bindingName,
        service: expectedIntakeRelay.serviceName,
      },
    ]);
    assert.equal(meta.assets.config.not_found_handling, "single-page-application");
    assert.deepEqual(meta.assets.config.run_worker_first, expectedIntakeRelay.runWorkerFirstPaths);
    const workerBlob = init.body.get(expectedIntakeRelay.moduleName);
    assert.ok(workerBlob, "expected relay worker module blob in FormData");
    const workerText = await workerBlob.text();
    assert.match(workerText, /relayPreviewRequest/u);
  } else {
    assert.equal(Object.hasOwn(meta, "main_module"), false);
  }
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

function assertMockSessionManifest(init) {
  const { manifest } = JSON.parse(String(init.body));
  assert.ok(Object.hasOwn(manifest, "/index.html"));
  assert.equal(Object.hasOwn(manifest, "/escape-link"), false);
  assert.equal(Object.hasOwn(manifest, "/.git/config"), false);
  assert.equal(Object.hasOwn(manifest, "/.env.local"), false);
  assert.equal(Object.hasOwn(manifest, "/_redirects"), false);
  assert.match(manifest["/index.html"].hash, /^[0-9a-f]{32}$/u);
  return Object.values(manifest).map((entry) => entry.hash);
}

function assertMockDeploymentRequest(init, expectedSha) {
  assert.equal(init.method, "POST");
  assert.equal(init.headers.authorization, "Bearer preview-test-token");
  assert.equal(init.headers["content-type"], "application/json");
  const payload = JSON.parse(String(init.body));
  assert.equal(payload.strategy, "percentage");
  assert.deepEqual(payload.versions, [{ percentage: 100, version_id: "ver-uuid-777" }]);
  assert.match(payload.annotations["workers/message"], new RegExp(expectedSha.slice(0, 12), "u"));
  return payload.versions;
}

function buildMockWorkersFetch({
  calls,
  projectName,
  expectedAlias = "",
  expectedSha,
  bucketsMode,
  expectRedirects = false,
  lifecycle = "ephemeral",
  expectedIntakeRelay = null,
  hasPreview = true,
  scriptSubdomainEnabled = true,
  accountSubdomainStatus = 200,
  deploymentId = "dep-uuid-999",
}) {
  const jsonOk = (result, status = 200) =>
    new Response(JSON.stringify({ success: true, result }), { status });
  const handlers = [
    [
      `/workers/scripts/${projectName}/subdomain`,
      (init) => {
        assert.equal(init.method ?? "GET", "GET");
        return jsonOk({ enabled: scriptSubdomainEnabled, previews_enabled: hasPreview });
      },
    ],
    [
      `/workers/scripts/${projectName}/assets-upload-session`,
      (init) => {
        const hashes = assertMockSessionManifest(init);
        return jsonOk({ jwt: "upload-jwt-123", buckets: bucketsMode === "empty" ? [] : [hashes] });
      },
    ],
    [
      "/workers/assets/upload?base64=true",
      (init) => {
        assert.equal(init.headers.authorization, "Bearer upload-jwt-123");
        assert.ok(init.body instanceof FormData);
        return jsonOk({ jwt: "completion-jwt-456" }, 201);
      },
    ],
    [
      `/workers/scripts/${projectName}/versions`,
      async (init) => {
        await assertMockVersionRequest({
          init,
          bucketsMode,
          expectRedirects,
          expectedAlias,
          expectedSha,
          lifecycle,
          expectedIntakeRelay,
        });
        return jsonOk({ id: "ver-uuid-777", metadata: { has_preview: hasPreview } });
      },
    ],
    [
      `/workers/scripts/${projectName}/deployments`,
      (init) => {
        const versions = assertMockDeploymentRequest(init, expectedSha);
        return jsonOk({ id: deploymentId, strategy: "percentage", versions });
      },
    ],
    [
      "/workers/subdomain",
      () =>
        accountSubdomainStatus === 200
          ? jsonOk({ subdomain: "melodicacct" })
          : new Response(JSON.stringify({ success: false, errors: [{ message: "boom" }] }), {
              status: accountSubdomainStatus,
            }),
    ],
  ];
  return async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET" });
    const match = handlers.find(([suffix]) => url.endsWith(suffix));
    return match ? await match[1](init) : new Response("not found", { status: 404 });
  };
}

module.exports = { buildMockWorkersFetch };
