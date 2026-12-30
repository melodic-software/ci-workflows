"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
const { noOpenPrs, writableCheckout } = require("./admission-fixtures.cjs");

test("countOpenPullRequests leaves out an outsider's fork across pages", async () => {
  const { countOpenPullRequests } = await import("./prepare.mjs");
  const page1 = Array.from({ length: 100 }, (_, i) => ({
    head: {
      ref: i === 0 ? "automation/ad-hoc-perf-hill-climb-1" : `feat/other-${i}`,
      repo: { full_name: i === 0 ? "evil-fork/ci-workflows" : "melodic-software/ci-workflows" },
    },
  }));
  const page2 = [
    {
      head: {
        ref: "automation/ad-hoc-perf-hill-climb-2",
        repo: { full_name: "melodic-software/ci-workflows" },
      },
    },
  ];
  const pages = [];
  const count = await countOpenPullRequests({
    apiUrl: "https://api.github.com",
    token: "tok",
    repository: "melodic-software/ci-workflows",
    capability: "perf-hill-climb",
    limit: 1,
    fetchImpl: async (url) => {
      pages.push(url);
      return { ok: true, json: async () => (url.endsWith("page=1") ? page1 : page2) };
    },
  });
  assert.equal(pages.length, 2);
  assert.equal(count, 1);
});

test("prepare.mjs enforces maxOpenPrs=1 when broker is configured and skips cap check without broker", async () => {
  const { runPrepare } = await import("./prepare.mjs");
  const root = makeTemporaryDirectory("ad-hoc-cap-");
  const outputFile = path.join(root, "github-output");
  fs.writeFileSync(outputFile, "");

  let called = 0;
  const countOpenPrs = async () => {
    called += 1;
    return 1;
  };
  const skipped = await runPrepare({
    env: {
      GITHUB_WORKSPACE: writableCheckout(),
      EVENT_NAME: "schedule",
      CAPABILITY: "perf-hill-climb",
      MODE: "draft-pr",
      BASE_BRANCH: "main",
      DEFAULT_BRANCH: "main",
      HEAD_SHA: "b".repeat(40),
      BROKER_URL: "https://broker.example",
      BROKER_AUDIENCE: "lanes",
      GITHUB_REPOSITORY: "melodic-software/ci-workflows",
      GITHUB_RUN_ID: "888",
      GITHUB_RUN_ATTEMPT: "1",
      MAX_OPEN_PRS: "5",
      CONTEXT_DIR: path.join(root, "ctx"),
      GITHUB_OUTPUT: outputFile,
    },
    countOpenPrs,
  });
  assert.equal(called, 1);
  assert.equal(skipped.outputs["should-run"], "false");

  const noBrokerCtx = path.join(root, "ctx2");
  const noBroker = await runPrepare({
    env: {
      EVENT_NAME: "schedule",
      CAPABILITY: "perf-hill-climb",
      MODE: "draft-pr",
      BASE_BRANCH: "main",
      DEFAULT_BRANCH: "main",
      HEAD_SHA: "b".repeat(40),
      GITHUB_REPOSITORY: "melodic-software/ci-workflows",
      GITHUB_RUN_ID: "889",
      GITHUB_RUN_ATTEMPT: "1",
      CONTEXT_DIR: noBrokerCtx,
      GITHUB_OUTPUT: outputFile,
    },
    countOpenPrs,
  });
  assert.equal(called, 1, "must not query pulls API when no broker is configured");
  assert.equal(noBroker.outputs["should-run"], "false");
  assert.equal(noBroker.outputs["can-publish"], "false");
  assert.match(noBroker.outputs["skip-reason"], /broker-not-configured/u);
  assert.equal(fs.existsSync(noBrokerCtx), false, "fail-fast must not stage context files");

  const prNoBroker = await runPrepare({
    env: {
      EVENT_NAME: "workflow_dispatch",
      CAPABILITY: "simplify-code",
      MODE: "pr",
      HOLD: "true",
      BASE_BRANCH: "main",
      DEFAULT_BRANCH: "main",
      HEAD_SHA: "b".repeat(40),
      GITHUB_REPOSITORY: "melodic-software/ci-workflows",
      GITHUB_RUN_ID: "890",
      GITHUB_RUN_ATTEMPT: "1",
      CONTEXT_DIR: path.join(root, "ctx3"),
      GITHUB_OUTPUT: outputFile,
    },
  });
  assert.equal(prNoBroker.outputs["should-run"], "false");
  assert.equal(prNoBroker.outputs["can-publish"], "false");
  assert.equal(prNoBroker.outputs.mode, "pr");
  assert.equal(prNoBroker.outputs.hold, "true");
  assert.match(prNoBroker.outputs["skip-reason"], /broker-not-configured/u);
});

