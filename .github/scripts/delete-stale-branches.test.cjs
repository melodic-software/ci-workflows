"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const load = (name) =>
  import(pathToFileURL(path.join(__dirname, "../actions/delete-stale-branches", name)).href);

const REPO = "acme/demo";
const SHA = "a".repeat(40);
const candidate = {
  name: "work-resolve-issue/issue-12-345-1",
  sha: SHA,
  rule: "pr-merged",
  issue: 12,
  pr: 34,
};

async function capOf(raw) {
  const { plan } = await load("cleanup.mjs");
  const { summary } = await plan(
    { REPOSITORY: REPO, MAX_DELETES_PER_RUN: raw },
    {
      call: async (_method, apiPath) =>
        apiPath === `/repos/${REPO}` ? { default_branch: "main" } : [],
      log: () => {},
    },
  );
  return Number(/Cap (\d+)\./u.exec(summary)[1]);
}

test("the delete cap accepts 0 to 100 and falls back to 25", async () => {
  const raws = [undefined, "", "0", "7", "100", "101", "-1", "1.5", "abc"];
  assert.deepEqual(await Promise.all(raws.map(capOf)), [25, 25, 0, 7, 100, 25, 25, 25, 25]);
});

test("the delete stage refuses a candidate list over the cap", async () => {
  const { remove } = await load("cleanup.mjs");
  await assert.rejects(
    remove(
      { REPOSITORY: REPO, DRY_RUN: "false", MAX_DELETES_PER_RUN: "0" },
      {
        call: async () => ({ default_branch: "main", node_id: "R_1" }),
        list: { repo: REPO, planned: [candidate] },
        log: () => {},
      },
    ),
    /over the cap of 0/u,
  );
});

test("a dry run reads through GraphQL and refuses every change", async (t) => {
  const { client } = await load("cleanup.mjs");
  const fetched = t.mock.method(globalThis, "fetch", async () => Response.json({ data: {} }));
  const call = client({}, { pace: async () => {}, dryRun: true });
  await call("POST", "/graphql", { query: "query { viewer { login } }" });
  for (const [method, apiPath, body] of [
    ["POST", "/graphql", { query: "mutation { updateRefs }" }],
    ["DELETE", `/repos/${REPO}/git/refs/heads/a`],
  ]) {
    await assert.rejects(call(method, apiPath, body), /dry-run refuses/u);
  }
  assert.equal(fetched.mock.callCount(), 1);
});

test("laneIssue reads the issue number of a lane branch only", async () => {
  const { laneIssue } = await load("rules.mjs");
  const names = [
    candidate.name,
    "work-resolve-issue/issue-0-345-1",
    "work-resolve-issue/issue-12-345",
    "work-resolve-issue/issue-12-345-1\n",
    "x/work-resolve-issue/issue-12-345-1",
    "work-unblock/issue-12-345-1",
    undefined,
  ];
  assert.deepEqual(names.map(laneIssue), [12, null, null, null, null, null, null]);
});

async function removeWith(tipAfterFailure) {
  const { remove } = await load("cleanup.mjs");
  let tipReads = 0;
  const ledger = [];
  const call = async (method, apiPath) => {
    if (method === "POST") throw new Error("refused");
    if (apiPath === `/repos/${REPO}`) return { default_branch: "main", node_id: "R_1" };
    if (apiPath.includes("/git/ref/heads/")) {
      tipReads += 1;
      return tipReads === 1 ? { object: { sha: SHA } } : tipAfterFailure();
    }
    return [];
  };
  const result = await remove(
    { REPOSITORY: REPO, DRY_RUN: "false" },
    {
      call,
      clock: () => "now",
      list: { repo: REPO, planned: [candidate] },
      append: (entry) => ledger.push(entry),
      log: () => {},
    },
  );
  return { ...result, ledger };
}

