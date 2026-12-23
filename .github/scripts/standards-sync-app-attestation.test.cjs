"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { spawnSync } = require("node:child_process");
const { generateKeyPairSync } = require("node:crypto");

const workflowPath = path.join(
  __dirname,
  "..",
  "workflows",
  "sync-standards.yml",
);
const workflow = fs.readFileSync(workflowPath, "utf8");
const attestActionDir = path.join(
  __dirname,
  "..",
  "actions",
  "attest-standards-sync-app",
);
const attestationSource = fs.readFileSync(
  path.join(attestActionDir, "attest.cjs"),
  "utf8",
);
const { attestStandardsSyncApp } = require(
  path.join(attestActionDir, "attest.cjs"),
);
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" });

function repositoryEntry(fullName, id) {
  return { id, full_name: fullName, owner: { login: "melodic-software" } };
}

function repository(name, id) {
  return repositoryEntry(`melodic-software/${name}`, id);
}

function expectedRepositories(count = 2) {
  return Array.from(
    { length: count },
    (_, index) => `melodic-software/repository-${index + 1}`,
  );
}

function pageOf(...repositories) {
  return [{ total_count: repositories.length, repositories }];
}

function repositoriesFrom(names) {
  return names.map((fullName, index) => repositoryEntry(fullName, index + 1));
}

function expectedAcrossPages(count) {
  const expected = expectedRepositories(count);
  return { expected, firstPage: repositoriesFrom(expected.slice(0, 100)) };
}

async function runAttestation({
  expected = expectedRepositories(),
  env = {},
  installation = {},
  metadataData,
  metadataJsonError,
  metadataRequestError,
  metadataStatus = 200,
  pages,
  snapshots,
  repositoryRequestError,
} = {}) {
  const originalEnvironment = { ...process.env };
  const calls = [];
  const metadataCalls = [];
  const abortTimeouts = [];
  const secrets = [];
  const info = [];
  const outputs = {};
  const warnings = [];
  let repositoryObservation = -1;
  const defaultPages = [
    {
      total_count: expected.length,
      repositories: repositoriesFrom(expected),
    },
  ];
  Object.assign(process.env, {
    APP_CLIENT_ID: "Iv23standards",
    APP_PRIVATE_KEY: privateKeyPem,
    APP_SLUG: "melodic-standards-sync",
    EXPECTED_APP_SLUG: "melodic-standards-sync",
    EXPECTED_INSTALLATION_ID: "144867070",
    EXPECTED_OWNER: "melodic-software",
    EXPECTED_REPOSITORIES: JSON.stringify(expected),
    GITHUB_API_URL: "https://api.github.com",
    INSTALLATION_ID: "144867070",
    TRUST_ROOT_REPOSITORIES: "melodic-software/azure-iac",
    SOURCE_REPOSITORY: "melodic-software/standards",
    ...env,
  });
  try {
    const github = {
      request: async (route, options) => {
        assert.equal(route, "GET /installation/repositories");
        assert.equal(
          options.headers.authorization,
          undefined,
          "inventory must rely on the Octokit installation-token auth hook",
        );
        const authenticatedOptions = {
          ...options,
          headers: {
            ...options.headers,
            authorization: "token installation-auth-hook",
          },
        };
        calls.push({ route, options: authenticatedOptions });
        if (repositoryRequestError) throw repositoryRequestError;
        if (options.page === 1) repositoryObservation += 1;
        const snapshotPages =
          snapshots?.[repositoryObservation] ?? pages ?? defaultPages;
        const page = snapshotPages[options.page - 1];
        assert.notEqual(page, undefined, `unexpected page ${options.page}`);
        return { data: page };
      },
    };
    const fetchMetadata = async (url, options) => {
      metadataCalls.push({ url, options });
      if (metadataRequestError) throw metadataRequestError;
      return {
        json: async () => {
          if (metadataJsonError) throw metadataJsonError;
          return metadataData === undefined
            ? {
                id: 144867070,
                app_slug: "melodic-standards-sync",
                repository_selection: "selected",
                target_type: "Organization",
                account: { login: "melodic-software" },
                suspended_at: null,
                ...installation,
              }
            : metadataData;
        },
        status: metadataStatus,
      };
    };
    const abortSignal = {
      timeout: (milliseconds) => {
        abortTimeouts.push(milliseconds);
        return { milliseconds };
      },
    };
    const core = {
      info: (message) => info.push(message),
      setOutput: (name, value) => {
        outputs[name] = value;
      },
      setSecret: (value) => secrets.push(value),
      warning: (message) => warnings.push(message),
    };
    await attestStandardsSyncApp({
      github,
      core,
      env: process.env,
      fetchImpl: fetchMetadata,
      abortSignalImpl: abortSignal,
    });
    return {
      abortTimeouts,
      calls,
      info,
      metadataCalls,
      outputs,
      secrets,
      warnings,
    };
  } finally {
    for (const name of Object.keys(process.env)) {
      if (!(name in originalEnvironment)) delete process.env[name];
    }
    Object.assign(process.env, originalEnvironment);
  }
}