test("prepare.mjs strictly validates hold option values and rejects malformed truthy/non-boolean values", async () => {
  const { runPrepare } = await import("./prepare.mjs");
  const baseEnv = {
    GITHUB_WORKSPACE: writableCheckout(),
    GITHUB_REPOSITORY: "melodic-software/ci-workflows",
    EVENT_NAME: "workflow_dispatch",
    CAPABILITY: "simplify-code",
    MODE: "pr",
    BASE_BRANCH: "main",
    DEFAULT_BRANCH: "main",
    HEAD_SHA: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    GITHUB_RUN_ID: "55",
    GITHUB_RUN_ATTEMPT: "1",
    BROKER_URL: "https://broker.example.test",
    BROKER_AUDIENCE: "melodic-lanes-broker",
    GH_TOKEN: "test-token",
  };
  for (const [optionsJson, expectedHold] of [
    ['{"hold":true}', "true"],
    ['{"hold":"true"}', "true"],
    ['{"hold":false}', "false"],
    ['{"hold":"false"}', "false"],
    ['{"hold":""}', "false"],
    ["{}", "false"],
  ]) {
    const contextDir = makeTemporaryDirectory("adhoc-hold-ok-");
    const result = await runPrepare({
      env: { ...baseEnv, OPTIONS_JSON: optionsJson, CONTEXT_DIR: contextDir },
      countOpenPrs: noOpenPrs,
      resolveBaseSha: async ({ fallbackSha }) => fallbackSha,
    });
    assert.equal(result.outputs.hold, expectedHold, optionsJson);
  }
  for (const invalid of ['{"hold":"True"}', '{"hold":1}', '{"hold":"yes"}']) {
    const contextDir = makeTemporaryDirectory("adhoc-hold-bad-");
    await assert.rejects(
      runPrepare({
        env: { ...baseEnv, OPTIONS_JSON: invalid, CONTEXT_DIR: contextDir },
        countOpenPrs: noOpenPrs,
        resolveBaseSha: async ({ fallbackSha }) => fallbackSha,
      }),
      /Invalid hold option/u,
      invalid,
    );
  }
});

