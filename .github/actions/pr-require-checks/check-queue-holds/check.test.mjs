import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  GATE_FAILURE,
  pullRequestAnswer,
  runGate,
  runGateScript,
  UNPROVEN_EXIT_ANSWERS,
} from "../../_review-verdict/merge-group-exit-fixture.mjs";
import { checkQueueHolds, main, parseOptions } from "./check.mjs";

const SHA = "a".repeat(40);
const MG_REF = `refs/heads/gh-readonly-queue/main/pr-20-${SHA}`;
const APP_AUTHOR = { __typename: "Bot", databaseId: 777 };
const APP_NEEDS_ISSUE = { "automation-app-id": 777, "require-linked-issue-for-app": true };

function makeNode(position, pr) {
  return {
    position,
    pullRequest: {
      id: `PR_${pr.number}`,
      number: pr.number,
      body: pr.body ?? "",
      labels: pr.labels ?? { totalCount: 0, nodes: [] },
      author: pr.author ?? { __typename: "User" },
    },
  };
}

function makeQueue(nodes, totalCount = nodes.length) {
  return { data: { repository: { mergeQueue: { entries: { totalCount, nodes } } } } };
}

const linksOf = (issues) => ({
  data: {
    nodes: [
      {
        closingIssuesReferences: {
          totalCount: issues.length,
          nodes: issues.map((number) => ({
            number,
            state: "OPEN",
            repository: { nameWithOwner: "acme/app" },
          })),
        },
      },
    ],
  },
});

function check(
  nodes,
  { options = {}, labels = "do-not-merge", totalCount, rest = () => [], links = linksOf([]) } = {},
) {
  return checkQueueHolds({
    gh: { queryMergeQueue: () => makeQueue(nodes, totalCount), queryLinks: () => links, rest },
    githubRef: MG_REF,
    repository: "acme/app",
    options: parseOptions(JSON.stringify(options), labels),
  });
}

