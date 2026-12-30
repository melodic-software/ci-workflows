"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { runOperation } = require("./fleet.cjs");
const {
  CI_RULE,
  DEPENDENCY,
  HEAD,
  QUEUE_RULE,
  REPOSITORY,
  WORKFLOW_FILE,
  commitMessage,
  commitWith,
  fakeCore,
  httpError,
  labels,
  pull,
  run,
} = require("./fleet-fixtures.cjs");
const { HOLD_LABELS } = require("./pull-facts.cjs");
const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");

const SOURCE_CONTROL = "docs/conventions/source-control.yaml";
const MINOR = commitMessage("6.0.0", "6.1.0", "minor");
const LAST_PUSH = { __typename: "PullRequestCommit" };
const QUEUE_REMOVAL = { __typename: "RemovedFromMergeQueueEvent", reason: "manual" };
const MAJOR = {
  message: commitMessage("6.0.0", "7.0.0", "major"),
  pulls: [pull(7, { title: `build: bump ${DEPENDENCY} from 6.0.0 to 7.0.0` })],
};
const VERDICT = {
  user: { login: "github-actions[bot]" },
  body: `<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 sha=${HEAD} outcome=pass code=pass security=pass code_findings=0 security_findings=0 -->`,
};

const armedBy = (login, type = "Bot") => ({ auto_merge: { enabled_by: { login, type } } });
const BOT_ARMED = armedBy("github-actions[bot]");
const MERGED = [["mergePullRequest", "PR_7", HEAD]];

test("a ready in-tier update merges at its checked head where there is no queue", async () => {
  const { counts, mutations } = await run();
  assert.deepEqual(mutations, MERGED);
  assert.deepEqual(counts, { queued: 1, skipped: 0, failed: 0 });
});

test("a ready in-tier update enters the merge queue where the branch has one", async () => {
  const { counts, mutations } = await run({
    rules: [CI_RULE, QUEUE_RULE],
    pulls: [pull(7, BOT_ARMED)],
  });
  assert.deepEqual(mutations, [
    ["disablePullRequestAutoMerge", "PR_7", undefined],
    ["enqueuePullRequest", "PR_7", HEAD],
  ]);
  assert.equal(counts.queued, 1);
});

for (const mergeStateStatus of ["BLOCKED", "BEHIND", "DIRTY", "UNKNOWN"]) {
  test(`an update whose merge state is ${mergeStateStatus} waits`, async () => {
    const { counts, mutations } = await run({ states: [{ mergeStateStatus }] });
    assert.deepEqual(mutations, []);
    assert.deepEqual(counts, { queued: 0, skipped: 1, failed: 0 });
  });
}

test("a merge state that GitHub is still working out is read again", async () => {
  const { counts } = await run({
    states: [{ mergeStateStatus: "UNKNOWN" }, { mergeStateStatus: "CLEAN" }],
  });
  assert.equal(counts.queued, 1);
});

test("a pull request of another author is not even counted", async () => {
  const { counts, mutations } = await run({
    pulls: [pull(7, { user: { id: 1, login: "dependabot[bot]" } })],
  });
  assert.deepEqual(mutations, []);
  assert.deepEqual(counts, { queued: 0, skipped: 0, failed: 0 });
});

test("an update that the merge queue removed once is queued again", async () => {
  const { counts } = await run({
    states: [{ queueEvents: { nodes: [LAST_PUSH, QUEUE_REMOVAL] } }],
  });
  assert.equal(counts.queued, 1);
});

for (const [label, state] of [
  ["a draft", { isDraft: true }],
  [
    "an update that the merge queue removed twice since its last push",
    { queueEvents: { nodes: [LAST_PUSH, QUEUE_REMOVAL, QUEUE_REMOVAL] } },
  ],
  ["another base branch", { baseRefName: "release" }],
  ["an update already in the queue", { isInMergeQueue: true }],
]) {
  test(`${label} is left alone`, async () => {
    const { counts, mutations } = await run({ states: [state] });
    assert.deepEqual(mutations, []);
    assert.equal(counts.skipped, 1);
  });
}

test("a major update needs a clean verdict and proof of the review", async () => {
  const forged = await run({ ...MAJOR, comments: [VERDICT], unproven: "no review run was found" });
  assert.deepEqual(forged.mutations, []);
  assert.match(forged.log, /awaits a clean AI review verdict: no review run was found/u);
  const failed = { ...VERDICT, body: VERDICT.body.replace("outcome=pass", "outcome=fail") };
  const refused = await run({ ...MAJOR, comments: [failed] });
  assert.deepEqual(refused.mutations, []);
  assert.match(refused.log, /a verdict comment on this commit is not clean/u);
  const proven = await run({ ...MAJOR, comments: [VERDICT] });
  assert.deepEqual(proven.mutations, MERGED);
});

