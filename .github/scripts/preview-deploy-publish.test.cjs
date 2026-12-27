"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const ACTION_DIR = path.join(REPO_ROOT, ".github/actions/run-preview-deploy");
const PUBLISH_SCRIPT = path.join(REPO_ROOT, ".github/actions/publish-github-artifact/publish.sh");
const SHA = "a".repeat(40);
const PREVIEW_URL = "https://demo-app-n42-0a1b2c3d-melodic-previews-public.acct.workers.dev/";

const readWorkflow = () =>
  parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/release-deploy-preview.yml"), "utf8"),
  );
const publishJob = () => readWorkflow().jobs["publish-preview-artifact"];

async function runOperation({ env, fetchImpl }) {
  const { runPreviewDeployOperation } = await import(
    pathToFileURL(path.join(ACTION_DIR, "dispatch.mjs")).href
  );
  return await runPreviewDeployOperation({ env, fetchImpl });
}

function renderEnv(overrides = {}) {
  return {
    PREVIEW_OPERATION: "render",
    PREVIEW_PROVIDER: "cloudflare-workers-assets",
    PREVIEW_PROJECT_NAME: "melodic-previews-public",
    PREVIEW_ALIAS: "demo-app-n42",
    PREVIEW_COMMIT_SHA: SHA,
    PREVIEW_TARGET_NUMBER: "42",
    PREVIEW_URL,
    PREVIEW_DEPLOYMENT_ID: "ver-uuid-777",
    GITHUB_REPOSITORY: "acme/demo-app",
    GITHUB_RUN_ID: "555",
    GITHUB_TOKEN: "ghs_test",
    RUNNER_TEMP: makeTemporaryDirectory("preview-render-"),
    ...overrides,
  };
}

const neverFetch = async (url) => assert.fail(`unexpected request to ${url}`);

test("publish-preview-artifact publishes the rendered document through publish-github-artifact with only the scopes it needs", () => {
  const job = publishJob();
  assert.equal(job.name, "Publish Preview Artifact");
  assert.deepEqual(job.permissions, {
    contents: "read",
    issues: "write",
    "pull-requests": "write",
  });

  const [render, publish] = job.steps;
  assert.equal(job.steps.length, 2);
  assert.equal(render.uses, "$/.github/actions/run-preview-deploy");
  assert.equal(render.with.operation, "render");
  assert.equal(publish.uses, "$/.github/actions/publish-github-artifact");

  const wiringFor = (kind) => {
    const outputs = {
      "target-kind": kind,
      "target-number": "42",
      "document-name": "preview-demo",
      "document-file": "/tmp/preview-document.md",
      "commit-sha": SHA,
    };
    const contexts = { github: { token: "t" }, steps: { render: { outputs } } };
    return Object.fromEntries(
      Object.entries(publish.with).map(([key, value]) => [key, evaluate(value, contexts)]),
    );
  };
  const shared = {
    target: "42",
    name: "preview-demo",
    "body-file": "/tmp/preview-document.md",
    "github-token": "t",
  };
  assert.deepEqual(wiringFor("pr"), { ...shared, kind: "pr", commit: SHA });
  assert.deepEqual(wiringFor("issue"), { ...shared, kind: "issue", commit: "" });
});

test("publish-preview-artifact runs only for a deployed preview with a target and never on a fork pull request", () => {
  const condition = publishJob().if;
  const runs = ({ outcome = "deployed", target = "42", event = "pull_request", head } = {}) =>
    evaluate(condition, {
      github: {
        event_name: event,
        repository: "acme/demo-app",
        event: head ? { pull_request: { head: { repo: { full_name: head } } } } : {},
      },
      needs: { "deploy-preview": { outputs: { outcome, "target-number": target } } },
    });

  assert.equal(runs({ head: "acme/demo-app" }), true);
  assert.equal(runs({ event: "workflow_dispatch" }), true);
  assert.equal(runs({ head: "stranger/demo-app" }), false);
  assert.equal(runs({ event: "workflow_dispatch", target: "" }), false);
  assert.equal(runs({ event: "workflow_dispatch", outcome: "skipped-unconfigured" }), false);
});

