import { accountUrl, fetchCloudflareJson, UPLOAD_TIMEOUT_MS } from "./cloudflare-api.mjs";

const PAGE_SIZE = 100;
const ADDRESS_CHECKS = 7;
const ADDRESS_CHECK_INTERVAL_MS = 15_000;
const LOGIN_CHECKS = 4;
const LOGIN_CHECK_INTERVAL_MS = 5000;
const LOGIN_HOST_SUFFIX = ".cloudflareaccess.com";
const JSON_HEADERS = { "content-type": "application/json" };
const RECORD_TAGS = Object.freeze({
  repository: "repository",
  targetNumber: "target",
  documentName: "document",
  workflow: "workflow",
});

function previewsUrl(connection) {
  return `${accountUrl(connection)}/workers/workers/${encodeURIComponent(connection.projectName)}/previews`;
}

function call({ apiToken, fetchImpl }, request) {
  return fetchCloudflareJson({ token: apiToken, fetchImpl, ...request });
}

function toTags(record) {
  return Object.entries(RECORD_TAGS)
    .filter(([key]) => (record[key] ?? "") !== "")
    .map(([key, tag]) => `${tag}=${encodeURIComponent(record[key])}`);
}

function toRecord(preview) {
  const tags = new Map(
    (preview.tags ?? []).map((tag) => {
      const [key, ...value] = tag.split("=");
      return [key, value.join("=")];
    }),
  );
  const read = (key) => decodeURIComponent(tags.get(RECORD_TAGS[key]) ?? "");
  return {
    alias: preview.name,
    url: preview.urls?.[0] ?? "",
    repository: read("repository"),
    targetNumber: Number(read("targetNumber")) || null,
    documentName: read("documentName"),
    workflow: read("workflow"),
  };
}

export async function listPreviews(connection) {
  const previews = [];
  for (let page = 1; ; page += 1) {
    const query = new URLSearchParams({
      page: String(page),
      per_page: String(PAGE_SIZE),
      order_by: "created_on",
      order: "asc",
    });
    const result = await call(connection, { url: `${previewsUrl(connection)}?${query}` });
    if (!Array.isArray(result)) throw new Error("Cloudflare returned no list of previews");
    previews.push(...result);
    if (result.length < PAGE_SIZE) return previews.map(toRecord);
  }
}

function findProtectedUrl(urls, { projectName, alias }) {
  const isProtected = (url) => {
    const { hostname } = new URL(url);
    return hostname.startsWith(`${alias}-${projectName}.`) && hostname.endsWith(".workers.dev");
  };
  const [url, ...others] = urls ?? [];
  if (url === undefined) {
    throw new Error(
      `Worker "${projectName}" has no workers.dev address for preview "${alias}"; turn on its preview URLs`,
    );
  }
  const unexpected = [url, ...others].find((one) => !isProtected(one));
  if (unexpected !== undefined) {
    throw new Error(
      `Preview "${alias}" would also answer at ${unexpected}, outside the workers.dev login`,
    );
  }
  return url;
}

export async function savePreview(connection, { alias, record, exists }) {
  const base = previewsUrl(connection);
  const tags = toTags(record);
  const preview = await call(connection, {
    url: exists ? `${base}/${encodeURIComponent(alias)}` : `${base}?ignore_base_config=true`,
    method: exists ? "PATCH" : "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ name: alias, tags }),
  });
  return findProtectedUrl(preview?.urls, { projectName: connection.projectName, alias });
}

export async function createPreviewDeployment(connection, { alias, metadata, modules }) {
  const form = new FormData();
  form.append("metadata", JSON.stringify(metadata));
  for (const { name, type, content } of modules) {
    form.append("files", new Blob([content], { type }), name);
  }
  const deployment = await call(connection, {
    url: `${previewsUrl(connection)}/${encodeURIComponent(alias)}/deployments`,
    method: "POST",
    body: form,
    timeoutMs: UPLOAD_TIMEOUT_MS,
  });
  const deploymentId = typeof deployment?.id === "string" ? deployment.id.trim() : "";
  if (!deploymentId) throw new Error("Cloudflare preview deployment response missing id");
  return { deploymentId, urls: deployment.urls };
}

export async function deletePreview(connection, { alias }) {
  await call(connection, {
    url: `${previewsUrl(connection)}/${encodeURIComponent(alias)}`,
    method: "DELETE",
  });
}

async function asksForLogin(url, fetchImpl) {
  const { headers } = await fetchImpl(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  }).catch(() => ({ headers: new Headers() }));
  const target = headers.get("location");
  return target !== null && new URL(target, url).hostname.endsWith(LOGIN_HOST_SUFFIX);
}

export async function requireLogin({ url, fetchImpl, wait }) {
  for (let check = 1; !(await asksForLogin(url, fetchImpl)); check += 1) {
    if (check === LOGIN_CHECKS) {
      throw new Error(`${url} does not ask for a login`);
    }
    await wait(LOGIN_CHECK_INTERVAL_MS);
  }
}

export async function deleteUnlessBehindLogin(connection, { alias, urls, wait }) {
  try {
    if (!Array.isArray(urls) || urls.length === 0) {
      throw new Error(`Cloudflare named no address for the deployment of "${alias}"`);
    }
    for (const url of urls) {
      await requireLogin({ url, fetchImpl: connection.fetchImpl, wait });
    }
  } catch (error) {
    await deletePreview(connection, { alias }).catch((failure) => {
      throw new Error(`${error.message}, and it could not be deleted: ${failure.message}`);
    });
    throw error;
  }
}

async function readAddressState(url, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(url, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
  } catch {
    return "unknown";
  }
  const { status, headers } = response;
  if (status === 404) return "gone";
  const redirect = headers.get("location");
  const leavesSite = redirect !== null && new URL(redirect, url).host !== new URL(url).host;
  return status < 400 && !leavesSite ? "reachable" : "unknown";
}

export async function checkDeletedAddress({ url, fetchImpl, wait }) {
  let state = await readAddressState(url, fetchImpl);
  for (let check = 1; state === "reachable" && check < ADDRESS_CHECKS; check += 1) {
    await wait(ADDRESS_CHECK_INTERVAL_MS);
    state = await readAddressState(url, fetchImpl);
  }
  return state;
}