test("attests JWT metadata and one exact repository page", async () => {
  const before = Math.floor(Date.now() / 1000);
  const result = await runAttestation();
  const after = Math.floor(Date.now() / 1000);
  assert.equal(result.metadataCalls.length, 1);
  assert.equal(result.calls.length, 2);
  assert.equal(
    result.metadataCalls[0].url,
    "https://api.github.com/app/installations/144867070",
  );
  const jwt = result.metadataCalls[0].options.headers.authorization.replace(
    /^Bearer /u,
    "",
  );
  assert.match(
    result.metadataCalls[0].options.headers.authorization,
    /^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u,
  );
  const [encodedHeader, encodedPayload] = jwt.split(".");
  assert.deepEqual(
    JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8")),
    { alg: "RS256", typ: "JWT" },
  );
  const payload = JSON.parse(
    Buffer.from(encodedPayload, "base64url").toString("utf8"),
  );
  assert.equal(payload.iss, "Iv23standards");
  assert.equal(payload.exp - payload.iat, 600);
  assert.ok(payload.iat >= before - 60 && payload.iat <= after - 60);
  assert.equal(
    result.metadataCalls[0].options.headers.authorization,
    `Bearer ${jwt}`,
  );
  assert.equal(
    result.metadataCalls[0].options.headers["user-agent"],
    "standards-sync-attestation",
  );
  assert.equal(
    result.metadataCalls[0].options.headers.accept,
    "application/vnd.github+json",
  );
  assert.equal(
    result.metadataCalls[0].options.headers["x-github-api-version"],
    "2026-03-10",
  );
  assert.deepEqual(result.abortTimeouts, [30_000]);
  assert.equal(result.metadataCalls[0].options.method, "GET");
  assert.equal(result.metadataCalls[0].options.redirect, "error");
  assert.deepEqual(result.metadataCalls[0].options.signal, {
    milliseconds: 30_000,
  });
  assert.deepEqual(result.calls[0].options.page, 1);
  assert.deepEqual(result.calls[0].options.per_page, 100);
  assert.deepEqual(result.calls[0].options.request, { timeout: 30_000 });
  assert.equal(
    result.calls[0].options.headers.authorization,
    "token installation-auth-hook",
  );
  assert.equal(
    result.calls[0].options.headers["x-github-api-version"],
    "2026-03-10",
  );
  assert.equal(result.secrets.length, 1, "derived JWT must be masked");
  assert.equal(result.secrets[0], jwt);
  assert.deepEqual(result.info, [
    "Attested 2 of 2 manifest targets for melodic-standards-sync (0 over-granted).",
  ]);
  assert.deepEqual(JSON.parse(result.outputs["unreachable-repositories"]), []);
  assert.deepEqual(result.warnings, []);
});

test("a manifest target the App cannot reach is reported unreachable, not a failed attestation", async () => {
  const result = await runAttestation({
    pages: pageOf(repository("repository-1", 1)),
  });
  assert.deepEqual(JSON.parse(result.outputs["unreachable-repositories"]), [
    "melodic-software/repository-2",
  ]);
  assert.equal(result.warnings.length, 1);
  assert.match(
    result.warnings[0],
    /cannot reach manifest targets melodic-software\/repository-2;/u,
  );
});

test("an extra selected repository is an over-grant finding, not a failed attestation", async () => {
  const result = await runAttestation({
    pages: pageOf(
      repository("repository-1", 1),
      repository("repository-2", 2),
      repository("excess", 3),
    ),
  });
  assert.deepEqual(JSON.parse(result.outputs["unreachable-repositories"]), []);
  assert.equal(result.warnings.length, 1);
  assert.match(
    result.warnings[0],
    /over-grant: melodic-software\/excess selected on installation 144867070/u,
  );
});

