"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { flattenSteps } = require("./verify-actions-lock.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const GITHUB_DIR = path.join(__dirname, "..");
const MINTS_WITHOUT_REVOKE = new Set([
  "factory-pr-pipeline-merge.yml:reconcile-merge",
]);

function readYaml(...segments) {
  return parseWorkflow(
    fs.readFileSync(path.join(GITHUB_DIR, ...segments), "utf8"),
  );
}

function mintsLaneToken({ uses, run }) {
  return [uses, run].some((text) =>
    /\/request-lane-token(?:\/mint\.sh|@|$)/u.test(text ?? ""),
  );
}

test("every workflow job that mints a lane token revokes it in a warning-only last step", () => {
  let checked = 0;
  for (const file of fs.readdirSync(path.join(GITHUB_DIR, "workflows"))) {
    if (!/\.ya?ml$/u.test(file)) continue;
    const { jobs = {} } = readYaml("workflows", file);
    for (const [jobId, { steps = [], outputs = {} }] of Object.entries(jobs)) {
      const mints = flattenSteps(steps).filter(mintsLaneToken);
      if (mints.length === 0) continue;
      const where = `${file}:${jobId}`;
      const revokes = flattenSteps(steps).filter((step) =>
        step.uses?.includes("/delete-lane-token"),
      );
      if (MINTS_WITHOUT_REVOKE.has(where)) {
        assert.equal(revokes.length, 0, `${where}: drop the exemption`);
        continue;
      }
      checked += 1;
      assert.doesNotMatch(
        JSON.stringify(outputs),
        /outputs\W+token\b/u,
        `${where}: a later job must not receive a revoked token`,
      );
      assert.equal(revokes.length, mints.length, where);
      assert.deepEqual(
        steps.slice(-mints.length).map(({ name, ...step }) => step),
        mints.map(({ id }) => ({
          if: `\${{ always() && steps.${id}.outputs.token != '' }}`,
          "continue-on-error": true,
          "timeout-minutes": 1,
          uses: "$/.github/actions/delete-lane-token",
          with: { token: `\${{ steps.${id}.outputs.token }}` },
        })),
        `${where}: the last step must revoke; always() also covers cancelled runs`,
      );
    }
  }
  assert.ok(checked > 0);
});

test("no composite action mints a lane token out of the workflow check's sight", () => {
  const files = fs
    .readdirSync(path.join(GITHUB_DIR, "actions"), { recursive: true })
    .filter((file) => /(?:^|[\\/])action\.ya?ml$/u.test(file));
  assert.ok(files.length > 0);
  for (const file of files) {
    const { runs } = readYaml("actions", file);
    assert.ok(!flattenSteps(runs?.steps).some(mintsLaneToken), file);
  }
});

test("a cancel that arrives mid-revoke does not stop the revoke", () => {
  const [script] = readYaml("actions", "delete-lane-token", "action.yml").runs
    .steps;
  assert.equal(script.if, `\${{ always() }}`);
  assert.equal(script.env?.LANE_TOKEN, `\${{ inputs.token }}`);
  assert.equal(script.run, `bash "$GITHUB_ACTION_PATH/revoke.sh"`);
});
