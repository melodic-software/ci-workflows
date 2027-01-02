import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { findApprovalEnvironment } from "./find-approval-environment.mjs";

const HEAD = "a".repeat(40);
const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { status });
const reviewed = {
  name: "Merge-Approval",
  protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "User" }] }],
};

async function find({ environment, labels = [], statuses = [] }) {
  const outputs = {};
  const warnings = [];
  await findApprovalEnvironment({
    github: {
      rest: {
        repos: {
          getEnvironment: async () => {
            if (environment instanceof Error) throw environment;
            return { data: environment };
          },
          getCombinedStatusForRef: async ({ ref }) => {
            assert.equal(ref, HEAD);
            if (statuses instanceof Error) throw statuses;
            return { data: { statuses } };
          },
        },
        pulls: { get: async () => ({ data: { labels: labels.map((name) => ({ name })) } }) },
      },
    },
    context: { repo: { owner: "acme", repo: "app" } },
    core: {
      setOutput: (name, value) => {
        outputs[name] = value;
      },
      warning: (message) => warnings.push(message),
    },
    env: { PR_NUMBER: "9", HEAD_SHA: HEAD, APPROVAL_ENVIRONMENT: "merge-approval" },
  });
  return { found: outputs["approval-environment"] ?? "", warnings: warnings.length };
}

describe("the environment for a held pull request", () => {
  for (const [name, scenario, expected] of [
    [
      "is used, by its stored name, when it has a required reviewer",
      { environment: reviewed },
      { found: "Merge-Approval", warnings: 0 },
    ],
    [
      "is not used under the label needs-human",
      { environment: reviewed, labels: ["needs-human"] },
      { found: "", warnings: 0 },
    ],
    [
      "is not used when the commit already passed",
      { environment: reviewed, statuses: [{ context: "Pull Request Review", state: "success" }] },
      { found: "", warnings: 0 },
    ],
    [
      "is used after another status passed",
      {
        environment: reviewed,
        statuses: [
          { context: "Pull Request Review", state: "failure" },
          { context: "Other", state: "success" },
        ],
      },
      { found: "Merge-Approval", warnings: 0 },
    ],
    [
      "is used, with a warning, when the job may not read the statuses",
      { environment: reviewed, statuses: httpError(403) },
      { found: "Merge-Approval", warnings: 1 },
    ],
    [
      "is not used when it does not exist",
      { environment: httpError(404) },
      { found: "", warnings: 0 },
    ],
    [
      "is not used, with a warning, when it cannot be read",
      { environment: httpError(403) },
      { found: "", warnings: 1 },
    ],
    [
      "is not used, with a warning, without protection rules",
      { environment: {} },
      { found: "", warnings: 1 },
    ],
    [
      "is not used, with a warning, when its reviewer list is empty",
      { environment: { protection_rules: [{ type: "required_reviewers", reviewers: [] }] } },
      { found: "", warnings: 1 },
    ],
    [
      "is not used, with a warning, with only a wait timer",
      { environment: { protection_rules: [{ type: "wait_timer" }] } },
      { found: "", warnings: 1 },
    ],
  ]) {
    test(name, async () => {
      assert.deepEqual(await find(scenario), expected);
    });
  }

  test("is not decided when the statuses cannot be read for another reason", async () => {
    await assert.rejects(find({ environment: reviewed, statuses: httpError(500) }), /HTTP 500/);
  });
});
