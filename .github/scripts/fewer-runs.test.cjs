"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { flattenSteps } = require("./workflow-steps.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const read = (file) =>
  parseWorkflow(fs.readFileSync(path.join(__dirname, "..", "workflows", file), "utf8"));

test("an edit starts the review trigger job only when the base changed", () => {
  const job = read("pr-review-resolve-trigger.yml").jobs["resolve-review-trigger"];
  const starts = (event) =>
    Boolean(
      evaluate(job.if, {
        github: { event_name: "pull_request", event },
        vars: { AUTOMATION_LANES_ENABLED: "true", AUTOMATION_LANES_REPO_ENABLED: "true" },
      }),
    );
  assert.equal(starts({ action: "edited", changes: { title: { from: "a" } } }), false);
  assert.equal(starts({ action: "edited", changes: { body: { from: "a" } } }), false);
  assert.equal(starts({ action: "edited", changes: { base: { ref: { from: "a" } } } }), true);
  for (const action of ["opened", "synchronize", "reopened", "ready_for_review", "unlabeled"]) {
    assert.equal(starts({ action }), true, action);
  }
});

for (const [file, jobId] of [
  ["maintenance-scan-codeql-caller.yml", "maintenance-scan-codeql"],
  ["release-publish-image.yml", "validate-dockerfiles"],
]) {
  test(`${file} skips a draft and runs when it becomes ready`, () => {
    const workflow = read(file);
    assert.deepEqual(workflow.on.pull_request.types, [
      "opened",
      "synchronize",
      "reopened",
      "ready_for_review",
    ]);
    const starts = (eventName, event) =>
      Boolean(
        evaluate(workflow.jobs[jobId].if, { github: { event_name: eventName, event }, vars: {} }),
      );
    assert.equal(starts("pull_request", { pull_request: { draft: true } }), false);
    assert.equal(starts("pull_request", { pull_request: { draft: false } }), true);
    assert.equal(starts("schedule", {}), true);
    assert.equal(starts("workflow_dispatch", {}), true);
  });
}

test("a skipped Dockerfile validation also skips the image build and publication", () => {
  const { jobs } = read("release-publish-image.yml");
  assert.deepEqual(jobs["build-and-scan"].needs, ["validate-dockerfiles"]);
  assert.equal(jobs["build-and-scan"].if, undefined);
  assert.deepEqual(jobs["publish-and-attest"].needs, ["build-and-scan"]);
  assert.doesNotMatch(jobs["publish-and-attest"].if, /always\(|cancelled\(|failure\(/u);
});

test("jobs that need only the commit history download no old file contents", () => {
  const filters = (file) =>
    Object.fromEntries(
      Object.entries(read(file).jobs).flatMap(([id, job]) =>
        flattenSteps(job.steps)
          .filter((step) => step.with?.["fetch-depth"] === 0)
          .map((step) => [id, step.with.filter ?? ""]),
      ),
    );
  assert.deepEqual(filters("_ci.yml"), { "check-managed-files": "blob:none" });
  assert.deepEqual(filters("_pr-test-contracts.yml"), {
    "test-contracts": "blob:none",
    "test-shell-and-evals": "blob:none",
    "test-actions": "blob:none",
    "test-scripts": "blob:none",
    "check-callers": "",
  });
});

const REVIEW_FILES = [
  "on-pull-request-review.yml",
  "pr-review-resolve-trigger.yml",
  "review-pull-request.yml",
  "_resolve-pr-context.yml",
  "_partitioned-agent-stage.yml",
  "_execute-agent.yml",
  "merge-pull-request.yml",
  "pr-review-report-status.yml",
];
const reviewJobs = REVIEW_FILES.flatMap((file) =>
  Object.entries(read(file).jobs).map(([id, job]) => ({ id: `${file}:${id}`, file, job })),
);
const callsOf = (file) => reviewJobs.filter(({ job }) => job.uses?.includes(`/workflows/${file}`));
const tokenRequests = ({ job }) =>
  flattenSteps(job.steps).filter(({ uses }) => uses?.endsWith("/request-lane-token"));
const writes = ({ permissions }) =>
  Object.entries(permissions ?? {}).flatMap(([scope, access]) =>
    access === "write" ? [scope] : [],
  );

test("each agent of a review has a machine of its own and no write token", () => {
  assert.deepEqual(Object.keys(read("_execute-agent.yml").jobs), ["run-agent"]);
  assert.deepEqual(
    callsOf("_execute-agent.yml").map(({ id }) => id),
    ["_partitioned-agent-stage.yml:run-primary", "_partitioned-agent-stage.yml:run-fallback"],
  );
  const stages = callsOf("_partitioned-agent-stage.yml");
  assert.deepEqual(
    stages.map(({ id }) => id.split(":")[1]),
    ["review-code", "review-security", "verify-spec", "assess-merge-risk"],
  );
  const agentJobs = reviewJobs.filter(({ file }) =>
    ["_partitioned-agent-stage.yml", "_execute-agent.yml"].includes(file),
  );
  for (const entry of [...stages, ...agentJobs]) {
    assert.deepEqual(entry.job.permissions, { contents: "read" }, entry.id);
    assert.deepEqual(tokenRequests(entry), [], entry.id);
  }
});

test("a job of a review asks the token service once at most, and only the merge job asks for a merge", () => {
  const asking = reviewJobs.filter((entry) => tokenRequests(entry).length > 0);
  assert.deepEqual(
    asking.map((entry) => [entry.id, ...tokenRequests(entry).map((step) => step.with.activity)]),
    [
      ["review-pull-request.yml:publish-pipeline-verdict", "review-pull-request"],
      ["merge-pull-request.yml:merge-pull-request", "merge"],
      ["pr-review-report-status.yml:report-review-status", "report-review-status"],
      ["pr-review-report-status.yml:record-approval", "report-review-status"],
    ],
  );
});

test("the jobs that read for the agents can neither write nor ask for a token", () => {
  const readers = reviewJobs.filter(({ file, job }) =>
    ["pr-review-resolve-trigger.yml", "_resolve-pr-context.yml"].some(
      (reader) => file === reader || job.uses?.includes(`/workflows/${reader}`),
    ),
  );
  assert.equal(readers.length, 7);
  for (const { id, job } of readers) assert.deepEqual(writes(job), [], id);
});

test("only the status workflow writes the status Pull Request Review", () => {
  const writers = reviewJobs.filter(({ job }) =>
    flattenSteps(job.steps).some(({ run }) => run?.includes("/statuses/")),
  );
  assert.deepEqual(
    writers.map(({ id }) => id),
    [
      "pr-review-report-status.yml:report-review-status",
      "pr-review-report-status.yml:record-approval",
    ],
  );
  const { context, states } = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, "..", "actions", "resolve-review-status", "policy.json"),
      "utf8",
    ),
  );
  assert.equal(context, "Pull Request Review");
  assert.equal(states.rejected, "failure");
});

test("the run graph of a review, and of each agent stage in it, has three columns at most", () => {
  const columns = (file) => {
    const { jobs } = read(file);
    const depth = (id) => 1 + Math.max(0, ...[jobs[id].needs ?? []].flat().map(depth));
    return Math.max(...Object.keys(jobs).map(depth));
  };
  assert.equal(columns("on-pull-request-review.yml"), 3);
  assert.equal(columns("_partitioned-agent-stage.yml"), 3);
});