test("a rendered preview is published to its pull request, and GH_ARTIFACTS_DISABLED=true skips that without failing", async () => {
  const { outputs } = await runOperation({
    env: renderEnv({ PREVIEW_TARGET_KIND: "pr" }),
    fetchImpl: neverFetch,
  });
  const dir = makeTemporaryDirectory("preview-publish-");
  const callsFile = path.join(dir, "calls.txt");
  const outFile = path.join(dir, "output.txt");
  const fakeGh = path.join(dir, "gh");
  fs.writeFileSync(fakeGh, '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >>"$GH_CALLS"\n', {
    mode: 0o755,
  });
  const publish = (extraEnv) => {
    fs.writeFileSync(callsFile, "");
    fs.writeFileSync(outFile, "");
    const { status } = spawnSync("bash", [PUBLISH_SCRIPT], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        GH_BIN: fakeGh,
        GH_CALLS: callsFile,
        GITHUB_OUTPUT: outFile,
        ARTIFACT_KIND: outputs["target-kind"],
        ARTIFACT_TARGET: outputs["target-number"],
        ARTIFACT_NAME: outputs["document-name"],
        ARTIFACT_BODY_FILE: outputs["document-file"],
        ARTIFACT_COMMIT: outputs["commit-sha"],
        ARTIFACT_REPOSITORY: "acme/demo-app",
        ...extraEnv,
      },
    });
    return {
      status,
      calls: fs.readFileSync(callsFile, "utf8"),
      output: fs.readFileSync(outFile, "utf8"),
    };
  };

  assert.deepEqual(publish({}), {
    status: 0,
    calls: `pr-artifact publish 42 --name ${outputs["document-name"]} --body-file ${outputs["document-file"]} --commit ${SHA} -R acme/demo-app\n`,
    output: "published=true\n",
  });
  assert.deepEqual(publish({ GH_ARTIFACTS_DISABLED: "true" }), {
    status: 0,
    calls: "",
    output: "published=false\n",
  });
});

test("render writes the marker document and names it after the preview alias", async () => {
  const outFile = path.join(makeTemporaryDirectory("preview-render-out-"), "output.txt");
  fs.writeFileSync(outFile, "");
  const env = renderEnv({ PREVIEW_TARGET_KIND: "pr", GITHUB_OUTPUT: outFile });
  const { outputs } = await runOperation({ env, fetchImpl: neverFetch });

  assert.equal(outputs["target-kind"], "pr");
  assert.equal(outputs["target-number"], "42");
  assert.equal(outputs["commit-sha"], SHA);
  assert.match(outputs["document-name"], /^preview-demo-app-n42-[0-9a-f]{8}$/u);
  assert.match(fs.readFileSync(outFile, "utf8"), /document-name/u);
  assert.equal(path.dirname(outputs["document-file"]), env.RUNNER_TEMP);

  const document = fs.readFileSync(outputs["document-file"], "utf8");
  assert.ok(
    document.startsWith(
      `<!-- automation-preview:v1 provider=cloudflare-workers-assets url=${PREVIEW_URL} sha=${SHA} lifecycle=ephemeral -->\n`,
    ),
  );
  assert.ok(document.includes(`[${PREVIEW_URL}](${PREVIEW_URL})`));
  assert.ok(document.includes("| Version ID | `ver-uuid-777` |"));
  assert.ok(document.includes("(https://github.com/acme/demo-app/actions/runs/555)"));
});

test("render names a persistent preview after its dedicated project", async () => {
  const { outputs } = await runOperation({
    env: renderEnv({
      PREVIEW_LIFECYCLE: "persistent",
      PREVIEW_PROJECT_NAME: "my-docs-worker",
      PREVIEW_ALIAS: "",
      PREVIEW_URL: "https://my-docs-worker.acct.workers.dev/",
      PREVIEW_TARGET_KIND: "issue",
      GITHUB_EVENT_NAME: "workflow_dispatch",
    }),
    fetchImpl: neverFetch,
  });
  assert.equal(outputs["document-name"], "preview-my-docs-worker");
  assert.equal(outputs["target-kind"], "issue");
});