test("an over-grant that reaches azure-iac fails the whole attestation", async () => {
  await assert.rejects(
    runAttestation({
      pages: pageOf(
        repository("repository-1", 1),
        repository("repository-2", 2),
        repository("azure-iac", 3),
      ),
    }),
    /trust root melodic-software\/azure-iac is selected on installation 144867070/u,
  );
});

test("the workflow names azure-iac as a trust root", () => {
  const optionsMatch = workflow.match(
    /uses: \$\/\.github\/actions\/attest-standards-sync-app[\s\S]*?options-json: '([^']+)'/u,
  );
  assert.ok(optionsMatch, "attest step must pass options-json");
  const options = JSON.parse(optionsMatch[1]);
  assert.equal(
    options["trust-root-repositories"],
    "melodic-software/azure-iac",
  );
});

test("the attest action passes the calling repository as the sync source", () => {
  const actionYaml = fs.readFileSync(
    path.join(attestActionDir, "action.yml"),
    "utf8",
  );
  assert.match(
    actionYaml,
    /SOURCE_REPOSITORY: \$\{\{ github\.repository \}\}\n/u,
  );
});

test("OPTIONS_JSON populates attestation policy and rejects invalid payloads", async () => {
  const result = await runAttestation({
    env: {
      EXPECTED_APP_SLUG: "",
      EXPECTED_INSTALLATION_ID: "",
      EXPECTED_OWNER: "",
      TRUST_ROOT_REPOSITORIES: "",
      OPTIONS_JSON: JSON.stringify({
        "expected-app-slug": "melodic-standards-sync",
        "expected-installation-id": "144867070",
        "expected-owner": "melodic-software",
        "trust-root-repositories": "melodic-software/azure-iac",
      }),
    },
  });
  assert.deepEqual(JSON.parse(result.outputs["unreachable-repositories"]), []);
  await assert.rejects(
    runAttestation({ env: { OPTIONS_JSON: "{bad json" } }),
    /OPTIONS_JSON is not valid JSON/u,
  );
  await assert.rejects(
    runAttestation({
      env: { OPTIONS_JSON: JSON.stringify({ unknown: "value" }) },
    }),
    /OPTIONS_JSON contains unsupported key: unknown/u,
  );
});

test("the selected sync source is expected access, not an over-grant", async () => {
  const result = await runAttestation({
    pages: pageOf(
      repository("repository-1", 1),
      repository("repository-2", 2),
      repository("standards", 3),
    ),
  });
  assert.deepEqual(JSON.parse(result.outputs["unreachable-repositories"]), []);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.info, [
    "Attested 2 of 2 manifest targets for melodic-standards-sync (0 over-granted; sync source melodic-software/standards selected as expected).",
  ]);
});

test("a trust root fails the attestation even as the sync source", async () => {
  await assert.rejects(
    runAttestation({
      env: { SOURCE_REPOSITORY: "melodic-software/azure-iac" },
      pages: pageOf(
        repository("repository-1", 1),
        repository("repository-2", 2),
        repository("azure-iac", 3),
      ),
    }),
    /trust root melodic-software\/azure-iac is selected on installation 144867070/u,
  );
});

test("excess beside the sync source is still an over-grant", async () => {
  const result = await runAttestation({
    pages: pageOf(
      repository("repository-1", 1),
      repository("repository-2", 2),
      repository("standards", 3),
      repository("excess", 4),
    ),
  });
  assert.equal(result.warnings.length, 1);
  assert.match(
    result.warnings[0],
    /over-grant: melodic-software\/excess selected on installation 144867070/u,
  );
  assert.doesNotMatch(result.warnings[0], /melodic-software\/standards/u);
  assert.deepEqual(result.info, [
    "Attested 2 of 2 manifest targets for melodic-standards-sync (1 over-granted; sync source melodic-software/standards selected as expected).",
  ]);
});

