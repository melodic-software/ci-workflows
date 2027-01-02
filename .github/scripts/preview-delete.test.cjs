"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluate } = require("./actions-expression.cjs");
const { buildMockWorkersFetch } = require("./preview-deploy-test-helpers.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const PROJECT = "melodic-previews-private";
const SHA = "a".repeat(40);
const DAY_MS = 86_400_000;
const NOW = Date.parse("2027-01-10T12:00:00Z");
const daysAgo = (days) => new Date(NOW - days * DAY_MS).toISOString();
const login = () =>
  new Response(null, { status: 302, headers: { location: "https://team.cloudflareaccess.com/" } });
const page = () => new Response("<h1>Page</h1>", { status: 200 });
const gone = () => new Response("", { status: 404 });

function createWorld({ issues = {}, address = gone, project = PROJECT } = {}) {
  const previews = new Map();
  const calls = [];
  const cloudflare = buildMockWorkersFetch({
    calls,
    projectName: project,
    expectedSha: SHA,
    bucketsMode: "empty",
    previews,
  });
  const world = { previews, calls, issues, address, entrance: login, probes: 0, waits: [] };
  const fetchImpl = async (url, init) => {
    const { hostname, pathname } = new URL(url);
    if (hostname === "api.github.com") {
      const issue = world.issues[pathname.split("/").pop()];
      if (issue === undefined) return new Response("{}", { status: 404 });
      return Response.json(issue, { status: issue.status ?? 200 });
    }
    if (hostname.endsWith(".workers.dev")) {
      if (world.operation === "deploy") return world.entrance(hostname);
      world.probes += 1;
      return world.address(world.probes);
    }
    return world.instead?.(url, init) ?? (await cloudflare(url, init));
  };
  world.run = async (operation, env = {}) => {
    world.operation = operation;
    const { runPreviewDeployOperation } = await import(
      pathToFileURL(path.join(REPO_ROOT, ".github/actions/run-preview-deploy/dispatch.mjs")).href
    );
    return await runPreviewDeployOperation({
      env: {
        PREVIEW_OPERATION: operation,
        PREVIEW_PROJECT_NAME: PROJECT,
        PREVIEW_COMMIT_SHA: SHA,
        PREVIEW_REPO_VISIBILITY: "private",
        PREVIEW_DEPLOY_TOKEN: "preview-test-token",
        PREVIEW_DEPLOY_ACCOUNT_ID: "acct-123",
        GITHUB_REPOSITORY: "Acme/Studio",
        GITHUB_TOKEN: "ghs_test",
        GITHUB_WORKFLOW_REF: "Acme/Studio/.github/workflows/publish-page.yml@refs/heads/main",
        RUNNER_TEMP: makeTemporaryDirectory("preview-delete-"),
        WORKSPACE_DIR: makeTemporaryDirectory("preview-settings-"),
        ...env,
      },
      fetchImpl,
      wait: async (ms) => world.waits.push(ms),
      now: NOW,
    });
  };
  world.deploy = async (targetNumber, html, env = {}) => {
    const workspace = makeTemporaryDirectory("preview-page-");
    fs.mkdirSync(path.join(workspace, "dist"));
    fs.writeFileSync(path.join(workspace, "dist", "index.html"), html);
    const { outputs } = await world.run("deploy", {
      WORKSPACE_DIR: workspace,
      PREVIEW_TARGET_NUMBER: String(targetNumber),
      ...env,
    });
    return outputs;
  };
  world.selectDue = async (env) =>
    JSON.parse((await world.run("select-due", env)).outputs.previews);
  return world;
}

const readSettings = (retentionDaysAfterClose, file = "automation.json") => {
  const workspace = makeTemporaryDirectory("preview-settings-");
  fs.mkdirSync(path.join(workspace, ".github"));
  const settings = { schemaVersion: 1, previews: { retentionDaysAfterClose } };
  fs.writeFileSync(path.join(workspace, file), JSON.stringify(settings));
  return { WORKSPACE_DIR: workspace };
};

test("publishing again keeps the address, the preview and the document name", async () => {
  const world = createWorld();
  const first = await world.deploy(7, "<head><title>Level &amp; map: draft</title></head>");
  const again = await world.deploy(7, "<head><title>Another title</title></head>");
  assert.equal(first["document-name"], "Level map draft");
  assert.equal(again["document-name"], "Level map draft");
  assert.equal(again["preview-url"], first["preview-url"]);
  assert.equal(world.previews.size, 1);
});

test("two pages with one title on one issue get separate documents", async () => {
  const world = createWorld();
  const html = "<title>Page one</title>";
  const first = await world.deploy(7, html);
  const second = await world.deploy(7, html, { PREVIEW_ALIAS: "second" });
  const other = await world.deploy(8, html);
  assert.equal(first["document-name"], "Page one");
  assert.match(second["document-name"], /^preview-melodic-previews-private\.studio-second-/u);
  assert.equal(other["document-name"], "Page one");
});

test("only a temporary page behind the login is named after its title", async () => {
  const { resolveDocumentName } = await import(
    pathToFileURL(path.join(REPO_ROOT, ".github/actions/run-preview-deploy/document-name.mjs")).href
  );
  const files = [{ manifestPath: "/index.html", content: Buffer.from("<title>A page</title>") }];
  const nameOf = (projectName, lifecycle) =>
    resolveDocumentName({
      files,
      plan: { projectName, lifecycle, previewAlias: "n7", targetNumber: 7 },
      repository: "Acme/Studio",
      previews: [],
    });
  assert.equal(nameOf(PROJECT, "ephemeral"), "A page");
  assert.equal(nameOf("melodic-previews-shared", "ephemeral"), "A page - shared");
  assert.equal(
    nameOf("melodic-previews-public", "ephemeral"),
    "preview-melodic-previews-public.n7",
  );
  assert.equal(nameOf("first-app", "ephemeral"), "preview-first-app.n7");
  assert.equal(nameOf("second-app", "ephemeral"), "preview-second-app.n7");
  assert.equal(nameOf("first-app", "persistent"), "preview-first-app");
});

test("a page without a usable title falls back to project and alias", async () => {
  const world = createWorld();
  for (const [index, html] of [
    "<h1>No title</h1>",
    "<title> &nbsp; </title>",
    "<body><svg><title>Icon name</title></svg></body>",
    "<!-- <title>Old title</title> -->",
  ].entries()) {
    const outputs = await world.deploy(index + 1, html);
    assert.match(outputs["document-name"], /^preview-melodic-previews-private\.studio-n/u, html);
  }
});

test("deploy stops when the preview has no address behind the Access wildcard", async () => {
  const world = createWorld();
  world.previews.set = (name, preview) =>
    Map.prototype.set.call(world.previews, name, Object.assign(preview, { urls: [] }));
  await assert.rejects(() => world.deploy(7, "<title>A page</title>"), /turn on its preview URLs/u);
  assert.equal(
    world.calls.some(({ url }) => url.endsWith("/deployments")),
    false,
  );
});

test("nothing is uploaded to an address without a login, or with a second address", async () => {
  const isUpload = ({ url }) => /\/deployments|assets-upload-session/u.test(url);
  const open = createWorld();
  open.entrance = page;
  await assert.rejects(() => open.deploy(7, "<title>A page</title>"), /does not ask for a login/u);
  assert.equal(open.waits.length, 3);
  assert.equal(open.calls.some(isUpload), false);

  const second = createWorld();
  second.previews.set = (name, preview) => {
    preview.urls.push("https://pages.example.com");
    return Map.prototype.set.call(second.previews, name, preview);
  };
  await assert.rejects(() => second.deploy(7, "<title>A page</title>"), /also answer at/u);
  assert.equal(second.calls.some(isUpload), false);
});

test("a deployment that answers without a login is deleted again", async () => {
  const world = createWorld();
  world.entrance = (hostname) => (hostname.startsWith("9387e76d-") ? page() : login());
  await assert.rejects(() => world.deploy(7, "<title>A page</title>"), /does not ask for a login/u);
  assert.equal(world.previews.size, 0);
});

test("a deployment without an address is deleted again", async () => {
  for (const result of [{ id: "1" }, { id: "1", urls: [] }]) {
    const world = createWorld();
    world.instead = (url) =>
      url.endsWith("/deployments") ? Response.json({ success: true, result }) : undefined;
    await assert.rejects(() => world.deploy(7, "<title>A page</title>"), /named no address/u);
    assert.equal(world.previews.size, 0);
  }
});

test("a failed deletion still names the address without a login", async () => {
  const world = createWorld();
  world.entrance = (hostname) => (hostname.startsWith("9387e76d-") ? page() : login());
  world.instead = (_url, { method } = {}) =>
    method === "DELETE" ? Response.json({ success: false }, { status: 500 }) : undefined;
  await assert.rejects(
    () => world.deploy(7, "<title>A page</title>"),
    /9387e76d-.* does not ask for a login, and it could not be deleted/u,
  );
});

test("a dedicated project asks for the login when the visibility is unknown", async () => {
  const world = createWorld({ project: "docs-site" });
  world.entrance = page;
  const env = { PREVIEW_PROJECT_NAME: "docs-site" };
  await assert.rejects(
    () => world.deploy(7, "<title>A page</title>", { ...env, PREVIEW_REPO_VISIBILITY: "" }),
    /does not ask for a login/u,
  );
  await world.deploy(7, "<title>A page</title>", { ...env, PREVIEW_REPO_VISIBILITY: "public" });
});

test("the settings count in both places where a repository may keep them", async () => {
  const world = createWorld({ issues: { 3: { closed_at: daysAgo(2) } } });
  await world.deploy(3, "<title>A page</title>");
  for (const name of ["automation.json", ".github/automation.json"]) {
    assert.deepEqual(await world.selectDue(readSettings(30, name)), [], name);
  }
  assert.equal((await world.selectDue()).length, 1);
});

test("only own previews whose issue has been closed for the grace period are due", async () => {
  const world = createWorld({
    issues: {
      1: { closed_at: null },
      2: { closed_at: daysAgo(0.9) },
      3: { closed_at: daysAgo(1), pull_request: {} },
      4: { closed_at: daysAgo(40) },
    },
  });
  for (const number of [1, 2, 3, 4, 5]) await world.deploy(number, "<title>A page</title>");
  await world.deploy(4, "<title>A page</title>", { GITHUB_REPOSITORY: "acme/other" });
  world.previews.set("manual", { name: "manual", tags: [], urls: [] });

  const numbers = (due) => due.map(({ targetNumber }) => targetNumber);
  const due = await world.selectDue();
  assert.deepEqual(numbers(due), [3, 4]);
  assert.deepEqual(
    due.map(({ targetKind }) => targetKind),
    ["pr", "issue"],
  );
  assert.equal(due[0].workflow, "publish-page.yml");
  assert.deepEqual(numbers(await world.selectDue(readSettings(0))), [2, 3, 4]);
  assert.deepEqual(numbers(await world.selectDue(readSettings(30))), [4]);
  await assert.rejects(() => world.selectDue(readSettings(91)), /retentionDaysAfterClose/u);
});

test("a deleted issue keeps its preview and does not stop the selection", async () => {
  const world = createWorld({ issues: { 3: { status: 410 }, 4: { closed_at: daysAgo(2) } } });
  await world.deploy(3, "<title>Page of a deleted issue</title>");
  await world.deploy(4, "<title>A page</title>");
  assert.deepEqual(
    (await world.selectDue()).map(({ targetNumber }) => targetNumber),
    [4],
  );
});

test("the list follows every page of the API", async () => {
  const world = createWorld({ issues: { 9: { closed_at: daysAgo(3) } } });
  for (let index = 0; index < 100; index += 1) {
    world.previews.set(`other-${index}`, { name: `other-${index}`, tags: [], urls: [] });
  }
  await world.deploy(9, "<title>A page</title>");
  assert.equal((await world.selectDue()).length, 1);
});

test("a dry run reports what is due and hands over nothing", async () => {
  const world = createWorld({ issues: { 3: { closed_at: daysAgo(2) } } });
  await world.deploy(3, "<title>A page</title>");
  world.calls.length = 0;
  const summaryFile = path.join(makeTemporaryDirectory("preview-summary-"), "summary.md");
  const env = { PREVIEW_DRY_RUN: "true", GITHUB_STEP_SUMMARY: summaryFile };
  assert.deepEqual(await world.selectDue(env), []);
  assert.match(fs.readFileSync(summaryFile, "utf8"), /dry run[\s\S]*\| A page \| #3 \| due \|/u);
  assert.deepEqual([...new Set(world.calls.map(({ method }) => method))], ["GET"]);
  assert.equal(world.previews.size, 1);
});

test("missing credentials skip the list without a request", async () => {
  const world = createWorld();
  assert.deepEqual(await world.selectDue({ PREVIEW_DEPLOY_TOKEN: "" }), []);
  assert.equal(world.calls.length, 0);
});

test("delete removes one preview and rewrites its document", async () => {
  const world = createWorld({ issues: { 3: { closed_at: daysAgo(2) } } });
  const deployed = await world.deploy(3, "<title>A page</title>");
  await world.deploy(4, "<title>A page</title>");
  const { outputs } = await world.run("delete", { PREVIEW_TARGET_NUMBER: "3" });
  assert.equal(outputs.outcome, "deleted");
  assert.equal(outputs["address-state"], "gone");
  assert.equal(outputs["target-kind"], "issue");
  assert.equal(outputs["document-name"], deployed["document-name"]);
  assert.equal(world.previews.size, 1);
  const document = fs.readFileSync(outputs["document-file"], "utf8");
  assert.match(document, /^### Preview ended\n/u);
  assert.match(document, /While the issue is closed/u);
  assert.ok(
    document.includes("(https://github.com/Acme/Studio/actions/workflows/publish-page.yml)"),
  );
});

test("a second try after the deletion still finishes the document", async () => {
  const world = createWorld({ issues: { 3: { closed_at: daysAgo(2) } } });
  await world.deploy(3, "<title>A page</title>");
  const [record] = await world.selectDue();
  const env = {
    PREVIEW_ALIAS: record.alias,
    PREVIEW_TARGET_NUMBER: "3",
    PREVIEW_TARGET_KIND: record.targetKind,
    PREVIEW_RECORD: JSON.stringify(record),
  };
  for (const attempt of [1, 2]) {
    const { outputs } = await world.run("delete", env);
    assert.equal(outputs["document-name"], "A page", `attempt ${attempt}`);
  }
  const { outputs } = await world.run("delete", { PREVIEW_TARGET_NUMBER: "3" });
  assert.equal(outputs.outcome, "not-found");
});

test("a preview stays when its issue was opened or closed again after the selection", async () => {
  const world = createWorld({ issues: { 3: { closed_at: daysAgo(2) } } });
  await world.deploy(3, "<title>A page</title>");
  const [record] = await world.selectDue();
  const env = { PREVIEW_TARGET_NUMBER: "3", PREVIEW_RECORD: JSON.stringify(record) };
  for (const closedAt of [null, daysAgo(0)]) {
    world.issues[3] = { closed_at: closedAt };
    const { outputs } = await world.run("delete", { PREVIEW_ALIAS: record.alias, ...env });
    assert.equal(outputs.outcome, "kept");
    assert.equal(outputs["document-file"], undefined);
  }
  assert.equal(world.previews.size, 1);
});

test("delete refuses a preview of another issue, no issue, and a persistent deployment", async () => {
  const world = createWorld();
  await world.deploy(3, "<title>A page</title>", { PREVIEW_ALIAS: "shared" });
  const refuses = (env, message) => assert.rejects(() => world.run("delete", env), message);
  await refuses({ PREVIEW_ALIAS: "shared", PREVIEW_TARGET_NUMBER: "4" }, /belongs to #3, not #4/u);
  await refuses({ PREVIEW_ALIAS: "shared" }, /needs a target number/u);
  await refuses(
    {
      PREVIEW_LIFECYCLE: "persistent",
      PREVIEW_PROJECT_NAME: "my-docs-worker",
      PREVIEW_TARGET_NUMBER: "3",
      GITHUB_EVENT_NAME: "schedule",
    },
    /only ephemeral previews/u,
  );
  assert.equal(world.previews.size, 1);
});

test("the address check reports a page that stays, waits for a slow end, and admits a login", async () => {
  const stateFor = async (address) => {
    const world = createWorld({ address });
    await world.deploy(3, "<title>A page</title>");
    const env = { PREVIEW_TARGET_NUMBER: "3", PREVIEW_TARGET_KIND: "pr" };
    const { outputs } = await world.run("delete", env);
    const document = fs.readFileSync(outputs["document-file"], "utf8");
    return { state: outputs["address-state"], waits: world.waits.length, document };
  };
  const stays = await stateFor(page);
  assert.equal(stays.state, "reachable");
  assert.equal(stays.waits, 6);
  assert.match(stays.document, /still answered with a page after the deletion: https:/u);
  const slow = await stateFor((probe) => (probe < 3 ? page() : gone()));
  assert.deepEqual([slow.state, slow.waits], ["gone", 2]);
  for (const answer of [
    login,
    () => new Response("", { status: 403 }),
    () => Promise.reject(new Error("no answer")),
  ]) {
    const { state, waits, document } = await stateFor(answer);
    assert.deepEqual([state, waits], ["unknown", 0]);
    assert.match(document, /could not tell whether the address still answers: https:/u);
  }
});

test("the workflow deletes on schedule and on close, and only reports when started by hand", () => {
  const file = path.join(REPO_ROOT, ".github/workflows/maintenance-delete-previews.yml");
  const { jobs, on, permissions } = parseWorkflow(fs.readFileSync(file, "utf8"));
  assert.deepEqual(permissions, {});
  assert.equal(on.workflow_call.inputs["dry-run"].default, true);
  assert.equal(on.workflow_call.inputs["project-name"].required, true);
  const select = jobs["select-due-previews"];
  assert.equal(
    Object.values(select.permissions).every((level) => level === "read"),
    true,
  );
  const step = select.steps.find(({ id }) => id === "select");
  const isDryRun = (event, dryRun) =>
    evaluate(step.env.PREVIEW_DRY_RUN, {
      github: { event_name: event },
      inputs: { "dry-run": dryRun },
    });
  assert.equal(isDryRun("workflow_dispatch", true), true);
  assert.equal(isDryRun("workflow_dispatch", false), false);
  for (const event of ["schedule", "issues", "pull_request"]) {
    assert.equal(isDryRun(event, true), false, event);
  }
  const [remove, publish] = jobs["delete-preview"].steps;
  assert.equal(remove.with.operation, "delete");
  assert.equal(publish.uses, "$/.github/actions/publish-github-artifact");
  const publishesAfter = (outcome) =>
    evaluate(publish.if, { steps: { delete: { outputs: { outcome } } } });
  assert.deepEqual(["deleted", "kept", "not-found"].map(publishesAfter), [true, false, false]);
});