test("a refused delete is reported as moved or failed from the tip read after it", async () => {
  const failedReason = "the delete failed: refused";
  const same = await removeWith(() => ({ object: { sha: SHA } }));
  assert.equal(same.skipped[0].reason, failedReason);
  assert.equal(same.ledger[1].reason, failedReason);

  const unread = await removeWith(() => {
    throw new Error("down");
  });
  assert.equal(unread.skipped[0].reason, failedReason);
  assert.equal(unread.ledger.length, 1);

  const gone = await removeWith(() => null);
  assert.equal(
    gone.skipped[0].reason,
    "the tip moved to nothing before the delete; GitHub refused it",
  );
});

const MOVED = "b".repeat(40);
const LANE = candidate.name;

function linkedAnswer(pulls, { query, variables }) {
  assert.match(query, /^query\b/u);
  const { linked, linkedCount = linked?.length } = pulls.find(
    ({ number }) => number === variables.number,
  );
  if (!linked) return { data: { repository: { pullRequest: null } } };
  const nodes = linked.map(([repo, number]) => ({ number, repository: { nameWithOwner: repo } }));
  const closingIssuesReferences = { totalCount: linkedCount, nodes };
  return { data: { repository: { pullRequest: { closingIssuesReferences } } } };
}

async function verdictOf(branch, answers = {}) {
  const { evaluate } = await load("evaluate.mjs");
  const { pulls = [], issues = {}, ahead = 0, rules = [] } = answers;
  const call = async (_method, apiPath, body) => {
    if (apiPath === "/graphql") return linkedAnswer(pulls, body);
    if (apiPath.includes("/pulls?")) return pulls;
    if (apiPath.includes("/compare/")) return { ahead_by: ahead };
    if (apiPath.includes("/rules/")) return rules;
    return issues[/issues\/(\d+)$/u.exec(apiPath)[1]] ?? null;
  };
  const context = { repo: REPO, owner: "acme", defaultBranch: "main" };
  return evaluate(call, context, { name: "topic", sha: SHA, ...branch });
}

const pullOf = (over) => ({
  number: 34,
  state: "closed",
  merged_at: "2026-01-01T00:00:00Z",
  head: { sha: SHA },
  body: "Refs: #8",
  linked: [
    [REPO, 5],
    ["acme/other", 7],
    [REPO.toUpperCase(), 6],
  ],
  ...over,
});
const closedIssues = { 5: { state: "closed" }, 6: { state: "closed" }, 12: { state: "closed" } };

test("evaluate keeps a branch that is in use", async () => {
  const about = { issue: 5, pr: 34 };
  const pulls = [pullOf()];
  assert.deepEqual(await verdictOf({ protected: true }), { verdict: "keep", reason: "protected" });
  assert.deepEqual(await verdictOf({}, { pulls: [pullOf({ state: "open" })] }), {
    verdict: "keep",
    reason: "open pull request",
    pr: 34,
  });
  assert.deepEqual(await verdictOf({ name: LANE }, { issues: { 12: { state: "open" } } }), {
    verdict: "keep",
    reason: "its issue is open",
    issue: 12,
    pr: null,
  });
  assert.deepEqual(
    await verdictOf({}, { pulls, issues: { ...closedIssues, 6: { state: "open" } } }),
    { verdict: "keep", reason: "linked issue #6 is open", issue: 6, pr: 34 },
  );
  assert.deepEqual(await verdictOf({}, { pulls, issues: closedIssues, rules: [{}] }), {
    verdict: "keep",
    reason: "a ruleset applies to it",
    ...about,
  });
});

test("evaluate reports a branch that a person must judge", async () => {
  const about = { issue: 5, pr: 34 };
  const moved = { head: { sha: MOVED } };
  const cases = [
    [{}, {}, "never had a pull request", {}],
    [{ name: LANE }, {}, "its issue could not be read", { issue: 12, pr: null }],
    [{}, { pulls: [pullOf()] }, "linked issue #5 could not be read", about],
    [
      {},
      { pulls: [pullOf(moved)], issues: closedIssues, ahead: null },
      "its commits ahead of the default branch could not be read",
      about,
    ],
    [
      {},
      { pulls: [pullOf(moved)], issues: closedIssues, ahead: 2 },
      "merged, then 2 commit(s) ahead of main",
      about,
    ],
    [
      {},
      { pulls: [pullOf({ ...moved, merged_at: null })], issues: closedIssues },
      "pull request closed unmerged, then the tip moved",
      about,
    ],
    [
      {},
      { pulls: [pullOf()], issues: closedIssues, rules: null },
      "the rules for it could not be read",
      about,
    ],
  ];
  for (const [branch, answers, reason, extra] of cases) {
    const verdict = await verdictOf(branch, answers);
    assert.deepEqual(verdict, { verdict: "report", reason, ...extra });
  }
});