test("equal-count access with one swap reports both the unreachable target and the over-grant", async () => {
  const result = await runAttestation({
    pages: pageOf(repository("repository-1", 1), repository("excess", 2)),
  });
  assert.deepEqual(JSON.parse(result.outputs["unreachable-repositories"]), [
    "melodic-software/repository-2",
  ]);
  assert.equal(result.warnings.length, 2);
  assert.ok(
    result.warnings.some((message) =>
      /over-grant: melodic-software\/excess/u.test(message),
    ),
  );
});

test("paginates past the manifest size when the App holds more repositories", async () => {
  const expected = expectedRepositories(2);
  const installed = [...expected];
  for (let index = 1; installed.length < 101; index += 1) {
    installed.push(`melodic-software/extra-${index}`);
  }
  const all = repositoriesFrom(installed);
  const result = await runAttestation({
    expected,
    pages: [
      { total_count: 101, repositories: all.slice(0, 100) },
      { total_count: 101, repositories: all.slice(100) },
    ],
  });
  assert.equal(result.calls.length, 4, "two pages read twice");
  assert.deepEqual(JSON.parse(result.outputs["unreachable-repositories"]), []);
  assert.equal(
    result.warnings.length,
    1,
    "one annotation for every excess repository",
  );
  assert.match(result.warnings[0], /extra-1, .*extra-99 selected/u);
});

test("paginates a full exact repository set", async () => {
  const { expected, firstPage } = expectedAcrossPages(101);
  const secondPage = [repositoryEntry(expected[100], 101)];
  const result = await runAttestation({
    expected,
    pages: [
      { total_count: 101, repositories: firstPage },
      { total_count: 101, repositories: secondPage },
    ],
  });
  assert.equal(result.metadataCalls.length, 1);
  assert.equal(result.calls.length, 4);
});

test("accepts the escaped-newline private-key form used by the token action", async () => {
  const result = await runAttestation({
    env: { APP_PRIVATE_KEY: privateKeyPem.replace(/\n/gu, "\\n") },
  });
  assert.equal(result.metadataCalls.length, 1);
  assert.equal(result.outputs["unreachable-repositories"], "[]");
});

for (const [name, options, pattern] of [
  [
    "missing private key before API access",
    {
      env: { APP_PRIVATE_KEY: "" },
      metadataRequestError: new Error("network must not run"),
    },
    /APP_PRIVATE_KEY is missing/u,
  ],
  [
    "malformed metadata envelope",
    { metadataData: null },
    /metadata response is malformed/u,
  ],
  [
    "non-success metadata response",
    {
      metadataStatus: 403,
      repositoryRequestError: new Error("inventory must not run"),
    },
    /metadata request failed with HTTP 403/u,
  ],
  [
    "invalid metadata JSON",
    {
      metadataJsonError: new Error("invalid JSON"),
      repositoryRequestError: new Error("inventory must not run"),
    },
    /metadata response is not valid JSON: invalid JSON/u,
  ],
  [
    "wrong App slug before API access",
    {
      env: { APP_SLUG: "wrong-app" },
      metadataRequestError: new Error("network must not run"),
    },
    /token App slug/u,
  ],
  [
    "wrong installation before API access",
    {
      env: { INSTALLATION_ID: "1" },
      metadataRequestError: new Error("network must not run"),
    },
    /token installation/u,
  ],
  [
    "malformed expected JSON",
    { env: { EXPECTED_REPOSITORIES: "{" } },
    /not valid JSON/u,
  ],
  ["empty expected set", { expected: [] }, /non-empty array/u],
  [
    "duplicate expected repository",
    {
      expected: [
        "melodic-software/repository-1",
        "melodic-software/repository-1",
      ],
    },
    /duplicate expected repository/u,
  ],
  [
    "foreign expected owner",
    { expected: ["other/repository-1"] },
    /invalid expected repository/u,
  ],
  [
    "nested expected repository path",
    { expected: ["melodic-software/group/repository-1"] },
    /invalid expected repository/u,
  ],
  [
    "all-repositories installation",
    { installation: { repository_selection: "all" } },
    /metadata does not match/u,
  ],
  [
    "wrong metadata installation",
    { installation: { id: 1 } },
    /metadata does not match/u,
  ],
  [
    "wrong metadata App slug",
    { installation: { app_slug: "wrong-app" } },
    /metadata does not match/u,
  ],
  [
    "wrong metadata target type",
    { installation: { target_type: "User" } },
    /metadata does not match/u,
  ],
  [
    "wrong metadata account",
    { installation: { account: { login: "other" } } },
    /metadata does not match/u,
  ],
  [
    "suspended installation",
    { installation: { suspended_at: "2026-07-15T00:00:00Z" } },
    /metadata does not match/u,
  ],
  [
    "malformed repository page",
    { pages: [{ total_count: "2", repositories: [] }] },
    /page 1 is malformed/u,
  ],
  [
    "foreign repository entry",
    {
      pages: pageOf(repository("repository-1", 1), {
        id: 2,
        full_name: "other/repository-2",
        owner: { login: "other" },
      }),
    },
    /malformed or foreign entry/u,
  ],
]) {
  test(`fails closed on ${name}`, async () => {
    await assert.rejects(runAttestation(options), pattern);
  });
}

