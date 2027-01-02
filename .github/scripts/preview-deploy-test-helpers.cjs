"use strict";

const assert = require("node:assert/strict");

async function assertMockVersionRequest({ init, bucketsMode, expectedSha }) {
  const meta = JSON.parse(await init.body.get("metadata").text());
  assert.equal(Object.hasOwn(meta, "main_module"), false);
  assertMockAssets({ meta, bucketsMode, expectedSha });
}

function assertMockAssets({ meta, bucketsMode, expectedSha }) {
  assert.equal(meta.assets.jwt, bucketsMode === "empty" ? "upload-jwt-123" : "completion-jwt-456");
  assert.equal(meta.assets.config.html_handling, "auto-trailing-slash");
  assert.equal(Object.hasOwn(meta.annotations, "workers/alias"), false);
  assert.equal(meta.annotations["workers/commit_sha"], expectedSha);
  assert.equal(meta.annotations["workers/tag"], expectedSha.slice(0, 12));
}

async function assertMockPreviewDeployment({
  init,
  bucketsMode,
  expectRedirects,
  expectedSha,
  expectedIntakeRelay,
}) {
  const meta = JSON.parse(init.body.get("metadata"));
  const files = new Map(init.body.getAll("files").map((file) => [file.name, file]));
  assertMockAssets({ meta, bucketsMode, expectedSha });
  assert.equal(Object.hasOwn(meta, "bindings"), false);
  if (expectedIntakeRelay) {
    const { assetsBindingName, bindingName, serviceName } = expectedIntakeRelay;
    assert.equal(meta.main_module, expectedIntakeRelay.moduleName);
    assert.equal(meta.compatibility_date, expectedIntakeRelay.compatibilityDate);
    assert.deepEqual(meta.env, {
      [assetsBindingName]: { type: "assets" },
      [bindingName]: { type: "service", service: serviceName },
    });
    assert.deepEqual(meta.assets.config.run_worker_first, expectedIntakeRelay.runWorkerFirstPaths);
    assert.match(await files.get(expectedIntakeRelay.moduleName).text(), /relayPreviewRequest/u);
  } else {
    assert.equal(Object.hasOwn(meta, "main_module"), false);
  }
  if (expectRedirects) {
    assert.equal(files.get("_redirects").type, "text/plain");
    assert.match(await files.get("_redirects").text(), /\/docs\/\* \/guide\/:splat 301/u);
  }
}

/**
 * The preview endpoints as the OpenAPI schema of Cloudflare describes them, with the previews in a
 * Map: https://developers.cloudflare.com/api/resources/workers/
 */
function buildPreviewsApi({ projectName, previews = new Map(), onDeployment = () => {} }) {
  const reply = (body, status = 200) =>
    new Response(JSON.stringify({ errors: [], messages: [], success: status < 400, ...body }), {
      status,
    });
  const notFound = () =>
    reply({ errors: [{ code: 10025, message: "Preview not found" }], result: null }, 404);
  const base = `/workers/workers/${projectName}/previews`;
  const save = (name, tags) => {
    const preview = {
      id: "63bafce9179948688866bb22268eb1c6",
      name,
      slug: name,
      tags,
      urls: [`https://${name}-${projectName}.melodicacct.workers.dev`],
    };
    previews.set(name, preview);
    return reply({ result: preview });
  };
  const list = (query) => {
    const size = Number(query.get("per_page"));
    assert.ok(size <= 100);
    const start = (Number(query.get("page")) - 1) * size;
    return reply({ result: [...previews.values()].slice(start, start + size) });
  };
  const create = (init) => {
    const { name, tags } = JSON.parse(init.body);
    for (const tag of tags) assert.match(tag, /^[^,&]{1,1024}$/u);
    return save(name, tags);
  };
  const change = (name, init) => {
    if (!previews.has(name)) return notFound();
    if (init.method === "PATCH") return save(name, JSON.parse(init.body).tags);
    assert.equal(init.method, "DELETE");
    previews.delete(name);
    return reply({});
  };
  return async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url);
    const at = pathname.indexOf(base);
    if (at === -1) return null;
    const [name, rest] = pathname
      .slice(at + base.length + 1)
      .split("/")
      .map(decodeURIComponent);
    if (!name) return init.method === "POST" ? create(init) : list(searchParams);
    if (rest !== "deployments") return change(name, init);
    if (!previews.has(name)) return notFound();
    await onDeployment(init);
    return reply({ result: { id: "ver-uuid-777", preview_name: name } });
  };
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
  expectedSha,
  bucketsMode,
  expectRedirects = false,
  expectedIntakeRelay = null,
  previews,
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
        return jsonOk({ enabled: scriptSubdomainEnabled, previews_enabled: true });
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
        await assertMockVersionRequest({ init, bucketsMode, expectedSha });
        return jsonOk({ id: "ver-uuid-777" });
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
  const previewsApi = buildPreviewsApi({
    projectName,
    previews,
    onDeployment: (init) =>
      assertMockPreviewDeployment({
        init,
        bucketsMode,
        expectRedirects,
        expectedSha,
        expectedIntakeRelay,
      }),
  });
  return async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET" });
    if (new URL(url).hostname.endsWith(".workers.dev")) {
      return new Response(null, {
        status: 302,
        headers: { location: "https://melodicacct.cloudflareaccess.com/cdn-cgi/access/login" },
      });
    }
    const response = await previewsApi(url, init);
    if (response) return response;
    const match = handlers.find(([suffix]) => url.endsWith(suffix));
    return match ? await match[1](init) : new Response("not found", { status: 404 });
  };
}

module.exports = { buildMockWorkersFetch };