test("prepare.mjs loads trusted ALLOWED_PREFETCH_HOSTS from env only and ignores OPTIONS_JSON override attempts", async () => {
  const { runPrepare } = await import("./prepare.mjs");
  const contextDir = makeTemporaryDirectory("adhoc-prefetch-hosts-");
  const fetchedCalls = [];
  const prepared = await runPrepare({
    env: {
      GITHUB_REPOSITORY: "melodic-software/tools",
      EVENT_NAME: "workflow_dispatch",
      CAPABILITY: "scan-architecture",
      MODE: "readonly",
      BASE_BRANCH: "main",
      DEFAULT_BRANCH: "main",
      HEAD_SHA: "a".repeat(40),
      GITHUB_RUN_ID: "420",
      GITHUB_RUN_ATTEMPT: "1",
      ALLOWED_PREFETCH_HOSTS: '["threejs.org"]',
      OPTIONS_JSON: JSON.stringify({ "prefetch-urls": ["https://threejs.org/docs/index.html"] }),
      CONTEXT_DIR: contextDir,
    },
    fetchUrl: async (url, options) => {
      fetchedCalls.push({ url, options });
      return "# Three.js Docs";
    },
  });
  assert.equal(prepared.outputs["should-run"], "true");
  assert.deepEqual(fetchedCalls, [
    {
      url: "https://threejs.org/docs/index.html",
      options: { allowedPrefetchHosts: '["threejs.org"]', repository: "melodic-software/tools" },
    },
  ]);
  const manifest = JSON.parse(fs.readFileSync(path.join(contextDir, "MANIFEST.json"), "utf8"));
  assert.equal(manifest.prefetched_urls.length, 1);

  await assert.rejects(
    runPrepare({
      env: {
        GITHUB_REPOSITORY: "melodic-software/tools",
        EVENT_NAME: "workflow_dispatch",
        CAPABILITY: "scan-architecture",
        MODE: "readonly",
        BASE_BRANCH: "main",
        DEFAULT_BRANCH: "main",
        HEAD_SHA: "a".repeat(40),
        GITHUB_RUN_ID: "421",
        GITHUB_RUN_ATTEMPT: "1",
        OPTIONS_JSON: JSON.stringify({
          "allowed-prefetch-hosts": ["evil.example.com"],
          allowedPrefetchHosts: ["evil.example.com"],
          "prefetch-urls": ["https://evil.example.com/secret"],
        }),
        CONTEXT_DIR: makeTemporaryDirectory("adhoc-prefetch-escalate-"),
      },
    }),
    /not in the documentation allowlist/u,
  );

  await assert.rejects(
    runPrepare({
      env: {
        GITHUB_REPOSITORY: "melodic-software/tools",
        EVENT_NAME: "workflow_dispatch",
        CAPABILITY: "scan-architecture",
        MODE: "readonly",
        BASE_BRANCH: "main",
        DEFAULT_BRANCH: "main",
        HEAD_SHA: "a".repeat(40),
        GITHUB_RUN_ID: "422",
        GITHUB_RUN_ATTEMPT: "1",
        ALLOWED_PREFETCH_HOSTS: '["169.254.169.254"]',
        CONTEXT_DIR: makeTemporaryDirectory("adhoc-prefetch-ssrf-"),
      },
    }),
    /allowedPrefetchHosts/u,
  );
});

test("runPrepare permits verify mode without broker grants and honors ALLOW_VERIFY_SHELL=false opt-out", async () => {
  const { runPrepare } = await import("./prepare.mjs");
  const allowed = await runPrepare({
    env: {
      GITHUB_REPOSITORY: "melodic-software/azure-iac",
      EVENT_NAME: "workflow_dispatch",
      CAPABILITY: "custom",
      MODE: "verify",
      TASK_INSTRUCTIONS: "Run unit tests and report.",
      BASE_BRANCH: "main",
      DEFAULT_BRANCH: "main",
      HEAD_SHA: "a".repeat(40),
      GITHUB_RUN_ID: "423",
      GITHUB_RUN_ATTEMPT: "1",
      CONTEXT_DIR: makeTemporaryDirectory("adhoc-verify-ok-"),
    },
    resolveBaseSha: async () => "a".repeat(40),
  });
  assert.equal(allowed.outputs["should-run"], "true");
  assert.equal(allowed.outputs["can-publish"], "false");
  assert.equal(allowed.outputs.mode, "verify");

  const refused = await runPrepare({
    env: {
      GITHUB_REPOSITORY: "melodic-software/azure-iac",
      EVENT_NAME: "workflow_dispatch",
      CAPABILITY: "custom",
      MODE: "verify",
      TASK_INSTRUCTIONS: "Run unit tests and report.",
      ALLOW_VERIFY_SHELL: "false",
      BASE_BRANCH: "main",
      DEFAULT_BRANCH: "main",
      HEAD_SHA: "a".repeat(40),
      GITHUB_RUN_ID: "424",
      GITHUB_RUN_ATTEMPT: "1",
      CONTEXT_DIR: makeTemporaryDirectory("adhoc-verify-denied-"),
    },
    resolveBaseSha: async () => "a".repeat(40),
  });
  assert.equal(refused.outputs["should-run"], "false");
  assert.equal(refused.outputs["can-publish"], "false");
  assert.match(refused.outputs["skip-reason"], /^verify-shell-disabled:/u);
});

