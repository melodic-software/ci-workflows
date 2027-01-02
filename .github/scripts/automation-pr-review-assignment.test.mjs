import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";

import { dispatchAutomationScript } from "../actions/run-github-operation/dispatch.mjs";
import trustedList from "./trusted-list-fixture.cjs";
import workflowYaml from "./workflow-yaml.cjs";

const { STANDARDS_DIR } = trustedList;
const { parseWorkflow } = workflowYaml;

const HEAD = "b".repeat(40);
const NEXT_HEAD = "c".repeat(40);
const LISTED_PERSON = { id: 2, login: "listed-person", type: "User" };
const OTHER_PERSON = { id: 7, login: "other-person", type: "User" };
const LANES_BOT = { id: 337_595_936, login: "melodic-automation-lanes[bot]", type: "Bot" };
const PASS = { pipelineOutcome: "pass", mergeRiskHold: false };
const HOLD = { pipelineOutcome: "hold", mergeRiskHold: true, releaseOffered: true };
const FAIL = { pipelineOutcome: "fail", mergeRiskHold: false, codeVerdict: "changes-requested" };
const WAITING = { pipelineOutcome: "waiting", mergeRiskHold: false, waiting: {} };

function createPullRequest() {
  const pr = { state: "open", user: LANES_BOT, head: { sha: HEAD }, labels: [], assignees: [] };
  const events = [];
  const requests = [];
  const warnings = [];
  const failures = [];
  const outputs = {};
  const assign = (actor, assignee) => {
    pr.assignees.push(assignee);
    events.push({ event: "assigned", assigner: actor, assignee });
  };
  const unassign = (actor, assignee) => {
    pr.assignees = pr.assignees.filter(({ id }) => id !== assignee.id);
    events.push({ event: "unassigned", assigner: actor, assignee });
  };
  const issues = {
    addLabels: async ({ labels }) => pr.labels.push(...labels.map((name) => ({ name }))),
    addAssignees: async ({ assignees: [login] }) => {
      requests.push(`assign ${login}`);
      assign(
        LANES_BOT,
        [LISTED_PERSON, OTHER_PERSON].find((person) => person.login === login),
      );
      return { data: structuredClone(pr) };
    },
    removeAssignees: async ({ assignees }) => {
      requests.push(`unassign ${assignees.join()}`);
      for (const login of assignees) {
        unassign(
          LANES_BOT,
          pr.assignees.find((person) => person.login === login),
        );
      }
      return { data: structuredClone(pr) };
    },
    listEvents: async () => ({ data: structuredClone(events) }),
    listComments: async () => ({ data: [] }),
  };
  const github = {
    rest: { pulls: { get: async () => ({ data: structuredClone(pr) }) }, issues },
    paginate: async (list, params) => (await list(params)).data,
  };
  const core = {
    info: () => {},
    notice: () => {},
    exportVariable: () => {},
    warning: (message) => warnings.push(message),
    setFailed: (message) => failures.push(message),
    setOutput: (name, value) => {
      outputs[name] = value;
    },
  };
  const run = (operation, env) =>
    dispatchAutomationScript(operation, {
      github,
      core,
      context: { repo: { owner: "acme", repo: "app" } },
      env: { PR_NUMBER: "9", STANDARDS_DIR, ...env },
    });
  return {
    pr,
    issues,
    requests,
    warnings,
    failures,
    outputs,
    assign,
    unassign,
    review: (reduced, { headSha = HEAD, environment = "merge-approval" } = {}) =>
      run("pr-review:publish-verdict", {
        HEAD_SHA: headSha,
        CTX_RESULT: "success",
        APPROVAL_ENVIRONMENT: environment,
        REDUCED_JSON: JSON.stringify({
          codeVerdict: "pass",
          securityVerdict: "pass",
          holdReasons: [],
          ...reduced,
        }),
      }),
    endAssignment: () => run("pr-review:end-assignment", { ANSWERED_SHA: HEAD }),
  };
}

const assigned = ({ pr }) => pr.assignees.map(({ login }) => login);

