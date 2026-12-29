"use strict";

const { createSign } = require("node:crypto");

const REQUEST_TIMEOUT_MILLISECONDS = 30_000;
const PAGE_SIZE = 100;
const ATTEST_OPTION_KEYS = {
  "expected-app-slug": "EXPECTED_APP_SLUG",
  "expected-installation-id": "EXPECTED_INSTALLATION_ID",
  "expected-owner": "EXPECTED_OWNER",
  "trust-root-repositories": "TRUST_ROOT_REPOSITORIES",
  "source-repository": "SOURCE_REPOSITORY",
  "github-api-url": "GITHUB_API_URL",
};

function fail(message) {
  throw new Error(`Standards sync App attestation failed: ${message}`);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function resolveAttestEnv(env) {
  const resolved = { ...env };
  const rawOptions = env.OPTIONS_JSON;
  if (typeof rawOptions !== "string" || rawOptions.trim().length === 0) {
    return resolved;
  }
  let parsed;
  try {
    parsed = JSON.parse(rawOptions);
  } catch (error) {
    fail(`OPTIONS_JSON is not valid JSON: ${error.message}`);
  }
  if (!isRecord(parsed)) {
    fail("OPTIONS_JSON must be a JSON object");
  }
  for (const [key, value] of Object.entries(parsed)) {
    const envKey = ATTEST_OPTION_KEYS[key];
    if (!envKey) {
      fail(`OPTIONS_JSON contains unsupported key: ${key}`);
    }
    if (value !== null && value !== undefined) {
      resolved[envKey] = String(value);
    }
  }
  return resolved;
}

const byName = (left, right) => left.localeCompare(right);

function parseExpectedRepositories(json, namePattern) {
  let expected;
  try {
    expected = JSON.parse(json);
  } catch (error) {
    fail(`EXPECTED_REPOSITORIES is not valid JSON: ${error.message}`);
  }
  if (!Array.isArray(expected) || expected.length === 0) {
    fail("expected repository set must be a non-empty array");
  }
  const repositories = new Set();
  for (const repository of expected) {
    if (typeof repository !== "string" || !namePattern.test(repository)) {
      fail(`invalid expected repository: ${String(repository)}`);
    }
    if (repositories.has(repository)) {
      fail(`duplicate expected repository: ${repository}`);
    }
    repositories.add(repository);
  }
  return repositories;
}

function createAppJwt(clientId, privateKey) {
  const base64url = (value) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const unsignedJwt = `${base64url({ alg: "RS256", typ: "JWT" })}.${base64url({
    iat: now - 60,
    exp: now + 540,
    iss: clientId,
  })}`;
  const signer = createSign("RSA-SHA256");
  signer.update(unsignedJwt);
  signer.end();
  const normalizedPrivateKey = privateKey.includes("\n")
    ? privateKey
    : privateKey.replace(/\\n/gu, "\n");
  return `${unsignedJwt}.${signer.sign(normalizedPrivateKey).toString("base64url")}`;
}

async function readInstallation(url, jwt, { fetchImpl, abortSignalImpl }) {
  let response;
  try {
    response = await fetchImpl(url, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${jwt}`,
        "user-agent": "standards-sync-attestation",
        "x-github-api-version": "2026-03-10",
      },
      method: "GET",
      redirect: "error",
      signal: abortSignalImpl.timeout(REQUEST_TIMEOUT_MILLISECONDS),
    });
  } catch (error) {
    fail(`installation metadata request failed: ${error.message}`);
  }
  if (response.status !== 200) {
    fail(`installation metadata request failed with HTTP ${response.status}`);
  }
  let installation;
  try {
    installation = await response.json();
  } catch (error) {
    fail(`installation metadata response is not valid JSON: ${error.message}`);
  }
  if (!isRecord(installation)) {
    fail("installation metadata response is malformed");
  }
  return installation;
}

function checkInstallation(installation, { id, slug, owner }) {
  if (
    String(installation.id) !== id ||
    installation.app_slug !== slug ||
    installation.repository_selection !== "all" ||
    installation.target_type !== "Organization" ||
    installation.account?.login !== owner ||
    installation.suspended_at !== null
  ) {
    fail(
      "installation metadata does not match the approved active App with access to all repositories",
    );
  }
}

async function readRepositoryPage(github, page) {
  const response = await github.request("GET /installation/repositories", {
    page,
    per_page: PAGE_SIZE,
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2026-03-10",
    },
    request: { timeout: REQUEST_TIMEOUT_MILLISECONDS },
  });
  const data = response?.data;
  if (
    !isRecord(data) ||
    !Number.isSafeInteger(data.total_count) ||
    data.total_count < 0 ||
    !Array.isArray(data.repositories) ||
    data.repositories.length > PAGE_SIZE
  ) {
    fail(`repository page ${page} is malformed`);
  }
  return data;
}

function checkRepository(repository, page, { owner, namePattern }) {
  const id = repository?.id;
  const fullName = repository?.full_name;
  if (
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    typeof fullName !== "string" ||
    !namePattern.test(fullName) ||
    repository?.owner?.login !== owner
  ) {
    fail(`repository page ${page} contains a malformed or foreign entry`);
  }
}

function checkPageCount(data, page, { totalCount, readCount }) {
  if (data.total_count !== totalCount) {
    fail(`repository total_count changed on page ${page}`);
  }
  if (data.repositories.length === 0 && readCount < totalCount) {
    fail(`repository pagination ended early on page ${page}`);
  }
}

async function readRepositories(github, scope) {
  const seenIds = new Set();
  const repositories = new Map();
  let totalCount;
  for (let page = 1; ; page += 1) {
    const data = await readRepositoryPage(github, page);
    totalCount ??= data.total_count;
    checkPageCount(data, page, { totalCount, readCount: repositories.size });
    for (const repository of data.repositories) {
      checkRepository(repository, page, scope);
      const { id, full_name: fullName } = repository;
      if (seenIds.has(id) || repositories.has(fullName)) {
        fail(`repository page ${page} contains a duplicate entry`);
      }
      seenIds.add(id);
      repositories.set(fullName, repository);
    }
    if (repositories.size > totalCount) {
      fail(`repository pagination exceeded total_count on page ${page}`);
    }
    if (repositories.size === totalCount) return repositories;
    if (data.repositories.length < PAGE_SIZE) {
      fail(`repository page ${page} is incomplete`);
    }
  }
}

function describeUntargeted(untargeted, isPublic) {
  const named = untargeted.filter(isPublic);
  const hidden = untargeted.length - named.length;
  return [...named, ...(hidden > 0 ? [`${hidden} not public`] : [])].join(", ");
}

async function attestStandardsSyncApp({
  github,
  core,
  env = process.env,
  fetchImpl = globalThis.fetch,
  abortSignalImpl = globalThis.AbortSignal,
}) {
  const resolvedEnv = resolveAttestEnv(env);
  const required = (name) => {
    const value = resolvedEnv[name];
    if (typeof value !== "string" || value.length === 0) {
      fail(`${name} is missing`);
    }
    return value;
  };
  const expectedSlug = required("EXPECTED_APP_SLUG");
  const expectedInstallationId = required("EXPECTED_INSTALLATION_ID");
  const expectedOwner = required("EXPECTED_OWNER");
  const actualSlug = required("APP_SLUG");
  const actualInstallationId = required("INSTALLATION_ID");
  const privateKey = required("APP_PRIVATE_KEY");
  if (actualSlug !== expectedSlug) {
    fail(`token App slug ${actualSlug} does not equal ${expectedSlug}`);
  }
  if (actualInstallationId !== expectedInstallationId) {
    fail(`token installation ${actualInstallationId} does not equal ${expectedInstallationId}`);
  }
  const namePattern = new RegExp(
    `^${expectedOwner.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\/[A-Za-z0-9_.-]+$`,
    "u",
  );
  const expectedSet = parseExpectedRepositories(required("EXPECTED_REPOSITORIES"), namePattern);

  const jwt = createAppJwt(required("APP_CLIENT_ID"), privateKey);
  core.setSecret(jwt);
  const apiUrl = required("GITHUB_API_URL").replace(/\/+$/gu, "");
  const installation = await readInstallation(
    `${apiUrl}/app/installations/${encodeURIComponent(expectedInstallationId)}`,
    jwt,
    { fetchImpl, abortSignalImpl },
  );
  checkInstallation(installation, {
    id: expectedInstallationId,
    slug: expectedSlug,
    owner: expectedOwner,
  });

  const scope = { owner: expectedOwner, namePattern };
  const first = await readRepositories(github, scope);
  const second = await readRepositories(github, scope);
  const actual = [...second.keys()].sort(byName);
  if (JSON.stringify([...first.keys()].sort(byName)) !== JSON.stringify(actual)) {
    fail("repository access changed between consecutive observations");
  }
  const missing = [...expectedSet].filter((repository) => !second.has(repository)).sort(byName);
  const excess = actual.filter((repository) => !expectedSet.has(repository));
  const trustRoots = required("TRUST_ROOT_REPOSITORIES")
    .split(",")
    .map((name) => name.trim());
  const reachableTrustRoots = excess.filter((repository) => trustRoots.includes(repository));
  if (reachableTrustRoots.length > 0) {
    fail(
      `trust root ${reachableTrustRoots.join(", ")} is reachable on installation ${expectedInstallationId} but is no manifest target; restore its manifest entry before any sync runs`,
    );
  }
  const sourceRepository = required("SOURCE_REPOSITORY");
  const eitherRead = (name, matches) => [first, second].some((read) => matches(read.get(name)));
  const isArchived = (name) => eitherRead(name, (repository) => repository.archived);
  const isPublic = (name) => eitherRead(name, ({ visibility }) => visibility === "public");
  const untargeted = excess.filter(
    (repository) => repository !== sourceRepository && !isArchived(repository),
  );
  core.setOutput("unreachable-repositories", JSON.stringify(missing));
  if (missing.length > 0) {
    core.warning(
      `Standards sync App cannot reach manifest targets ${missing.join(", ")}; their sync jobs will fail.`,
    );
  }
  if (untargeted.length > 0) {
    core.warning(
      `Active repositories without shared files: ${describeUntargeted(untargeted, isPublic)}. Add each one to the sync manifest.`,
    );
  }
  core.info(
    `Attested ${expectedSet.size - missing.length} of ${expectedSet.size} manifest targets for ${expectedSlug} (active repositories outside the manifest: ${untargeted.length}).`,
  );
}

module.exports = { REQUEST_TIMEOUT_MILLISECONDS, attestStandardsSyncApp };