test("a community update needs proof of the review", async () => {
  const name = "docker/login-action";
  const community = {
    message: MINOR.replaceAll(DEPENDENCY, name),
    pulls: [pull(7, { title: `build: bump ${name} from 6.0.0 to 6.1.0` })],
  };
  const refused = await run({ ...community, unproven: "no review run was found" });
  assert.deepEqual(refused.mutations, []);
  assert.match(
    refused.log,
    /login-action is a community update and awaits a clean AI review verdict: no review run was found/u,
  );
  assert.deepEqual((await run(community)).mutations, MERGED);
});

for (const [label, options, readStandards, reason] of [
  [
    "whose standards setting cannot be read",
    { errors: { content: httpError(500, "Server Error") } },
    undefined,
    /automation\.json could not be read at the base: Server Error/u,
  ],
  [
    "whose policy is not valid",
    {},
    () => ({ text: "{" }),
    /policy\.json is not a readable dependabot policy/u,
  ],
]) {
  test(`nothing merges in a repository ${label}`, async () => {
    const { counts, mutations, log } = await run(options, (step) =>
      runOperation({ ...step, readStandards: readStandards ?? step.readStandards }),
    );
    assert.deepEqual(mutations, []);
    assert.deepEqual(counts, { queued: 0, skipped: 1, failed: 0 });
    assert.match(log, reason);
  });
}

const FAILS_GATE = { title: "other" };
const LISTED = [{ filename: ".github/workflows/on-pull-request-review.yml" }];
const DISARMED = [["disablePullRequestAutoMerge", "PR_7", undefined]];

for (const [label, overrides, options] of [
  ["the gate refuses", FAILS_GATE, {}],
  [
    "the gate refuses while its checks run",
    FAILS_GATE,
    { states: [{ mergeStateStatus: "BLOCKED" }] },
  ],
  ["changes a listed path", {}, { files: LISTED }],
  ["no policy allows", {}, { rules: [QUEUE_RULE] }],
]) {
  test(`auto-merge that a bot turned on is turned off for an update that ${label}`, async () => {
    for (const login of ["github-actions[bot]", "melodic-standards-sync[bot]"]) {
      const { counts, mutations, outputs } = await run({
        pulls: [pull(7, { ...overrides, ...armedBy(login) })],
        ...options,
      });
      assert.deepEqual(mutations, DISARMED);
      assert.equal(outputs["writes-contents"], "true");
      assert.deepEqual(counts, { queued: 0, skipped: 1, failed: 0 });
    }
  });
}

for (const [label, options, reason] of [
  [
    "a commit by someone else before the Dependabot commit",
    { commits: [commitWith(MINOR, { sha: "c", author: { id: 1 } }), commitWith(MINOR)] },
    /commit c is not a verified Dependabot commit/u,
  ],
  [
    "a Dependabot author name on a commit that GitHub did not sign",
    { commits: [commitWith(MINOR, { committer: { id: 1 } })] },
    /is not a verified Dependabot commit/u,
  ],
  [
    "a Dependabot commit without a valid signature",
    {
      commits: [
        commitWith(MINOR, {
          commit: { message: MINOR, verification: { verified: false, reason: "unsigned" } },
        }),
      ],
    },
    /is not a verified Dependabot commit/u,
  ],
  [
    "a head that moved after the list was read",
    { commits: [commitWith(MINOR, { sha: "d".repeat(40) })] },
    /head moved/u,
  ],
  [
    "a review-only dependency without a proven review",
    {
      unproven: "no review run was found",
      reviewOnly: [{ repository: "melodic-software/target", dependency: DEPENDENCY }],
    },
    /review-only dependency and awaits a clean AI review verdict/u,
  ],
  [
    "a changed file that is not a dependency file",
    { files: [WORKFLOW_FILE, { filename: "src/a.cjs", status: "modified" }] },
    /src\/a\.cjs is modified, which a github-actions update does not do/u,
  ],
  ["a new workflow file", { files: [{ ...WORKFLOW_FILE, status: "added" }] }, /ci\.yml is added/u],
  ["no changed file", { files: [] }, /it changes no file/u],
  ...HOLD_LABELS.map((name) => [
    `an update with the label ${name}`,
    { states: [{ labels: labels(name) }] },
    /it carries the .+ label/u,
  ]),
]) {
  test(`${label} is refused, and an earlier arm is taken back`, async () => {
    const { counts, mutations, log } = await run({ pulls: [pull(7, BOT_ARMED)], ...options });
    assert.deepEqual(mutations, DISARMED);
    assert.deepEqual(counts, { queued: 0, skipped: 1, failed: 0 });
    assert.match(log, reason);
  });
}