test("render takes the target kind from options-json, then the event, then the issues API", async () => {
  const kindFor = async (overrides, target) => {
    const requests = [];
    const { outputs } = await runOperation({
      env: renderEnv(overrides),
      fetchImpl: async (url, init) => {
        requests.push({ url, authorization: init.headers.authorization });
        return new Response(JSON.stringify(target), { status: 200 });
      },
    });
    return { kind: outputs["target-kind"], requests };
  };
  const lookup = [
    {
      url: "https://api.github.com/repos/acme/demo-app/issues/42",
      authorization: "Bearer ghs_test",
    },
  ];

  assert.deepEqual(
    await kindFor({
      OPTIONS_JSON: JSON.stringify({ "target-kind": "issue" }),
      PREVIEW_EVENT_PULL_REQUEST_NUMBER: "42",
    }),
    { kind: "issue", requests: [] },
  );
  assert.deepEqual(await kindFor({ PREVIEW_EVENT_PULL_REQUEST_NUMBER: "42" }), {
    kind: "pr",
    requests: [],
  });
  assert.deepEqual(await kindFor({}, { number: 42, pull_request: { url: "x" } }), {
    kind: "pr",
    requests: lookup,
  });
  assert.deepEqual(await kindFor({}, { number: 42 }), { kind: "issue", requests: lookup });
  assert.deepEqual(
    await kindFor({ PREVIEW_EVENT_PULL_REQUEST_NUMBER: "7" }, { number: 42, pull_request: null }),
    { kind: "issue", requests: lookup },
  );
});

test("prepare passes on the options-json target kind and rejects an unknown one before any deploy", async () => {
  const prepare = (options) =>
    runOperation({
      env: {
        PREVIEW_OPERATION: "prepare",
        PREVIEW_COMMIT_SHA: SHA,
        PREVIEW_TARGET_NUMBER: "42",
        OPTIONS_JSON: JSON.stringify(options),
      },
      fetchImpl: neverFetch,
    });
  assert.equal((await prepare({ "target-kind": "issue" })).outputs["target-kind"], "issue");
  assert.equal((await prepare({})).outputs["target-kind"], "");
  await assert.rejects(
    () => prepare({ "target-kind": "discussion" }),
    /must be one of: pr, issue/u,
  );
  await assert.rejects(() => prepare({ "target-kind": 5 }), /must be one of: pr, issue/u);

  const deployJob = readWorkflow().jobs["deploy-preview"];
  assert.match(deployJob.outputs["target-kind"], /steps\.prepare\.outputs\.target-kind/u);
});

test("render fails closed on a missing target, an unusable URL, alias or commit, and a shared persistent pool", async () => {
  const refuses = (overrides, message) =>
    assert.rejects(
      () => runOperation({ env: renderEnv(overrides), fetchImpl: neverFetch }),
      message,
    );
  await refuses({ PREVIEW_TARGET_NUMBER: "" }, /PREVIEW_TARGET_NUMBER is required/u);
  await refuses({ PREVIEW_TARGET_NUMBER: "0" }, /must be a positive integer/u);
  await refuses({ PREVIEW_URL: "https://acct.workers.dev/" }, /at least 4 DNS labels/u);
  await refuses({ PREVIEW_URL: "https://a.b.evil.example.com/" }, /outside allowed host suffixes/u);
  await refuses({ PREVIEW_ALIAS: "Bad_Alias!" }, /preview-alias "bad_alias!" must match/u);
  await refuses({ PREVIEW_COMMIT_SHA: "not-a-sha" }, /commit-sha must be a 40-character/u);
  await refuses(
    {
      PREVIEW_LIFECYCLE: "persistent",
      PREVIEW_PROJECT_NAME: "melodic-previews-shared",
      PREVIEW_ALIAS: "",
      GITHUB_EVENT_NAME: "workflow_dispatch",
    },
    /cannot target shared ephemeral preview pool/u,
  );
  await assert.rejects(
    () =>
      runOperation({
        env: renderEnv(),
        fetchImpl: async () => new Response("{}", { status: 404 }),
      }),
    /Preview target #42 does not exist in acme\/demo-app/u,
  );
  await assert.rejects(
    () =>
      runOperation({
        env: renderEnv(),
        fetchImpl: async () => new Response("{}", { status: 403 }),
      }),
    /HTTP 403/u,
  );
});

test("no preview source posts, edits, or looks for an issue comment", () => {
  const sources = [
    path.join(REPO_ROOT, ".github/workflows/release-deploy-preview.yml"),
    ...fs
      .readdirSync(ACTION_DIR, { recursive: true })
      .map((entry) => path.join(ACTION_DIR, entry))
      .filter((file) => fs.statSync(file).isFile()),
  ];
  assert.ok(sources.length > 1);
  for (const file of sources) {
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /comment/iu, path.relative(REPO_ROOT, file));
  }
});