const CLOSES_ISSUE_ENV = {
  GITHUB_REPOSITORY: "melodic-software/ci-workflows",
  EVENT_NAME: "workflow_dispatch",
  CAPABILITY: "simplify-code",
  MODE: "draft-pr",
  BASE_BRANCH: "main",
  DEFAULT_BRANCH: "main",
  HEAD_SHA: "a".repeat(40),
  GITHUB_RUN_ID: "425",
  GITHUB_RUN_ATTEMPT: "1",
  BROKER_URL: "https://broker.example.test",
  BROKER_AUDIENCE: "melodic-lanes-broker",
  GH_TOKEN: "test-token",
};

async function prepareWithClosesIssue(t, { value, response, env = {} }) {
  const { runPrepare } = await import("./prepare.mjs");
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    urls.push(String(url));
    return response;
  });
  const contextDir = path.join(makeTemporaryDirectory("adhoc-closes-issue-"), "ctx");
  const run = runPrepare({
    env: {
      ...CLOSES_ISSUE_ENV,
      GITHUB_WORKSPACE: writableCheckout(),
      OPTIONS_JSON: JSON.stringify({ "closes-issue": value }),
      CONTEXT_DIR: contextDir,
      ...env,
    },
    countOpenPrs: noOpenPrs,
  });
  return { run, urls, contextDir };
}

test("an existing issue in closes_issue reaches the publish step as a plain number", async (t) => {
  const response = { ok: true, status: 200, json: async () => ({ number: 7, state: "open" }) };
  const { run, urls } = await prepareWithClosesIssue(t, { value: "#7", response });
  const { outputs } = await run;
  assert.equal(outputs["should-run"], "true");
  assert.equal(outputs["closes-issue"], "7");
  assert.deepEqual(urls, ["https://api.github.com/repos/melodic-software/ci-workflows/issues/7"]);
});

test("a run without closes_issue looks up no issue and closes nothing", async (t) => {
  const { run, urls } = await prepareWithClosesIssue(t, { value: "" });
  const { outputs } = await run;
  assert.equal(outputs["should-run"], "true");
  assert.equal(outputs["closes-issue"], "");
  assert.deepEqual(urls, []);
});

