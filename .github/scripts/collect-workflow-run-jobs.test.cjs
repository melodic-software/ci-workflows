"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  collectMergeGroupFailingChecks,
} = require("../actions/collect-unblock-context/collect.cjs");

const RUN_ID = 500;
const job = (id, name, conclusion = "success") => ({ id, name, conclusion });

async function collect(jobs) {
  const pages = [];
  const info = [];
  const failing = await collectMergeGroupFailingChecks({
    github: {
      rest: {
        actions: {
          listJobsForWorkflowRun: async ({
            run_id,
            page,
            per_page: size,
            ...repo
          }) => {
            pages.push({ run_id, page, size, ...repo });
            return {
              data: { jobs: jobs.slice((page - 1) * size, page * size) },
            };
          },
        },
      },
    },
    repo: { owner: "acme", repo: "demo" },
    core: { info: (message) => info.push(message) },
    headSha: "a".repeat(40),
    failedHeadSha: "",
    failedRunId: String(RUN_ID),
  });
  return { names: failing.map((check) => check.name), pages, info };
}

const passing = (count) =>
  Array.from({ length: count }, (_, index) => job(index + 1, `Pass ${index}`));

test("failed workflow run jobs are read across pages, counted once, with review jobs last", async () => {
  const unit = job(901, "Unit Tests", "failure");
  const { names, pages, info } = await collect([
    ...passing(98),
    job(900, "CI Status", "failure"),
    unit,
    unit,
    { conclusion: "timed_out" },
    { conclusion: "timed_out" },
  ]);
  assert.deepEqual(names, ["Unit Tests", "job", "job", "CI Status"]);
  assert.deepEqual(pages, [
    { run_id: RUN_ID, page: 1, size: 100, owner: "acme", repo: "demo" },
    { run_id: RUN_ID, page: 2, size: 100, owner: "acme", repo: "demo" },
  ]);
  assert.deepEqual(info, []);
});

test("reading workflow run jobs stops at ten pages and says so", async () => {
  const { pages, info } = await collect(passing(1001));
  assert.equal(pages.length, 10);
  assert.deepEqual(info, ["Read the first 1000 jobs of workflow run 500."]);
});