describe("a review that holds assigns the needed person", () => {
  for (const [name, environment] of [
    ["in the approval environment", "merge-approval"],
    ["under the label", ""],
  ]) {
    test(`once for two reviews of the same commit, ${name}`, async () => {
      const pull = createPullRequest();
      await pull.review(HOLD, { environment });
      await pull.review(HOLD, { environment });
      assert.deepEqual(pull.requests, ["assign listed-person"]);
      assert.deepEqual(pull.warnings, []);
    });
  }

  test("and not again when a person assigned them before", async () => {
    const pull = createPullRequest();
    pull.assign(OTHER_PERSON, LISTED_PERSON);
    await pull.review(HOLD);
    assert.deepEqual(pull.requests, []);
  });

  test("but not for a commit that is no longer the head", async () => {
    const pull = createPullRequest();
    pull.pr.head.sha = NEXT_HEAD;
    await pull.review(HOLD);
    assert.deepEqual(pull.requests, []);
  });

  test("and warns when the trusted list does not tell whom", async () => {
    const pull = createPullRequest();
    const env = { HEAD_SHA: HEAD, STANDARDS_DIR: "/missing" };
    const { updateReviewAssignment } = await import("./automation-pr-review-assignment.mjs");
    await updateReviewAssignment({
      github: { rest: { pulls: { get: async () => ({ data: pull.pr }) }, issues: pull.issues } },
      context: { repo: { owner: "acme", repo: "app" } },
      core: { warning: (message) => pull.warnings.push(message) },
      issueNumber: 9,
      env,
      outcome: "hold",
      hold: { sha: HEAD, labelEventId: "" },
    });
    assert.deepEqual(pull.requests, []);
    assert.match(pull.warnings[0], /could not be read/u);
    assert.match(pull.warnings[1], /Nobody was assigned to #9/u);
  });
});

describe("a review that asks nobody assigns nobody", () => {
  for (const [name, reduced] of Object.entries({ PASS, FAIL, WAITING })) {
    test(name.toLowerCase(), async () => {
      const pull = createPullRequest();
      await pull.review(reduced);
      assert.deepEqual(pull.requests, []);
      assert.deepEqual(pull.warnings, []);
    });
  }
});

describe("a later review without a hold", () => {
  for (const [name, reduced] of Object.entries({ PASS, FAIL })) {
    test(`ends the assignment that our App made: ${name.toLowerCase()}`, async () => {
      const pull = createPullRequest();
      await pull.review(HOLD);
      pull.pr.head.sha = NEXT_HEAD;
      await pull.review(reduced, { headSha: NEXT_HEAD });
      assert.deepEqual(pull.requests, ["assign listed-person", "unassign listed-person"]);
    });
  }

  test("keeps the assignment that a person made", async () => {
    const pull = createPullRequest();
    pull.assign(OTHER_PERSON, LISTED_PERSON);
    await pull.review(HOLD);
    await pull.review(PASS);
    assert.deepEqual(assigned(pull), ["listed-person"]);
  });

  test("keeps the assignment that a person made after ours ended", async () => {
    const pull = createPullRequest();
    await pull.review(HOLD);
    pull.unassign(OTHER_PERSON, LISTED_PERSON);
    pull.assign(OTHER_PERSON, LISTED_PERSON);
    await pull.review(PASS);
    assert.deepEqual(assigned(pull), ["listed-person"]);
  });

  test("ends only our assignment when a person assigned somebody else", async () => {
    const pull = createPullRequest();
    await pull.review(HOLD);
    pull.assign(LISTED_PERSON, OTHER_PERSON);
    await pull.review(PASS);
    assert.deepEqual(assigned(pull), ["other-person"]);
  });

  test("keeps the assignment while the hold label is still on the pull request", async () => {
    const pull = createPullRequest();
    await pull.review(HOLD, { environment: "" });
    await pull.review(FAIL);
    assert.deepEqual(assigned(pull), ["listed-person"]);
  });

  test("keeps the assignment while the review waits for quota", async () => {
    const pull = createPullRequest();
    await pull.review(HOLD);
    await pull.review(WAITING);
    assert.deepEqual(assigned(pull), ["listed-person"]);
  });
});

describe("an answer ends the assignment", () => {
  test("that our App made, and keeps the one that a person made", async () => {
    const pull = createPullRequest();
    await pull.review(HOLD);
    pull.assign(LISTED_PERSON, OTHER_PERSON);
    await pull.endAssignment();
    assert.deepEqual(assigned(pull), ["other-person"]);
  });

  test("but not when a newer commit waits for a person", async () => {
    const pull = createPullRequest();
    await pull.review(HOLD);
    pull.pr.head.sha = NEXT_HEAD;
    await pull.review(HOLD, { headSha: NEXT_HEAD });
    await pull.endAssignment();
    assert.deepEqual(assigned(pull), ["listed-person"]);
  });

  const readSteps = (file, readJob) =>
    readJob(parseWorkflow(fs.readFileSync(new URL(file, import.meta.url), "utf8"))).steps;
  const findEnd = (steps) =>
    steps.find(({ with: inputs }) => inputs?.operation === "pr-review:end-assignment");

  test("after an approval, in the merge with the token that it already has", () => {
    const step = findEnd(
      readSteps("../workflows/merge-pull-request.yml", ({ jobs }) => jobs["merge-pull-request"]),
    );
    assert.equal(
      step.if,
      `\${{ contains(',armed,already-armed,enqueued,already-queued,merged,', format(',{0},', steps.reconcile.outputs.status)) }}`,
    );
    assert.equal(step.env.ANSWERED_SHA, `\${{ inputs.head-sha }}`);
    assert.equal(step["continue-on-error"], true);
    assert.equal(step.with["github-token"], `\${{ steps.mint.outputs.token }}`);
  });

  test("after a rejection, in the repair round that answers it", () => {
    const action = parseWorkflow(
      fs.readFileSync(
        new URL("../actions/publish-unblock-result/action.yml", import.meta.url),
        "utf8",
      ),
    );
    const step = findEnd(action.runs.steps);
    assert.match(step.if, /target-mode == 'resolve-rejection'/u);
    assert.equal(step.env.ANSWERED_SHA, action.outputs["head-sha"].value);
    assert.equal(step["continue-on-error"], true);
    assert.equal(step.with["github-token"], `\${{ inputs.github-token }}`);
  });

  test("and the publishing step reads the trusted list", () => {
    const steps = readSteps("../actions/publish-pr-verdict/action.yml", ({ runs }) => runs);
    const publish = steps.find(
      ({ with: inputs }) => inputs?.operation === "pr-review:publish-verdict",
    );
    assert.equal(publish.env.STANDARDS_DIR, `\${{ steps.standards.outputs.path }}`);
  });
});

describe("an error from GitHub leaves the review result as it was", () => {
  const refuse = async () => {
    throw new Error("HTTP 403");
  };

  test("while assigning", async () => {
    const working = createPullRequest();
    await working.review(HOLD);
    const refused = createPullRequest();
    refused.issues.addAssignees = refuse;
    await refused.review(HOLD);
    assert.deepEqual(refused.outputs, working.outputs);
    assert.equal(refused.outputs["pipeline-outcome"], "hold");
    assert.deepEqual(refused.failures, []);
    assert.match(refused.warnings.join("\n"), /Could not assign listed-person to #9: HTTP 403/u);
  });

  test("and a removal that GitHub ignores leaves a warning", async () => {
    const pull = createPullRequest();
    await pull.review(HOLD);
    pull.issues.removeAssignees = async () => ({ data: structuredClone(pull.pr) });
    await pull.review(PASS);
    assert.deepEqual(pull.warnings, ["GitHub did not unassign listed-person from #9."]);
  });

  test("while ending the assignment", async () => {
    const pull = createPullRequest();
    await pull.review(HOLD);
    pull.issues.listEvents = refuse;
    await pull.review(PASS);
    assert.equal(pull.outputs["pipeline-outcome"], "pass");
    assert.deepEqual(pull.failures, []);
    assert.match(pull.warnings.join("\n"), /assigned person of #9: HTTP 403/u);
  });
});
