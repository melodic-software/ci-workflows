"use strict";

const { createSign } = require("node:crypto");

const REQUEST_TIMEOUT_MILLISECONDS = 30_000;
const ATTEST_OPTION_KEYS = {
  "expected-app-slug": "EXPECTED_APP_SLUG",
  "expected-installation-id": "EXPECTED_INSTALLATION_ID",
  "expected-owner": "EXPECTED_OWNER",
  "trust-root-repositories": "TRUST_ROOT_REPOSITORIES",
  "source-repository": "SOURCE_REPOSITORY",
  "github-api-url": "GITHUB_API_URL",
};

function resolveAttestEnv(env, fail) {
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
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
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

async function attestStandardsSyncApp({
  github,
  core,
  env = process.env,
  fetchImpl = globalThis.fetch,
  abortSignalImpl = globalThis.AbortSignal,
}) {
  const fail = (message) => {
    throw new Error(`Standards sync App attestation failed: ${message}`);
  };
  const resolvedEnv = resolveAttestEnv(env, fail);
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

  let expected;
  try {
    expected = JSON.parse(required("EXPECTED_REPOSITORIES"));
  } catch (error) {
    fail(`EXPECTED_REPOSITORIES is not valid JSON: ${error.message}`);
  }
  if (!Array.isArray(expected) || expected.length === 0) {
    fail("expected repository set must be a non-empty array");
  }
  const repositoryNamePattern = new RegExp(
    `^${expectedOwner.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\/[A-Za-z0-9_.-]+$`,
    "u",
  );
  const expectedSet = new Set();
  for (const repository of expected) {
    if (typeof repository !== "string" || !repositoryNamePattern.test(repository)) {
      fail(`invalid expected repository: ${String(repository)}`);
    }
    if (expectedSet.has(repository)) {
      fail(`duplicate expected repository: ${repository}`);
    }
    expectedSet.add(repository);
  }

  const base64url = (value) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const unsignedJwt = `${base64url({ alg: "RS256", typ: "JWT" })}.${base64url({
    iat: now - 60,
    exp: now + 540,
    iss: required("APP_CLIENT_ID"),
  })}`;
  const signer = createSign("RSA-SHA256");
  signer.update(unsignedJwt);
  signer.end();
  const normalizedPrivateKey = privateKey.includes("\n")
    ? privateKey
    : privateKey.replace(/\\n/gu, "\n");
  const jwt = `${unsignedJwt}.${signer.sign(normalizedPrivateKey).toString("base64url")}`;
  core.setSecret(jwt);

  const apiUrl = required("GITHUB_API_URL").replace(/\/+$/gu, "");
  let appResponse;
  try {
    appResponse = await fetchImpl(
      `${apiUrl}/app/installations/${encodeURIComponent(expectedInstallationId)}`,
      {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${jwt}`,
          "user-agent": "standards-sync-attestation",
          "x-github-api-version": "2026-03-10",
        },
        method: "GET",
        redirect: "error",
        signal: abortSignalImpl.timeout(REQUEST_TIMEOUT_MILLISECONDS),
      },
    );
  } catch (error) {
    fail(`installation metadata request failed: ${error.message}`);
  }
  if (appResponse.status !== 200) {
    fail(`installation metadata request failed with HTTP ${appResponse.status}`);
  }
  let installation;
  try {
    installation = await appResponse.json();
  } catch (error) {
    fail(`installation metadata response is not valid JSON: ${error.message}`);
  }
  if (!installation || typeof installation !== "object" || Array.isArray(installation)) {
    fail("installation metadata response is malformed");
  }
  if (
    String(installation.id) !== expectedInstallationId ||
    installation.app_slug !== expectedSlug ||
    installation.repository_selection !== "all" ||
    installation.target_type !== "Organization" ||
    installation.account?.login !== expectedOwner ||
    installation.suspended_at !== null
  ) {
    fail(
      "installation metadata does not match the approved active App with access to all repositories",
    );
  }

  const archived = new Set();
  const publicNames = new Set();
  const readRepositorySnapshot = async () => {
    const seenIds = new Set();
    const snapshot = new Set();
    let totalCount;
    let maximumPages = 1;
    for (let page = 1; page <= maximumPages; page += 1) {
      const response = await github.request("GET /installation/repositories", {
        page,
        per_page: 100,
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": "2026-03-10",
        },
        request: { timeout: REQUEST_TIMEOUT_MILLISECONDS },
      });
      const data = response?.data;
      if (
        !data ||
        typeof data !== "object" ||
        Array.isArray(data) ||
        !Number.isSafeInteger(data.total_count) ||
        data.total_count < 0 ||
        !Array.isArray(data.repositories) ||
        data.repositories.length > 100
      ) {
        fail(`repository page ${page} is malformed`);
      }
      if (totalCount === undefined) {
        totalCount = data.total_count;
        maximumPages = Math.max(1, Math.ceil(totalCount / 100));
      } else if (data.total_count !== totalCount) {
        fail(`repository total_count changed on page ${page}`);
      }
      if (data.repositories.length === 0 && snapshot.size < totalCount) {
        fail(`repository pagination ended early on page ${page}`);
      }
      for (const repository of data.repositories) {
        const id = repository?.id;
        const fullName = repository?.full_name;
        if (
          !Number.isSafeInteger(id) ||
          id <= 0 ||
          typeof fullName !== "string" ||
          !repositoryNamePattern.test(fullName) ||
          repository?.owner?.login !== expectedOwner
        ) {
          fail(`repository page ${page} contains a malformed or foreign entry`);
        }
        if (seenIds.has(id) || snapshot.has(fullName)) {
          fail(`repository page ${page} contains a duplicate entry`);
        }
        seenIds.add(id);
        snapshot.add(fullName);
        if (repository.archived) {
          archived.add(fullName);
        }
        if (repository.visibility === "public") {
          publicNames.add(fullName);
        }
      }
      if (snapshot.size > totalCount) {
        fail(`repository pagination exceeded total_count on page ${page}`);
      }
      if (snapshot.size === totalCount) {
        break;
      }
      if (data.repositories.length < 100) {
        fail(`repository page ${page} is incomplete`);
      }
    }
    return [...snapshot].sort(byName);
  };

  const firstSnapshot = await readRepositorySnapshot();
  const secondSnapshot = await readRepositorySnapshot();
  if (JSON.stringify(firstSnapshot) !== JSON.stringify(secondSnapshot)) {
    fail("repository access changed between consecutive observations");
  }
  const actualSet = new Set(secondSnapshot);
  const missing = [...expectedSet].filter((repository) => !actualSet.has(repository)).sort(byName);
  const excess = secondSnapshot.filter((repository) => !expectedSet.has(repository));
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
  const untargeted = excess.filter(
    (repository) => repository !== sourceRepository && !archived.has(repository),
  );
  core.setOutput("unreachable-repositories", JSON.stringify(missing));
  if (missing.length > 0) {
    core.warning(
      `Standards sync App cannot reach manifest targets ${missing.join(", ")}; their sync jobs will fail.`,
    );
  }
  if (untargeted.length > 0) {
    const named = untargeted.filter((repository) => publicNames.has(repository));
    const hidden = untargeted.length - named.length;
    const list = [...named, ...(hidden > 0 ? [`${hidden} not public`] : [])].join(", ");
    core.warning(
      `Active repositories without shared files: ${list}. Add each one to the sync manifest.`,
    );
  }
  core.info(
    `Attested ${expectedSet.size - missing.length} of ${expectedSet.size} manifest targets for ${expectedSlug} (active repositories outside the manifest: ${untargeted.length}).`,
  );
}

module.exports = { REQUEST_TIMEOUT_MILLISECONDS, attestStandardsSyncApp };