test("a branch stays when GitHub does not give all linked issues of its pull request", async () => {
  for (const over of [{ linkedCount: 4 }, { linked: null }]) {
    const pulls = [pullOf(over)];
    await assert.rejects(verdictOf({}, { pulls, issues: closedIssues }), /could not all be read/u);
    const { results } = await planOf(["topic"], { pull: pulls[0] });
    assert.equal(results[0].verdict, "report");
  }
});

test("evaluate names the rule that lets a branch go", async () => {
  const moved = { head: { sha: MOVED } };
  const pullCases = [
    [{}, "pr-merged"],
    [moved, "pr-merged-no-commits-ahead"],
    [{ merged_at: null }, "pr-closed"],
    [{ linked: [] }, "pr-merged"],
  ];
  for (const [over, rule] of pullCases) {
    const verdict = await verdictOf({}, { pulls: [pullOf(over)], issues: closedIssues });
    const issue = over.linked ? null : 5;
    assert.deepEqual(verdict, { verdict: "delete", rule, issue, pr: 34 });
  }
  assert.deepEqual(await verdictOf({ name: LANE }, { issues: closedIssues }), {
    verdict: "delete",
    rule: "lane-issue-closed",
    issue: 12,
    pr: null,
  });
});

async function planOf(names, { env = {}, remaining, failing, pull = pullOf({ linked: [] }) } = {}) {
  const { plan } = await load("cleanup.mjs");
  const logged = [];
  const call = async (_method, apiPath, body) => {
    if (apiPath === `/repos/${REPO}`) return { default_branch: "main" };
    if (apiPath === "/graphql") return linkedAnswer([pull], body);
    if (apiPath.includes("/branches?"))
      return names.map((name) => ({ name, commit: { sha: SHA } }));
    if (failing && apiPath.includes(failing)) throw new Error("down");
    if (apiPath.includes("/pulls?")) return [pull];
    return [];
  };
  if (remaining !== undefined) call.remaining = () => remaining;
  const result = await plan(
    { REPOSITORY: REPO, DRY_RUN: "false", ...env },
    { call, log: (line) => logged.push(line) },
  );
  return { ...result, order: result.results.map((r) => r.name), logged };
}

test("plan stops at the cap and says how many branches are left", async () => {
  const result = await planOf(["main", "a", "b", "c"], { env: { MAX_DELETES_PER_RUN: "2" } });
  assert.deepEqual(result.order, ["main", "a", "b"]);
  assert.equal(result.unevaluated, 1);
  assert.deepEqual(result.list.planned.at(-1), {
    name: "b",
    sha: SHA,
    rule: "pr-merged",
    issue: null,
    pr: 34,
  });
  assert.deepEqual(result.logged, [
    "will delete 2 of 2 deletable branch(es) (cap 2); 4 branch(es) listed",
  ]);
  const text = `### Branch cleanup plan

4 branches: 2 deletable, 0 kept, 0 for a person, 1 excluded. Cap 2.

#### Listed for the delete job (2)

| Branch | SHA | Rule | Issue | PR |
| --- | --- | --- | --- | --- |
| \`a\` | aaaaaaaaaaaa | pr-merged |  | #34 |
| \`b\` | aaaaaaaaaaaa | pr-merged |  | #34 |

1 branch(es) not evaluated this run (cap 2 reached or call budget spent); the next run starts at a different point in the listing.

#### For a person (0)


#### Kept (0)
`;
  assert.equal(result.summary, text);
});

