import assert from "node:assert/strict";
import { test } from "node:test";

import { inRepository, readLinkedIssues, readLinkedPullRequests } from "./linked-references.mjs";

const issue = (number, nameWithOwner = "acme/demo") => ({
  number,
  state: "OPEN",
  repository: { nameWithOwner },
});
const connection = (nodes, totalCount = nodes.length) => ({ totalCount, nodes });
const ISSUE = { owner: "acme", repo: "demo", number: 7 };

function pullRequests(linksById) {
  const asked = [];
  const ask = async (query, { ids }) => {
    asked.push({ query, ids });
    return {
      nodes: ids.map(
        (id) => linksById[id] && { id, closingIssuesReferences: connection(linksById[id]) },
      ),
    };
  };
  return { ask, asked };
}

const answering = (closedByPullRequestsReferences) => async () => ({
  repository: { issue: { closedByPullRequestsReferences } },
});

test("the links of several pull requests come from GitHub and keep their repository", async () => {
  const { ask, asked } = pullRequests({ a: [issue(5), issue(6, "Acme/Demo")], b: [] });
  const links = await readLinkedIssues(ask, ["a", "b"]);
  assert.deepEqual(links.get("a"), [issue(5), issue(6, "Acme/Demo")]);
  assert.deepEqual(links.get("b"), []);
  assert.equal(asked.length, 1);
});

test("a link that a person set by hand is asked for like one from a keyword", async () => {
  const queries = [];
  const note = (data) => async (query) => {
    queries.push(query);
    return data;
  };
  await readLinkedIssues(note({ nodes: [{ id: "a", closingIssuesReferences: connection([]) }] }), [
    "a",
  ]);
  const repository = { issue: { closedByPullRequestsReferences: connection([]) } };
  await readLinkedPullRequests({ graphql: note({ repository }) }, ISSUE);
  assert.equal(queries.length, 2);
  for (const query of queries) assert.doesNotMatch(query, /excludeUserLinked|userLinkedOnly/u);
});

test("more pull requests than one request may name are asked for in parts", async () => {
  const ids = Array.from({ length: 101 }, (_, index) => `id-${index}`);
  const { ask, asked } = pullRequests(Object.fromEntries(ids.map((id) => [id, [issue(1)]])));
  const links = await readLinkedIssues(ask, ids);
  assert.equal(links.size, 101);
  assert.deepEqual(
    asked.map((request) => request.ids.length),
    [100, 1],
  );
});

test("no pull request needs no request", async () => {
  const { ask, asked } = pullRequests({});
  assert.equal((await readLinkedIssues(ask, [])).size, 0);
  assert.deepEqual(asked, []);
});

test("the linked pull requests of an issue include the closed ones with their state", async () => {
  const nodes = [
    { ...issue(40), state: "MERGED" },
    { ...issue(41), state: "OPEN" },
  ];
  const asked = [];
  const ask = async (query, variables) => {
    asked.push(variables);
    assert.match(query, /includeClosedPrs: true/u);
    return answering(connection(nodes))();
  };
  assert.deepEqual(await readLinkedPullRequests({ graphql: ask }, ISSUE), nodes);
  assert.deepEqual(asked, [ISSUE]);
});

test("a refused request keeps the reason of GitHub", async () => {
  const refuse = async () => {
    throw new Error("Resource not accessible by integration");
  };
  await assert.rejects(readLinkedIssues(refuse, ["a"]), /not accessible by integration/u);
  await assert.rejects(
    readLinkedPullRequests({ graphql: refuse }, ISSUE),
    /not accessible by integration/u,
  );
});

for (const [name, links] of [
  ["is missing", undefined],
  ["is null", null],
  ["is cut off", connection([issue(5)], 2)],
  ["hides an entry", connection([null])],
]) {
  test(`a list of links that ${name} is an error and not an empty list`, async () => {
    await assert.rejects(
      readLinkedIssues(
        async () => ({ nodes: [{ id: "a", closingIssuesReferences: links }] }),
        ["a"],
      ),
      /did not return every issue linked to pull request a/u,
    );
    await assert.rejects(
      readLinkedPullRequests({ graphql: answering(links) }, ISSUE),
      /did not return every pull request linked to acme\/demo#7/u,
    );
  });
}

test("a pull request or an issue that GitHub does not find is an error", async () => {
  await assert.rejects(
    readLinkedIssues(async () => ({ nodes: [null] }), ["a"]),
    /pull request a/u,
  );
  await assert.rejects(
    readLinkedPullRequests({ graphql: async () => ({ repository: { issue: null } }) }, ISSUE),
    /acme\/demo#7/u,
  );
});

test("an answer without data is an error", async () => {
  const silent = async () => undefined;
  await assert.rejects(readLinkedIssues(silent, ["a"]), /pull request a/u);
  await assert.rejects(readLinkedPullRequests({ graphql: silent }, ISSUE), /acme\/demo#7/u);
});

test("inRepository compares repository names without case", () => {
  const links = [issue(5), issue(6, "ACME/Demo"), issue(7, "acme/other")];
  assert.deepEqual(
    inRepository(links, "acme/DEMO").map(({ number }) => number),
    [5, 6],
  );
});