test("fails closed on duplicate entries across pages", async () => {
  const { expected, firstPage } = expectedAcrossPages(101);
  await assert.rejects(
    runAttestation({
      expected,
      pages: [
        { total_count: 101, repositories: firstPage },
        { total_count: 101, repositories: [firstPage[0]] },
      ],
    }),
    /duplicate entry/u,
  );
});

for (const [name, duplicate] of [
  ["repository ID", repositoryEntry("melodic-software/repository-101", 1)],
  [
    "repository full name",
    repositoryEntry("melodic-software/repository-1", 101),
  ],
]) {
  test(`fails closed on a duplicate ${name}`, async () => {
    const { expected, firstPage } = expectedAcrossPages(101);
    await assert.rejects(
      runAttestation({
        expected,
        pages: [
          { total_count: 101, repositories: firstPage },
          { total_count: 101, repositories: [duplicate] },
        ],
      }),
      /duplicate entry/u,
    );
  });
}

test("fails closed when total_count changes", async () => {
  const { expected, firstPage } = expectedAcrossPages(101);
  await assert.rejects(
    runAttestation({
      expected,
      pages: [
        { total_count: 101, repositories: firstPage },
        {
          total_count: 102,
          repositories: [repositoryEntry(expected[100], 101)],
        },
      ],
    }),
    /total_count changed/u,
  );
});

test("fails closed when equal-count access changes between observations", async () => {
  const first = pageOf(
    repository("repository-1", 1),
    repository("repository-2", 2),
  );
  const second = pageOf(
    repository("repository-1", 1),
    repository("replacement", 3),
  );
  await assert.rejects(
    runAttestation({ snapshots: [first, second] }),
    /changed between consecutive observations/u,
  );
});

test("fails closed on an incomplete page", async () => {
  const expected = expectedRepositories(101);
  await assert.rejects(
    runAttestation({
      expected,
      pages: [
        {
          total_count: 101,
          repositories: repositoriesFrom(expected.slice(0, 99)),
        },
      ],
    }),
    /page 1 is incomplete/u,
  );
});

test("fails closed on metadata API failures", async () => {
  await assert.rejects(
    runAttestation({
      metadataRequestError: new Error("API unavailable"),
      repositoryRequestError: new Error("inventory must not run"),
    }),
    /metadata request failed: API unavailable/u,
  );
});

test("fails closed on repository inventory API failure", async () => {
  await assert.rejects(
    runAttestation({
      repositoryRequestError: new Error("repository API unavailable"),
    }),
    /repository API unavailable/u,
  );
});

