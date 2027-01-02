import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { publishPrVerdict } from "./automation-pr-review-ops.mjs";

const HEAD = "b".repeat(40);

async function publish({ environment = "", approvingReview = "", ...reduced }) {
  const labels = [];
  const failures = [];
  const outputs = {};
  await publishPrVerdict({
    github: { rest: { issues: { addLabels: async (request) => labels.push(...request.labels) } } },
    context: { repo: { owner: "acme", repo: "app" } },
    core: {
      info: () => {},
      notice: () => {},
      warning: () => {},
      exportVariable: () => {},
      setOutput: (name, value) => {
        outputs[name] = value;
      },
      setFailed: (message) => failures.push(message),
    },
    env: {
      PR_NUMBER: "9",
      HEAD_SHA: HEAD,
      CTX_RESULT: "success",
      APPROVAL_ENVIRONMENT: environment,
      APPROVING_REVIEW: approvingReview,
      REDUCED_JSON: JSON.stringify({
        codeVerdict: "pass",
        securityVerdict: "pass",
        specStatus: "skip",
        holdReasons: ["merge risk"],
        ...reduced,
      }),
    },
  });
  return {
    labels,
    failures: failures.length,
    approval: outputs["approval-environment"],
    ...(approvingReview && { approvingReview: outputs["approving-review"] }),
  };
}

describe("a held pull request waits in exactly one place", () => {
  const hold = { pipelineOutcome: "hold", shouldSetFailed: true, mergeRiskHold: true };
  const byLabel = { labels: ["needs-human"], failures: 0, approval: undefined };
  for (const [name, scenario, expected] of [
    [
      "in the approval environment, without a label and without a failure",
      { ...hold, environment: "merge-approval", releaseOffered: true },
      { labels: [], failures: 0, approval: "merge-approval" },
    ],
    ["under the label without an environment", { ...hold, releaseOffered: true }, byLabel],
    [
      "in its pending status when the review offers no release",
      { ...hold, environment: "merge-approval", releaseOffered: false },
      { labels: [], failures: 0, approval: undefined },
    ],
  ]) {
    test(name, async () => {
      assert.deepEqual(await publish(scenario), expected);
    });
  }

  for (const environment of ["", "merge-approval"]) {
    const byApp = { ...hold, environment, approvingReview: "true" };
    const waits = { labels: [], failures: 0, approval: undefined };
    test(`on the pull request of an app, with the environment '${environment}'`, async () => {
      const offered = await publish({ ...byApp, releaseOffered: true });
      assert.deepEqual(offered, { ...waits, approvingReview: "true" });
      const refused = await publish({ ...byApp, releaseOffered: false });
      assert.deepEqual(refused, { ...waits, approvingReview: undefined });
      const failed = { ...byApp, pipelineOutcome: "fail", releaseOffered: false };
      assert.deepEqual(await publish(failed), {
        ...waits,
        failures: 1,
        approvingReview: undefined,
      });
    });
  }

  test("a failed review sets the label only without an environment", async () => {
    const failed = {
      pipelineOutcome: "fail",
      codeVerdict: "changes-requested",
      shouldSetFailed: true,
      mergeRiskHold: true,
      releaseOffered: false,
    };
    const inEnvironment = await publish({ ...failed, environment: "merge-approval" });
    const byLabelOnly = await publish(failed);
    assert.deepEqual(inEnvironment, { labels: [], failures: 1, approval: undefined });
    assert.deepEqual(byLabelOnly.labels, ["needs-human"]);
  });

  test("asks for no approval after a pass", async () => {
    const { labels, approval } = await publish({
      environment: "merge-approval",
      pipelineOutcome: "pass",
      mergeRiskHold: false,
      releaseOffered: false,
    });
    assert.deepEqual({ labels, approval }, { labels: [], approval: undefined });
  });
});
