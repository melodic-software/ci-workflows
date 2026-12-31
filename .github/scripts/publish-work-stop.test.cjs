"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { LISTED_PERSON, STANDARDS_DIR } = require("./trusted-list-fixture.cjs");

const load = (file) => import(pathToFileURL(path.join(__dirname, file)).href);

const starter = { id: LISTED_PERSON.databaseId, login: LISTED_PERSON.login };
const outsider = { id: 99, login: "outsider" };
const earlierFailure = {
  body: "<!-- automation-work-failure class=infrastructure attempt=1 -->",
  user: { login: "github-actions[bot]", type: "Bot" },
};

function fakeGithub({
  state = "open",
  patch,
  removeLabel,
  addAssignees,
  adder = starter,
  comments = [],
} = {}) {
  const seen = { requests: [], assigned: [], removed: [], posted: [], warnings: [] };
  const listEvents = () => {};
  const labeled = { event: "labeled", label: { name: "run:implement" }, actor: adder };
  const github = {
    request: async (route, request) => {
      seen.requests.push([route.split(" ")[0], request.status]);
      if (route.startsWith("GET")) return { data: { state } };
      return patch ? patch() : { data: { status: { name: request.status } } };
    },
    paginate: async (endpoint) => (endpoint === listEvents ? [labeled] : comments),
    rest: {
      issues: {
        listEvents,
        listComments() {},
        update: async () => ({}),
        removeLabel: removeLabel ?? (async ({ name }) => seen.removed.push(name)),
        addAssignees:
          addAssignees ??
          (async ({ assignees }) => {
            seen.assigned.push(...assignees);
            return { data: { assignees: assignees.map((login) => ({ login })) } };
          }),
        createComment: async ({ body }) => seen.posted.push(body),
      },
    },
  };
  return { github, seen };
}

async function build(
  { result, failureClass, env = {}, event = {}, ...github },
  standards = STANDARDS_DIR,
) {
  const { publishWork } = await load("../actions/publish-work-result/publish.mjs");
  const client = fakeGithub(github);
  const dir = makeTemporaryDirectory("work-stop-");
  if (result) fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
  await publishWork({
    github: client.github,
    context: { repo: { owner: "acme", repo: "demo" }, runId: 1, ...event },
    core: {
      info() {},
      setOutput() {},
      warning: (message) => client.seen.warnings.push(message),
    },
    env: {
      SELECTED_ISSUE: "7",
      STANDARDS_DIR: standards,
      ...(result
        ? { ARTIFACT_NAME: "result.json", OUTPUT_DIR: dir }
        : { RESOLVE_FAILURE_CLASS: failureClass }),
      ...env,
    },
  });
  return client.seen;
}

const patches = (seen) => seen.requests.filter(([method]) => method === "PATCH");

for (const [name, options, reason] of [
  ["needs-human", { result: { status: "needs-human" } }, /needs-human/u],
  ["blocked", { result: { status: "blocked" } }, /blocked/u],
  ["exhausted turns", { failureClass: "max-turns" }, /maxTurns/u],
  [
    "a last failed attempt",
    { failureClass: "infrastructure", comments: [earlierFailure] },
    /infrastructure/u,
  ],
]) {
  test(`${name} sets Todo, names the reason and assigns who added the label`, async () => {
    const seen = await build(options);
    assert.deepEqual(
      seen.requests.map(([method]) => method),
      ["GET", "PATCH"],
    );
    assert.match(patches(seen)[0][1], /^Todo$/u);
    assert.deepEqual(seen.assigned, [starter.login]);
    assert.deepEqual(seen.removed, ["run:implement"]);
    assert.match(seen.posted[0], reason);
    assert.match(seen.posted[0], /status of this issue to `Todo`/u);
  });
}

for (const [name, options] of [
  ["a first failure", { failureClass: "infrastructure" }],
  ["a rate limit", { failureClass: "rate-limit" }],
  [
    "a saved checkpoint",
    { failureClass: "max-turns", env: { PATCH_KIND: "checkpoint", PUSHED: "true" } },
  ],
]) {
  test(`${name} sets Todo, keeps the label and assigns nobody`, async () => {
    const seen = await build(options);
    assert.match(patches(seen)[0][1], /^Todo$/u);
    assert.deepEqual([seen.assigned, seen.removed], [[], []]);
    assert.match(seen.posted[0], /status of this issue to `Todo`/u);
  });
}

const needsHuman = { result: { status: "needs-human" } };

test("after a manual start the person who started it is assigned", async () => {
  const seen = await build({
    ...needsHuman,
    adder: outsider,
    event: { eventName: "workflow_dispatch", payload: { sender: starter } },
  });
  assert.deepEqual(seen.assigned, [starter.login]);
});

test("an account that is not a listed person gives way to the only listed person", async () => {
  const seen = await build({ ...needsHuman, adder: outsider });
  assert.deepEqual(seen.assigned, [starter.login]);
});

for (const [name, people] of [
  ["no person", []],
  ["several people", [1, 2]],
]) {
  test(`nobody is assigned, and the comment says so, with ${name} on the list`, async () => {
    const standards = makeTemporaryDirectory("people-");
    const list = path.join(standards, "components/trusted-actors");
    fs.mkdirSync(list, { recursive: true });
    const actors = people.map((id) => ({ id, login: `person-${id}`, kind: "human" }));
    fs.writeFileSync(
      path.join(list, "trusted-actors.json"),
      JSON.stringify({ version: 1, actors }),
    );
    const seen = await build({ ...needsHuman, adder: outsider }, standards);
    assert.deepEqual(seen.assigned, []);
    assert.match(seen.posted[0], /Nobody is assigned/u);
  });
}

for (const [name, options, says] of [
  ["closed as already fixed", { result: { status: "already-fixed" } }, /Closing this issue/u],
  [
    "closed by a person during the build",
    { ...needsHuman, state: "closed" },
    /is closed, so its status is unchanged/u,
  ],
  [
    "closed during a build that failed",
    { failureClass: "infrastructure", state: "closed" },
    /is closed, so its status is unchanged/u,
  ],
]) {
  test(`an issue ${name} gets no status and stays closed`, async () => {
    const seen = await build(options);
    assert.deepEqual(patches(seen), []);
    assert.deepEqual(seen.assigned, []);
    assert.match(seen.posted[0], says);
  });
}

for (const [name, patch] of [
  [
    "refuses the status",
    async () => {
      throw new Error("refused");
    },
  ],
  ["answers without the status", async () => ({ data: {} })],
]) {
  test(`when GitHub ${name}, the log warns and the rest is done`, async () => {
    const seen = await build({ ...needsHuman, patch });
    assert.match(seen.warnings.join("\n"), /Could not set the status Todo on issue #7/u);
    assert.deepEqual(seen.assigned, [starter.login]);
    assert.match(seen.posted[0], /Could not set the status/u);
  });
}

test("the comment says that the label stayed and that nobody could be assigned", async () => {
  const seen = await build({
    failureClass: "max-turns",
    removeLabel: async () => {
      throw new Error("refused");
    },
    addAssignees: async () => ({ data: { assignees: [] } }),
  });
  assert.match(seen.posted[0], /Could not remove the label `run:implement`/u);
  assert.match(seen.posted[0], /Could not assign `listed-person`/u);
});