test("workflow gates every target mutation behind full-manifest attestation", () => {
  const beforeSync = workflow.match(/^([\s\S]*?)\n {2}sync:\n/u)?.[1];
  const attest = workflow.match(/\n {2}attest:\n([\s\S]*?)\n {2}sync:\n/u)?.[1];
  const sync = workflow.match(/\n {2}sync:\n([\s\S]*)$/u)?.[1];
  assert.ok(beforeSync);
  assert.ok(attest);
  assert.ok(sync);
  assert.match(
    workflow,
    /expected-repositories: \$\{\{ steps\.build\.outputs\.expected-repositories \}\}/u,
  );
  assert.match(workflow, /uses: \$\/\.github\/actions\/build-sync-matrix/u);
  const buildMatrixSource = fs.readFileSync(
    path.join(__dirname, "..", "actions", "build-sync-matrix", "build.ts"),
    "utf8",
  );
  const fullCall = buildMatrixSource.match(
    /const full = spawn\(([\s\S]*?)\);/u,
  )?.[1];
  assert.ok(fullCall, "build-sync-matrix must compute full manifest matrix");
  assert.match(fullCall, /"distribution\/sync-manifest\.sh"/u);
  assert.doesNotMatch(fullCall, /--targets/u);
  assert.match(attest, /needs: build-sync-matrix/u);
  assert.match(attest, /if: \$\{\{ !inputs\.dry-run \}\}/u);
  assert.match(attest, /owner: melodic-software/u);
  assert.match(attest, /permission-metadata: read/u);
  assert.doesNotMatch(attest, /permission-contents:/u);
  assert.match(
    attest,
    /uses: \$\/\.github\/actions\/attest-standards-sync-app/u,
  );
  assert.match(attestationSource, /await fetchImpl\(/u);
  assert.match(
    attestationSource,
    /abortSignalImpl\.timeout\(REQUEST_TIMEOUT_MILLISECONDS\)/u,
  );
  assert.doesNotMatch(
    attestationSource,
    /github\.request\(\s*['"]GET \/app\/installations/u,
  );
  assert.doesNotMatch(attest, /^\s+repositories:/mu);
  assert.doesNotMatch(
    attest,
    /Check out target|create-pull-request|permission-contents: write/u,
  );
  assert.doesNotMatch(
    beforeSync,
    /Check out target|(?:path|working-directory): \.target|cd \.target|sync-manifest\.sh apply|create-pull-request|permission-contents: write/u,
  );
  assert.match(sync, /needs: \[build-sync-matrix, attest\]/u);
  assert.match(sync, /repositories: \$\{\{ matrix\.repo_name \}\}/u);
  assert.match(sync, /permission-contents: write/u);
  assert.match(sync, /name: Check out target/u);
  assert.match(sync, /uses: \$\/\.github\/actions\/publish-sync-pr/u);
  assert.match(
    attest,
    /unreachable-repositories: \$\{\{ steps\.attestation\.outputs\.unreachable-repositories \}\}/u,
  );
});

const targetGateScript = path.join(
  __dirname,
  "..",
  "actions",
  "check-sync-target-access",
  "check.ts",
);

function extractTargetGate() {
  const lines = workflow.split(/\r?\n/u);
  const stepIndex = lines.findIndex((line) =>
    line.includes("- name: Require App access to this target"),
  );
  assert.notEqual(stepIndex, -1, "per-target access gate must exist");
  const nextStepIndex = lines.findIndex(
    (line, index) => index > stepIndex && /^ {6}- name:/u.test(line),
  );
  const block = lines
    .slice(stepIndex, nextStepIndex === -1 ? lines.length : nextStepIndex)
    .join("\n");
  return { block };
}

function runTargetGate(target, unreachable) {
  return spawnSync(process.execPath, [targetGateScript], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, TARGET: target, UNREACHABLE: unreachable },
  });
}

test("the per-target gate is the sync job's first step and reads the attest output", () => {
  const sync = workflow.match(/\n {2}sync:\n([\s\S]*)$/u)?.[1] ?? "";
  assert.match(
    sync,
    /steps:\n {6}- name: Require App access to this target\n/u,
  );
  const { block } = extractTargetGate();
  assert.match(block, /uses: \$\/\.github\/actions\/check-sync-target-access/u);
  assert.match(
    block,
    /unreachable: \$\{\{ needs\.attest\.outputs\.unreachable-repositories \}\}/u,
  );
  assert.match(block, /target: \$\{\{ matrix\.repo \}\}/u);
});

test("an unreachable target fails only its own sync job", () => {
  const unreachable = JSON.stringify(["melodic-software/claude-code-plugins"]);
  const blocked = runTargetGate(
    "melodic-software/claude-code-plugins",
    unreachable,
  );
  assert.equal(blocked.status, 1);
  assert.match(
    blocked.stdout,
    /::error::.*cannot reach melodic-software\/claude-code-plugins/u,
  );
  const other = runTargetGate("melodic-software/dotfiles", unreachable);
  assert.equal(other.status, 0, other.stdout + other.stderr);
});

test("the per-target gate fails closed without an attest list", () => {
  const result = runTargetGate("melodic-software/dotfiles", "");
  assert.equal(result.status, 1);
  assert.match(result.stdout, /no unreachable-repositories list/u);
});
