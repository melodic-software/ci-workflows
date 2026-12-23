"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { flattenSteps } = require("./verify-actions-lock.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const WORKFLOWS_DIR = path.join(__dirname, "..", "workflows");
const LANE_NAMES_THAT_DIFFER = {
  "run-mutation-tests.yml": "automations",
  "scan-architecture.yml": "architecture",
};

const laneRequests = fs
  .readdirSync(WORKFLOWS_DIR)
  .filter((file) => /\.ya?ml$/u.test(file))
  .flatMap((file) => {
    const text = fs.readFileSync(path.join(WORKFLOWS_DIR, file), "utf8");
    return Object.entries(parseWorkflow(text).jobs ?? {}).flatMap(
      ([jobId, { steps }]) =>
        flattenSteps(steps)
          .filter(({ uses }) => uses?.endsWith("/request-lane-token"))
          .map(({ with: { lane, activity } }) => ({
            file,
            job: `${file}:${jobId}`,
            lane,
            activity,
          })),
    );
  });

test("every lane token request names its own workflow and one fixed activity", () => {
  assert.ok(laneRequests.length > 0);
  for (const { file, job, lane, activity } of laneRequests) {
    const ownName = path.parse(file).name;
    assert.equal(lane, LANE_NAMES_THAT_DIFFER[file] ?? ownName, job);
    assert.match(activity, /^[a-z]+(?:-[a-z]+)*$/u, job);
  }
});

for (const lane of ["explore", "research"]) {
  test(`${lane}.yml publishes through the activity publish-investigation`, () => {
    const publish = laneRequests.filter(
      ({ job }) => job === `${lane}.yml:publish-investigation`,
    );
    assert.deepEqual(
      publish.map((request) => [request.lane, request.activity]),
      [[lane, "publish-investigation"]],
    );
  });
}
