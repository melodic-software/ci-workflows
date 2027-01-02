"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { collectFailingChecks } = require("../actions/collect-unblock-context/collect.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const SHA = "a".repeat(40);
const REVIEW_WORKFLOW = path.resolve(__dirname, "../workflows/review-pull-request.yml");
const REVIEW_JOBS = [
  "Review Pull Request / Review Code / Primary (01, p01) / Agent",
  "Review Pull Request / Review Security / Primary (01, p01) / Agent",
  "Review Pull Request / Verify Spec / Run Primary (01, p01) / Run Agent",
  "Review Pull Request / Publish Pipeline Verdict",
  "CI Status",
];

const run = (name, id, conclusion = "failure") => ({
  id,
  name,
  conclusion,
  app: { slug: "github-actions" },
  details_url: `https://github.com/acme/demo/actions/runs/1/job/${id}`,
  output: {},
});

async function collect(checkRuns) {
  const pages = [];
  const info = [];
  const failing = await collectFailingChecks({
    github: {
      rest: {
        checks: {
          listForRef: async ({ ref, page, per_page: size }) => {
            assert.equal(ref, SHA);
            pages.push(page);
            return {
              data: {
                total_count: checkRuns.length,
                check_runs: checkRuns.slice((page - 1) * size, page * size),
              },
            };
          },
          listAnnotations: async () => ({ data: [] }),
        },
        actions: {
          downloadJobLogsForWorkflowRun: async ({ job_id }) => ({ data: `log of ${job_id}` }),
        },
      },
    },
    repo: { owner: "acme", repo: "demo" },
    core: { info: (message) => info.push(message) },
    headSha: SHA,
  });
  return { failing, pages, info };
}

const passing = (count, firstId) =>
  Array.from({ length: count }, (_, index) => run(`Passing ${index}`, firstId + index, "success"));

test("failed jobs come before review jobs, and get the log slots first", async () => {
  const jobs = ["Lint Repo", "Test Contracts", "Review Code", "Build / Linux"];
  const { failing } = await collect(
    [...REVIEW_JOBS, ...jobs].map((name, index) => run(name, index + 1)),
  );
  assert.deepEqual(
    failing.map(({ name }) => name),
    [...jobs, ...REVIEW_JOBS],
  );
  assert.deepEqual(
    failing.filter(({ rawLog }) => rawLog).map(({ name }) => name),
    [...jobs, REVIEW_JOBS[0]],
  );
});

test("an approval job comes after other failed jobs, whichever name its caller has", async () => {
  for (const caller of ["Report Review Status", "Review Status"]) {
    const approvals = [`${caller} / Approve Merge`, `${caller} / Record Approval`];
    const names = [...approvals, `${caller} / Report`];
    const { failing } = await collect(names.map((name, index) => run(name, index + 1)));
    assert.deepEqual(
      failing.map(({ name }) => name),
      [`${caller} / Report`, ...approvals],
    );
  }
});

test("review jobs still get logs when nothing else failed", async () => {
  const { failing } = await collect(REVIEW_JOBS.map((name, index) => run(name, index + 1)));
  assert.equal(failing.length, REVIEW_JOBS.length);
  assert.ok(failing.every(({ rawLog }) => rawLog));
});

test("the review workflow's jobs have the names that the order relies on", () => {
  const { jobs } = parseWorkflow(fs.readFileSync(REVIEW_WORKFLOW, "utf8"));
  const names = Object.values(jobs).map(({ name }) => name);
  for (const check of REVIEW_JOBS.slice(0, 4)) {
    assert.ok(names.includes(check.split(" / ")[1]), check);
  }
});

for (const [count, expectedPages] of [
  [0, 1],
  [98, 1],
  [99, 2],
  [250, 3],
]) {
  test(`a failed check after ${count} others is found`, async () => {
    const { failing, pages, info } = await collect([...passing(count, 1), run("Last Check", 5000)]);
    assert.deepEqual(
      failing.map(({ name }) => name),
      ["Last Check"],
    );
    assert.equal(pages.length, expectedPages);
    assert.deepEqual(info, []);
  });
}

test("reading stops at ten pages and says so", async () => {
  const { pages, info } = await collect(passing(1200, 1));
  assert.deepEqual(pages, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(info.length, 1);
  assert.match(info[0], /first 1000 check runs/u);
});

test("a check that is listed on two pages counts once", async () => {
  const runs = [...passing(99, 1), run("Lint Repo", 500)];
  const { failing } = await collect([...runs, run("Lint Repo", 500)]);
  assert.equal(failing.length, 1);
});

test("check runs without an id all count", async () => {
  const { failing } = await collect([run("Lint Repo"), run("Test Contracts")]);
  assert.equal(failing.length, 2);
});