test("auto-merge stays on for a refused update when a person turned it on, or a bot did and it only waits", async () => {
  const person = pull(7, { ...FAILS_GATE, ...armedBy("someone", "User") });
  assert.deepEqual((await run({ pulls: [person] })).mutations, []);
  const waiting = await run({
    pulls: [pull(7, BOT_ARMED)],
    states: [{ mergeStateStatus: "BLOCKED" }],
  });
  assert.deepEqual(waiting.mutations, []);
  assert.equal(waiting.outputs["has-work"], undefined);
});

for (const [label, change] of [
  ["a newer commit", { head: { sha: "c".repeat(40), ref: "x" } }],
  ["a person's auto-merge", armedBy("someone", "User")],
  ["no auto-merge", { auto_merge: null }],
]) {
  test(`an update with ${label} by the time of the write keeps its state`, async () => {
    const { mutations } = await run({
      pulls: [pull(7, { ...FAILS_GATE, ...BOT_ARMED })],
      beforeMerge: ({ pulls }) => Object.assign(pulls[0], change),
    });
    assert.deepEqual(mutations, []);
  });
}

test("an auto-merge that cannot be turned off is a failure", async () => {
  const { counts, log } = await run({
    pulls: [pull(7, { ...FAILS_GATE, ...BOT_ARMED })],
    errors: { disablePullRequestAutoMerge: httpError(403) },
  });
  assert.equal(counts.failed, 1);
  assert.match(log, /^warning: #7: .*HTTP 403/mu);
});

for (const [label, options] of [
  ["CI Status is not a required check", { rules: [QUEUE_RULE] }],
  ["the repository does not use standards", { contents: { [SOURCE_CONTROL]: null } }],
]) {
  test(`nothing merges when ${label}, and the log says so`, async () => {
    const { counts, mutations, log } = await run(options);
    assert.deepEqual(mutations, []);
    assert.equal(counts.skipped, 1);
    assert.match(log, /^warning: melodic-software\/target: /mu);
  });
}

for (const name of ["repo", "rules", "pulls"]) {
  test(`an unreadable ${name} fails the repository and changes nothing`, async () => {
    const { mutations, log } = await run({ errors: { [name]: httpError(500) } });
    assert.deepEqual(mutations, []);
    assert.match(log, /^failed: melodic-software\/target: .*\(HTTP 500\)/mu);
    assert.doesNotMatch(log, /secret detail/u);
  });
}

test("one pull request that cannot be read does not stop the next", async () => {
  const { counts, log } = await run({
    pulls: [pull(7), pull(8)],
    errors: { commits: httpError(500) },
  });
  assert.deepEqual(counts, { queued: 0, skipped: 0, failed: 2 });
  assert.match(log, /^failed: /mu);
});

test("a dry run changes nothing and says what it would do", async () => {
  const { counts, mutations, log } = await run({
    dryRun: true,
    pulls: [pull(7), pull(8, { title: "not what the commit says", ...BOT_ARMED })],
  });
  assert.deepEqual(mutations, []);
  assert.deepEqual(counts, { queued: 1, skipped: 1, failed: 0 });
  assert.match(log, /Dry run: would merge #7/u);
  assert.match(log, /Dry run: would turn off the auto-merge of #8/u);
  assert.match(log, /summary: .*dry run/iu);
});

test("a repository name that is not one owner/repo is named as the cause", async () => {
  const { log } = await run({ env: { REPOSITORY: "target" } });
  assert.match(log, /failed: target: the repository is not one owner\/repo name\./u);
});

test("a merge without a write token names the missing token", async () => {
  const { core, lines } = fakeCore();
  const about = { full_name: REPOSITORY, default_branch: "main", visibility: "public" };
  await runOperation({
    github: { rest: { repos: { get: async () => ({ data: about }) } } },
    core,
    env: { OPERATION: "merge", REPOSITORY, WRITE_TOKEN: "" },
  });
  assert.deepEqual(lines, [`failed: ${REPOSITORY}: no write token was given.`]);
});

async function list(repositories, results) {
  const { core, lines, outputs } = fakeCore();
  const github = {
    rest: { pulls: { list: "list" } },
    paginate: async (_method, { owner, repo }) => {
      const result = results[`${owner}/${repo}`];
      if (result instanceof Error) throw result;
      return result;
    },
  };
  await runOperation({
    github,
    core,
    env: { OPERATION: "list", OWNER: "melodic-software", REPOSITORIES: repositories },
  });
  return { log: lines.join("\n"), outputs };
}

test("only repositories with open Dependabot pull requests get a job, and an unreadable one keeps its job", async () => {
  const { log, outputs } = await list(
    "melodic-software/a, melodic-software/b\nmelodic-software/.c",
    {
      "melodic-software/a": [pull(4711), { user: { id: 1 } }],
      "melodic-software/b": [{ user: { id: 1 } }],
      "melodic-software/.c": httpError(404),
    },
  );
  assert.deepEqual(JSON.parse(outputs.matrix), {
    include: [
      { repository: "melodic-software/a", name: "a" },
      { repository: "melodic-software/.c", name: ".c" },
    ],
  });
  assert.equal(outputs["has-work"], "true");
  assert.match(log, /melodic-software\/a: 1 open/u);
  assert.doesNotMatch(log, /4711|secret detail/u);
});

test("no open Dependabot pull request means no job", async () => {
  const { outputs } = await list("melodic-software/a", { "melodic-software/a": [] });
  assert.equal(outputs["has-work"], "false");
});

for (const repositories of ["", "other/a", "melodic-software/a/b", "melodic-software/a$(id)"]) {
  test(`the repository list ${JSON.stringify(repositories)} is refused`, async () => {
    const { log, outputs } = await list(repositories, {});
    assert.match(log, /^failed: /mu);
    assert.equal(outputs.matrix, undefined);
  });
}

test("each label that PR Check Contract blocks on holds an update", () => {
  const contract = fs.readFileSync(
    path.join(__dirname, "../pr-require-checks/check-contract/run.sh"),
    "utf8",
  );
  const defaults = [
    ...contract.matchAll(/^(?:DO_NOT_MERGE|HOLD)_LABEL="\$\{\w+:-([\w-]+)\}"$/gmu),
  ].map(([, name]) => name);
  assert.equal(defaults.length, 2);
  for (const name of defaults) assert.ok(HOLD_LABELS.includes(name), name);
});

const workflow = parseWorkflow(
  fs.readFileSync(
    path.join(__dirname, "../../workflows/pr-automerge-dependabot-fleet.yml"),
    "utf8",
  ),
);
const permissions = (step) =>
  Object.fromEntries(Object.entries(step.with).filter(([key]) => key.startsWith("permission-")));

test("a dry run without session pull requests is the default", () => {
  const { inputs } = workflow.on.workflow_call;
  assert.equal(inputs["dry-run"].default, true);
  assert.equal(inputs["session-pull-requests"].default, false);
});

test("the list token only reads pull requests", () => {
  const [mint, select] = workflow.jobs["select-repositories"].steps;
  assert.deepEqual(permissions(mint), { "permission-pull-requests": "read" });
  assert.match(mint.with.repositories, /^\S+ inputs\.repositories \S+$/u);
  assert.equal(mint["continue-on-error"], true);
  assert.match(select.with.token, / steps\.token\.outputs\.token \|\| github\.token /u);
});

test("each repository is judged with tokens that only read, and only a decision gets a token that writes", () => {
  const job = workflow.jobs["automerge-dependabot-prs"];
  assert.equal(job.strategy["fail-fast"], false);
  const [token, review, evaluate, write, merge] = job.steps;
  assert.deepEqual(permissions(token), {
    "permission-contents": "read",
    "permission-pull-requests": "read",
  });
  assert.deepEqual(permissions(review), { "permission-actions": "read" });
  assert.equal(review.if, undefined);
  for (const step of [evaluate, merge]) {
    assert.match(step.with["review-token"], /^\S+ steps\.review-token\.outputs\.token \S+$/u);
  }
  assert.equal(review["continue-on-error"], true);
  assert.equal(evaluate.with["write-token"], undefined);
  assert.doesNotMatch(JSON.stringify(evaluate), /steps\.write-token/u);
  for (const step of [token, review, write]) {
    assert.match(step.with.repositories, /^\S+ matrix\.name \S+$/u);
  }
  for (const step of [write, merge]) {
    assert.match(
      step.if,
      /^\S+ !inputs\.dry-run && steps\.evaluate\.outputs\.has-work == 'true' \S+$/u,
    );
  }
  const written = permissions(write);
  assert.match(
    written["permission-contents"],
    / steps\.evaluate\.outputs\.writes-contents == 'true' && 'write' \|\| '' /u,
  );
  assert.match(
    written["permission-workflows"],
    / steps\.evaluate\.outputs\.has-workflow-changes == 'true' && 'write' \|\| '' /u,
  );
  assert.equal(job.steps.length, 5);
});