test("plan stops when its call budget is spent and starts elsewhere in the next run", async () => {
  const names = ["a", "b", "c", "d", "e"];
  const env = { MAX_DELETES_PER_RUN: "0" };
  const first = await planOf(names, { env, remaining: 12 });
  assert.deepEqual(first.order, ["a", "b", "c"]);
  assert.equal(first.unevaluated, 2);
  const second = await planOf(names, { env: { ...env, GITHUB_RUN_NUMBER: "1" }, remaining: 12 });
  assert.deepEqual(second.order, ["c", "d", "e"]);
  await assert.rejects(planOf(names, { env, remaining: 1 }), /does not cover 0 deletes/u);
});

test("plan reports a branch whose reads fail and goes on", async () => {
  const result = await planOf(["bad", "good"], {
    env: { DRY_RUN: "true" },
    failing: "/branches/bad",
  });
  assert.deepEqual(
    result.results.map((r) => [r.verdict, r.reason]),
    [
      ["report", "a read failed: down"],
      ["delete", undefined],
    ],
  );
  assert.match(result.summary, /plan \(dry-run: nothing deleted\).*Would delete \(1\)/su);
  assert.match(result.summary, /- `bad`: a read failed: down/u);
});

async function removeAll({ env = {}, repository, reads = {} } = {}) {
  const { remove } = await load("cleanup.mjs");
  const ledger = [];
  const call = async (method, apiPath) => {
    if (method === "POST") return {};
    if (apiPath === `/repos/${REPO}`)
      return repository ?? { default_branch: "main", node_id: "R_1" };
    if (apiPath.includes("/git/ref/heads/")) {
      if (reads.tip === "down") throw new Error("down");
      return { object: { sha: reads.tip ?? SHA } };
    }
    return (apiPath.includes("&head=") ? reads.from : reads.into) ?? [];
  };
  const result = await remove(
    { REPOSITORY: REPO, DRY_RUN: "false", ...env },
    {
      call,
      clock: () => "now",
      list: { repo: REPO, planned: [candidate] },
      append: (entry) => ledger.push(entry),
      log: () => {},
    },
  );
  return { ...result, ledger };
}

test("remove deletes a listed branch after it is written to the ledger", async () => {
  const { deleted, skipped, ledger, summary } = await removeAll();
  const { name, ...facts } = candidate;
  assert.deepEqual(deleted, [{ repo: REPO, branch: name, ...facts, deletedAt: "now" }]);
  assert.deepEqual(ledger, deleted);
  assert.deepEqual(skipped, []);
  assert.match(summary, /^### Branch cleanup\n\n#### Deleted \(1\).*\| #12 \| #34 \|$/su);
});

test("remove deletes nothing in a dry run", async () => {
  const { deleted, ledger, summary } = await removeAll({ env: { DRY_RUN: "true" } });
  assert.deepEqual([deleted, ledger], [[], []]);
  assert.match(summary, /\(dry-run: nothing deleted\).*Would delete \(1\).*issue-12-345-1/su);
});

test("remove skips a branch that changed since the plan", async () => {
  for (const [reads, reason] of [
    [{ tip: MOVED }, `the tip moved to ${MOVED} since the listing`],
    [{ from: [{}] }, "a pull request from it is open"],
    [{ into: [{}] }, "a pull request into it is open"],
    [{ tip: "down" }, "a re-read failed: down"],
  ]) {
    const { deleted, skipped, failed, ledger, summary } = await removeAll({ reads });
    assert.deepEqual([deleted, ledger, failed], [[], [], 0]);
    assert.equal(skipped[0].reason, reason);
    assert.match(summary, /#### Skipped at delete time/u);
  }
});

test("both stages stop when the repository cannot be read", async () => {
  await assert.rejects(removeAll({ repository: {} }), /default branch could not be read/u);
  await assert.rejects(
    removeAll({ repository: { default_branch: "main" } }),
    /repository id could not be read/u,
  );
});