describe("check-queue-holds", () => {
  test("passes when own PR and upstream PR carry no hold labels", async () => {
    const res = await check([makeNode(1, { number: 15 }), makeNode(2, { number: 20 })], {
      labels: "do-not-merge,human-gated",
    });
    assert.equal(res.held, false);
    assert.deepEqual(res.checkedPrs, [15, 20]);
  });

  test("blocks merge group when an upstream PR carries a hold label", async () => {
    const held = { totalCount: 1, nodes: [{ name: "do-not-merge" }] };
    const res = await check(
      [makeNode(1, { number: 15, labels: held }), makeNode(2, { number: 20 })],
      { labels: "do-not-merge,human-gated" },
    );
    assert.equal(res.held, true);
    assert.match(res.findings[0], /upstream of #20/u);
    assert.match(res.findings[0], /do-not-merge/u);
  });

  test("fails closed when queue is truncated or own PR is missing", async () => {
    await assert.rejects(
      check([makeNode(1, { number: 20 })], { totalCount: 2 }),
      /could not be validated/u,
    );
  });

  test("enforces kill switch, app issue linkage, and untrusted timeline removal", async () => {
    const res = await check([makeNode(1, { number: 20, author: APP_AUTHOR })], {
      links: linksOf([5]),
      options: {
        "kill-switch-active": true,
        ...APP_NEEDS_ISSUE,
        "check-linked-issue-trust": true,
        "trusted-human-ids": [101],
      },
      rest(endpoint) {
        if (endpoint.includes("/issues/5/timeline")) {
          return [
            {
              event: "unlabeled",
              label: { name: "untrusted-input" },
              actor: { type: "User", id: 999 },
              performed_via_github_app: null,
            },
          ];
        }
        assert.equal(endpoint, "repos/acme/app/issues/5");
        return { labels: [] };
      },
    });
    assert.equal(res.held, true);
    assert.equal(res.findings.length, 2);
    assert.match(res.findings[0], /kill switch/u);
    assert.match(res.findings[1], /untrusted label removed/u);
  });

  test("allows automation PR changing only baseline-only-files without issue link", async () => {
    const res = await check([makeNode(1, { number: 20, author: APP_AUTHOR })], {
      options: { ...APP_NEEDS_ISSUE, "baseline-only-files": ["baselines/ratchet.json"] },
      rest(endpoint) {
        if (endpoint === "repos/acme/app/pulls/20") {
          return { changed_files: 1 };
        }
        if (endpoint.includes("/pulls/20/files")) {
          return [{ filename: "baselines/ratchet.json" }];
        }
        return [];
      },
    });
    assert.equal(res.held, false);
  });

  test("an issue that the text of an automation PR only names is no linked issue", async () => {
    const body = "> Closes #10\n\n`Closes #10`";
    const res = await check([makeNode(1, { number: 20, body, author: APP_AUTHOR })], {
      options: APP_NEEDS_ISSUE,
    });
    assert.equal(res.held, true);
    assert.match(res.findings[0], /must link exactly one issue/u);
  });

  test("an untrusted label on a linked issue holds the pull request", async () => {
    const run = (labels) =>
      check([makeNode(1, { number: 20, author: APP_AUTHOR })], {
        links: linksOf([5]),
        options: { "check-linked-issue-trust": true, "trusted-human-ids": [101] },
        rest: (endpoint) => (endpoint.includes("/timeline") ? [] : { labels }),
      });
    assert.deepEqual((await run([{ name: "ready" }])).findings, []);
    assert.match((await run([{ name: "Untrusted-input" }])).findings[0], /untrusted provenance/u);
    assert.match((await run(undefined)).findings[0], /labels of linked issue #5/u);
  });

  test("a refused answer about the links stops the check with its reason", async () => {
    await assert.rejects(
      check([makeNode(1, { number: 20, author: APP_AUTHOR })], {
        options: APP_NEEDS_ISSUE,
        links: { errors: [{ message: "gh: HTTP 502" }] },
      }),
      /gh: HTTP 502/u,
    );
  });

  for (const [name, links, status, output] of [
    ["passes with exactly one linked issue", linksOf([5]), 0, /no holds active/u],
    ["holds without a linked issue", linksOf([]), 1, /must link exactly one issue/u],
    ["fails when gh gets no answer", undefined, 1, /^::error::gh: HTTP 502$/mu],
  ]) {
    test(`asks GitHub itself for the links and ${name}`, (t) => {
      const run = runGateScript(
        t,
        new URL("./check.mjs", import.meta.url),
        {
          GITHUB_REF: MG_REF,
          GITHUB_REPOSITORY: "acme/app",
          OPTIONS_JSON: JSON.stringify(APP_NEEDS_ISSUE),
        },
        {
          queue: makeQueue([makeNode(1, { number: 20, author: APP_AUTHOR })]),
          links,
          prNumber: 20,
        },
      );
      assert.equal(run.status, status);
      assert.match(`${run.stdout}${run.stderr}`, output);
    });
  }

  describe("when the queue has no entry of its own pull request", () => {
    const SCRIPT = new URL("./check.mjs", import.meta.url);
    const GATE_ENV = { GITHUB_REF: MG_REF, GITHUB_REPOSITORY: "acme/app" };
    const otherEntry = makeNode(1, { number: 21 });

    async function runMain(t, { queue = makeQueue([otherEntry]), answer }) {
      const asked = [];
      const result = await runGate(t, main, GATE_ENV, {
        queryMergeQueue: () => queue,
        queryPullRequestState(vars) {
          asked.push(vars);
          return answer;
        },
      });
      return { asked, ...result };
    }

    for (const [state, reason] of [
      ["MERGED", "#20 is already merged"],
      ["OPEN", "#20 is no longer in the merge queue"],
      ["CLOSED", "#20 is no longer in the merge queue"],
    ]) {
      test(`passes with one notice when it is ${state} and not queued`, async (t) => {
        const answer = pullRequestAnswer({ state, isInMergeQueue: false });
        assert.deepEqual(await runMain(t, { answer }), {
          status: 0,
          asked: [{ owner: "acme", repo: "app", prNumber: 20 }],
          stdout: [`::notice::${reason}, so this merge group has nothing left to hold back.\n`],
          stderr: [],
        });
      });
    }

    test("passes when the merged pull request was the last entry", async (t) => {
      const answer = pullRequestAnswer({ state: "MERGED", isInMergeQueue: false });
      const { status } = await runMain(t, { queue: makeQueue([]), answer });
      assert.equal(status, 0);
    });

    for (const [name, answer, cause] of UNPROVEN_EXIT_ANSWERS) {
      test(`fails when ${name}`, async (t) => {
        const { status, stdout, stderr } = await runMain(t, { answer });
        assert.equal(status, 1);
        assert.deepEqual(stdout, []);
        assert.match(stderr.join(""), GATE_FAILURE);
        assert.match(stderr.join(""), cause);
      });
    }

    for (const [name, state, reason] of [
      ["merged", "MERGED", "is already merged"],
      ["out of the queue", "OPEN", "is no longer in the merge queue"],
    ]) {
      test(`asks GitHub itself and passes when the pull request is ${name}`, (t) => {
        const { status, stdout } = runGateScript(t, SCRIPT, GATE_ENV, {
          queue: makeQueue([otherEntry]),
          state: pullRequestAnswer({ state, isInMergeQueue: false }),
          prNumber: 20,
        });
        assert.equal(
          stdout,
          `::notice::#20 ${reason}, so this merge group has nothing left to hold back.\n`,
        );
        assert.equal(status, 0);
      });
    }

    for (const [name, queue, cause] of [
      ["queue", null, /did not return the complete queue \(gh: HTTP 502\)/u],
      [
        "state",
        makeQueue([otherEntry]),
        /did not say whether it is merged or queued \(gh: HTTP 502\)/u,
      ],
    ]) {
      test(`names the cause and the fix when gh cannot read the ${name}`, (t) => {
        const { status, stdout, stderr } = runGateScript(t, SCRIPT, GATE_ENV, {
          queue,
          prNumber: 20,
        });
        assert.equal(status, 1);
        assert.equal(stdout, "");
        assert.match(stderr, GATE_FAILURE);
        assert.match(stderr, cause);
      });
    }

    const merged = pullRequestAnswer({ state: "MERGED", isInMergeQueue: false });
    const own = makeNode(2, { number: 20 });
    for (const [name, queue] of [
      ["is truncated", makeQueue([otherEntry], 2)],
      ["states no entry count", makeQueue([], null)],
      ["holds a malformed entry", makeQueue([{ position: 1 }])],
      ["answers with errors", { ...makeQueue([otherEntry]), errors: [{ message: "rate limit" }] }],
      ["does not exist", { data: { repository: { mergeQueue: null } } }],
      ["lists the pull request twice", makeQueue([own, { ...own, position: 3 }])],
    ]) {
      test(`fails without asking for the state when the queue ${name}`, async (t) => {
        const { status, asked, stderr } = await runMain(t, { queue, answer: merged });
        assert.equal(status, 1);
        assert.match(stderr.join(""), GATE_FAILURE);
        assert.deepEqual(asked, []);
      });
    }
  });
});