for (const [name, response, expected] of [
  ["does not exist", { ok: false, status: 404 }, /closes_issue names #7, which does not exist in/u],
  ["was deleted", { ok: false, status: 410 }, /closes_issue names #7, which does not exist in/u],
  [
    "is a pull request",
    { ok: true, status: 200, json: async () => ({ number: 7, pull_request: {} }) },
    /closes_issue names #7, which is a pull request/u,
  ],
  [
    "is closed already",
    { ok: true, status: 200, json: async () => ({ number: 7, state: "closed" }) },
    /closes_issue names #7, which is closed already\. Fix: reopen it/u,
  ],
  ["cannot be read", { ok: false, status: 403 }, /Failed to read issue #7 .*HTTP 403/u],
]) {
  test(`a number in closes_issue that ${name} stops the run before the agent`, async (t) => {
    const { run, contextDir } = await prepareWithClosesIssue(t, { value: "7", response });
    await assert.rejects(run, expected);
    assert.equal(fs.existsSync(contextDir), false);
  });
}

test("a number in closes_issue that was moved to another repository stops the run before the agent", async (t) => {
  const { runPrepare } = await import("./prepare.mjs");
  const server = http.createServer((request, response) => {
    if (request.url === "/repositories/2/issues/9") {
      response.end(JSON.stringify({ number: 9, state: "open" }));
      return;
    }
    response.writeHead(301, { location: "/repositories/2/issues/9" }).end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const contextDir = path.join(makeTemporaryDirectory("adhoc-closes-issue-"), "ctx");
  await assert.rejects(
    runPrepare({
      env: {
        ...CLOSES_ISSUE_ENV,
        GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
        GITHUB_WORKSPACE: writableCheckout(),
        OPTIONS_JSON: JSON.stringify({ "closes-issue": "7" }),
        CONTEXT_DIR: contextDir,
      },
      countOpenPrs: noOpenPrs,
    }),
    /closes_issue names #7, which was moved out of melodic-software\/ci-workflows\. Fix: /u,
  );
  assert.equal(fs.existsSync(contextDir), false);
});

async function prepareWithClosesIssueAt(apiUrl) {
  const { runPrepare } = await import("./prepare.mjs");
  const contextDir = path.join(makeTemporaryDirectory("adhoc-closes-issue-"), "ctx");
  const run = runPrepare({
    env: {
      ...CLOSES_ISSUE_ENV,
      GITHUB_API_URL: apiUrl,
      GITHUB_WORKSPACE: writableCheckout(),
      OPTIONS_JSON: JSON.stringify({ "closes-issue": "7" }),
      CONTEXT_DIR: contextDir,
    },
    countOpenPrs: noOpenPrs,
  });
  return { run, contextDir };
}

const NO_ANSWER = /closes_issue names #7, but GitHub gave no answer .*Fix: start the run again\./u;

test("closes_issue with a refused connection says that GitHub gave no answer", async () => {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  const { run, contextDir } = await prepareWithClosesIssueAt(`http://127.0.0.1:${port}`);
  await assert.rejects(run, NO_ANSWER);
  assert.equal(fs.existsSync(contextDir), false);
});

for (const [name, status, type] of [
  ["an answer that is not JSON", 200, "text/html"],
  ["an error page that is not JSON", 403, "text/html"],
  ["a 5xx answer", 502, "application/json"],
]) {
  test(`closes_issue with ${name} says that GitHub gave no answer`, async (t) => {
    const response = new Response(type === "text/html" ? "<html></html>" : "{}", {
      status,
      headers: { "content-type": type },
    });
    const { run, contextDir } = await prepareWithClosesIssue(t, { value: "7", response });
    await assert.rejects(run, NO_ANSWER);
    assert.equal(fs.existsSync(contextDir), false);
  });
}

test("closes_issue in a renamed repository asks for its present name and follows no redirect", async (t) => {
  const urls = [];
  const server = http.createServer((request, response) => {
    urls.push(request.url);
    response.writeHead(301, { location: "/repos/melodic-software/new-name/issues/7" }).end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { run, contextDir } = await prepareWithClosesIssueAt(
    `http://127.0.0.1:${server.address().port}`,
  );
  await assert.rejects(run, (error) => {
    assert.match(
      error.message,
      /closes_issue names #7, .*redirects.*present name of the repository is needed\. Fix: /u,
    );
    assert.doesNotMatch(error.message, /moved/u);
    return true;
  });
  assert.deepEqual(urls, ["/repos/melodic-software/ci-workflows/issues/7"]);
  assert.equal(fs.existsSync(contextDir), false);
});

for (const [name, headers] of [
  ["no Location", {}],
  ["a Location that names no issue", { location: "/elsewhere" }],
]) {
  test(`closes_issue redirected with ${name} claims neither a move nor a rename`, async (t) => {
    const response = new Response(null, { status: 301, headers });
    const { run } = await prepareWithClosesIssue(t, { value: "7", response });
    await assert.rejects(run, (error) => {
      assert.match(error.message, /closes_issue names #7, .*redirects.*Fix: /u);
      assert.doesNotMatch(error.message, /moved|present name/u);
      return true;
    });
  });
}

for (const mode of ["readonly", "verify"]) {
  test(`closes_issue in ${mode} mode is refused, because no pull request could close it`, async (t) => {
    const { run, urls } = await prepareWithClosesIssue(t, { value: "7", env: { MODE: mode } });
    await assert.rejects(run, /closes_issue needs mode "draft-pr" or "pr"/u);
    assert.deepEqual(urls, []);
  });
}
