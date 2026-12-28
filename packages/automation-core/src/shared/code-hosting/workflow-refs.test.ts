import assert from "node:assert/strict";
import test from "node:test";

import { sharedWorkflowPath } from "./workflow-refs.ts";

const repository = "melodic-software/ci-workflows";
const file = ".github/workflows/check.yaml";
const workflow = `${repository}/${file}`;

test("the shared workflow branch and promoted tag have distinct resolved refs", () => {
  for (const [short, full] of [
    ["main", "refs/heads/main"],
    ["v1", "refs/tags/v1"],
  ]) {
    assert.equal(sharedWorkflowPath(`${workflow}@${short}`, repository, full), file);
    assert.equal(sharedWorkflowPath(`${workflow}@${full}`), file);
  }
  assert.equal(sharedWorkflowPath(`${workflow}@v1`, repository, "refs/heads/v1"), null);
  assert.equal(sharedWorkflowPath(`${workflow}@main`, repository, "refs/tags/main"), null);
});

test("the promoted tag applies only to a single workflow file in the shared repository", () => {
  for (const uses of [
    `${workflow}@v10`,
    `${workflow}@v1@main`,
    `${workflow}@refs/tags/v1/extra`,
    `${workflow}@v1\n`,
    `${repository}/.github/workflows/nested/check.yaml@v1`,
    `${repository}/.github/workflows/../actions/check.yaml@v1`,
    `${repository}/.github/workflows/check@v1`,
    `${repository}/.github/actions/check@v1`,
    `${repository}-fork/${file}@v1`,
    `other/ci-workflows/${file}@v1`,
  ]) {
    assert.equal(sharedWorkflowPath(uses), null, uses);
  }
});
