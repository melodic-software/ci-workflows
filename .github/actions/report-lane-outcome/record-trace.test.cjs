"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { laneReport, runContext } = require("./classify.cjs");
const { schema, schemaErrors } = require("./record-schema.cjs");

test("the schema declares every field of a record that continues a parent trace, parentSpanId included", () => {
  const parentTraceparent = `00-${"c".repeat(32)}-${"d".repeat(16)}-01`;
  const { record } = laneReport(
    { turns: 3, durationMs: 10, costUsd: 0.5, models: ["claude-opus-5-5"] },
    {
      laneId: "code-review",
      outcome: "success",
      credential: "REVIEWS_CLAUDE_CODE_OAUTH_TOKEN",
      maxTurns: "30",
      context: runContext({
        runId: "7",
        runAttempt: "1",
        job: "run-agent",
        laneId: "code-review",
        credential: "REVIEWS_CLAUDE_CODE_OAUTH_TOKEN",
        parentTraceparent,
      }),
    },
  );
  assert.equal(record.traceId, "c".repeat(32));
  assert.equal(record.parentSpanId, "d".repeat(16));
  assert.deepEqual(schemaErrors(schema, record), []);
  const undeclared = Object.keys(record).filter(
    (field) => !Object.hasOwn(schema.properties, field),
  );
  assert.deepEqual(undeclared, []);
  assert.notDeepEqual(
    schemaErrors(schema.properties.parentSpanId, "D".repeat(16)),
    [],
  );
});

function recordWithJobId(jobId) {
  return laneReport(
    { turns: 3 },
    {
      laneId: "code-review",
      outcome: "failure",
      failureClass: "rate-limit",
      credential: "REVIEWS_CLAUDE_CODE_OAUTH_TOKEN",
      context: runContext({
        runId: "7",
        runAttempt: "1",
        job: "run-agent",
        jobId,
      }),
    },
  ).record;
}

test("a record carries the leg's job-id as jobId, and an out-of-shape job-id is refused", () => {
  const record = recordWithJobId("code-review-p01-primary");
  assert.equal(
    record.jobId,
    "code-review-p01-primary",
    "the record names its leg",
  );
  assert.deepEqual(schemaErrors(schema, record), []);
  for (const bad of [
    "code review",
    "1-primary",
    "leg/../x",
    `j${"b".repeat(100)}`,
  ]) {
    assert.equal(
      Object.hasOwn(recordWithJobId(bad), "jobId"),
      false,
      `${bad} is left out`,
    );
    assert.notDeepEqual(
      schemaErrors(schema.properties.jobId, bad),
      [],
      `the schema refuses ${bad}`,
    );
  }
  assert.equal(
    Object.hasOwn(recordWithJobId(""), "jobId"),
    false,
    "no job-id adds no jobId",
  );
});
