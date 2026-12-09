"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  FIELD_API_VERSION,
  HOLD_WORK_STATUS_OPTION,
  OUTCOME_COMMENT_MARKER,
  publishWork,
} = require("../actions/publish-factory-work/publish.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

function makeHarness({
  currentWorkStatus = "agent-ready",
  workStatusField = {
    id: "IFSS_work_status",
    fullDatabaseId: "48484079",
    name: "Work status",
    options: [
      { id: "IFSSO_agent_ready", name: "agent-ready" },
      { id: "IFSSO_needs_owner", name: "needs-owner-decision" },
    ],
  },
  includeRestRequest = true,
  restError = null,
  graphqlMutationError = null,
  existingPrs = [],
} = {}) {
  const calls = [];
  const outputs = {};
  const warnings = [];
  const github = {
    rest: {
      pulls: {
        list: async (args) => {
          calls.push(["pulls.list", args]);
          return { data: existingPrs };
        },
        create: async (args) => {
          calls.push(["pulls.create", args]);
          return { data: { number: 777 } };
        },
      },
      issues: {
        createComment: async (args) => {
          calls.push(["issues.createComment", args]);
          return { data: { id: 9001 } };
        },
        update: async (args) => {
          calls.push(["issues.update", args]);
          return { data: { number: args.issue_number, state: args.state } };
        },
      },
    },
    graphql: async (query, variables) => {
      calls.push(["graphql", query, variables]);
      if (/updateIssueFieldValue|createIssueFieldValue/u.test(query)) {
        if (graphqlMutationError) throw graphqlMutationError;
        return {
          updateIssueFieldValue: {
            issueFieldValue: { name: HOLD_WORK_STATUS_OPTION },
          },
        };
      }
      return {
        repository: {
          issue: {
            id: "I_kwDO_issue_20309",
            issueFieldValues: {
              nodes: currentWorkStatus
                ? [
                    {
                      name: currentWorkStatus,
                      field: { id: "IFSS_work_status", name: "Work status" },
                    },
                  ]
                : [],
            },
          },
          issueFields: {
            nodes: workStatusField ? [workStatusField] : [],
          },
        },
      };
    },
    ...(includeRestRequest
      ? {
          request: async (route, params) => {
            calls.push(["request", route, params]);
            if (restError) throw restError;
            return { data: [] };
          },
        }
      : {}),
  };
  const core = {
    setOutput: (key, value) => {
      outputs[key] = value;
    },
    warning: (message) => {
      warnings.push(message);
    },
  };
  const context = {
    repo: { owner: "melodic-software", repo: "claude-code-plugins" },
    serverUrl: "https://github.com",
    runId: 48361058820,
  };
  return { github, core, context, calls, outputs, warnings };
}

function writeWorkArtifact(tmpDir, data, bodyMarkdown = "") {
  const artifactName = "work-output.json";
  fs.writeFileSync(
    path.join(tmpDir, artifactName),
    JSON.stringify(data),
    "utf8",
  );
  const bodyFile = path.join(tmpDir, "pr-body.md");
  if (bodyMarkdown) {
    fs.writeFileSync(bodyFile, bodyMarkdown, "utf8");
  }
  const summaryPayload = path.join(tmpDir, "summary.json");
  return { artifactName, bodyFile, summaryPayload };
}

test("ready + pushed opens a ready PR without commenting or closing the issue", async () => {
  const tmp = makeTemporaryDirectory("publish-work-ready-");
  const { artifactName, bodyFile, summaryPayload } = writeWorkArtifact(
    tmp,
    {
      status: "ready",
      summary: "Fixes null check in parser",
      pr_title: "fix: guard null parser input",
      tdd_proof: {
        applicable: true,
        failed_before_fix: true,
        passed_after_fix: true,
      },
      tidy_diff_applied: true,
    },
    "## Summary\n\nFixes null check.\n\n## Related\n\nCloses #20309\n",
  );
  const h = makeHarness();
  const res = await publishWork({
    github: h.github,
    context: h.context,
    core: h.core,
    env: {
      SELECTED_ISSUE: "20309",
      SLOT_ID: "slot-1",
      ARTIFACT_NAME: artifactName,
      OUTPUT_DIR: tmp,
      PUSHED: "true",
      BRANCH: "factory/issue-20309",
      DEFAULT_BRANCH: "main",
      NORMALIZED_BODY_FILE: bodyFile,
      SUMMARY_PAYLOAD: summaryPayload,
    },
  });

  assert.equal(res.status, "ready");
  assert.equal(res.prNumber, "777");
  assert.equal(res.issueAction, "pr-opened");
  assert.deepEqual(h.outputs, {
    "work-status": "ready",
    "pr-number": "777",
    "tdd-verified": "true",
    "tidy-diff-applied": "true",
  });
  const createCall = h.calls.find(([name]) => name === "pulls.create");
  assert.ok(createCall, "expected pulls.create");
  assert.equal(createCall[1].draft, false);
  assert.equal(createCall[1].head, "factory/issue-20309");
  assert.equal(
    h.calls.some(
      ([name]) => name === "issues.createComment" || name === "issues.update",
    ),
    false,
  );
  const summary = JSON.parse(fs.readFileSync(summaryPayload, "utf8"));
  assert.equal(summary.status, "pass");
  assert.equal(summary.metrics.pr, "#777");
});

test("already-fixed posts structured summary comment and closes the issue as completed", async () => {
  const tmp = makeTemporaryDirectory("publish-work-already-fixed-");
  const { artifactName, summaryPayload } = writeWorkArtifact(tmp, {
    status: "already-fixed",
    summary: "Already resolved in commit abc1234 \u2014 verified by @reviewer.",
    verification_commands: ["npm test"],
    tdd_proof: {
      applicable: false,
      failed_before_fix: false,
      passed_after_fix: false,
    },
    tidy_diff_applied: false,
  });
  const h = makeHarness();
  const res = await publishWork({
    github: h.github,
    context: h.context,
    core: h.core,
    env: {
      SELECTED_ISSUE: "20309",
      SLOT_ID: "slot-1",
      ARTIFACT_NAME: artifactName,
      OUTPUT_DIR: tmp,
      PUSHED: "false",
      BRANCH: "",
      SUMMARY_PAYLOAD: summaryPayload,
    },
  });

  assert.equal(res.status, "already-fixed");
  assert.equal(res.issueAction, "closed-already-fixed");
  assert.equal(h.outputs["work-status"], "already-fixed");
  assert.equal(h.outputs["pr-number"], "");

  const commentCall = h.calls.find(([name]) => name === "issues.createComment");
  assert.ok(commentCall, "expected structured issue comment");
  assert.equal(commentCall[1].issue_number, 20309);
  assert.match(commentCall[1].body, new RegExp(OUTCOME_COMMENT_MARKER, "u"));
  assert.match(commentCall[1].body, /Already Fixed/u);
  assert.match(commentCall[1].body, /@(?:\u200b)reviewer/u);
  assert.doesNotMatch(commentCall[1].body, /\u2014/u);
  assert.match(commentCall[1].body, /npm test/u);
  assert.match(
    commentCall[1].body,
    /https:\/\/github\.com\/melodic-software\/claude-code-plugins\/actions\/runs\/48361058820/u,
  );

  const closeCall = h.calls.find(([name]) => name === "issues.update");
  assert.ok(closeCall, "expected issues.update to close the issue");
  assert.deepEqual(closeCall[1], {
    owner: "melodic-software",
    repo: "claude-code-plugins",
    issue_number: 20309,
    state: "closed",
    state_reason: "completed",
  });
  assert.equal(
    h.calls.some(([name]) => name === "pulls.create"),
    false,
  );
  const summary = JSON.parse(fs.readFileSync(summaryPayload, "utf8"));
  assert.equal(summary.status, "pass");
});

for (const statusCase of ["needs-human", "blocked"]) {
  test(`${statusCase} comments on the issue and transitions native Work status to needs-owner-decision`, async () => {
    const tmp = makeTemporaryDirectory(`publish-work-${statusCase}-`);
    const { artifactName, summaryPayload } = writeWorkArtifact(tmp, {
      status: statusCase,
      summary: "Requires owner decision on API contract.",
      escalation_reason: "Two mutually exclusive schema options exist.",
      verification_commands: ["node --test"],
      tdd_proof: {
        applicable: false,
        failed_before_fix: false,
        passed_after_fix: false,
      },
      tidy_diff_applied: false,
    });
    const h = makeHarness({ currentWorkStatus: "agent-ready" });
    const res = await publishWork({
      github: h.github,
      context: h.context,
      core: h.core,
      env: {
        SELECTED_ISSUE: "20309",
        SLOT_ID: "slot-2",
        ARTIFACT_NAME: artifactName,
        OUTPUT_DIR: tmp,
        PUSHED: "false",
        BRANCH: "",
        SUMMARY_PAYLOAD: summaryPayload,
      },
    });

    assert.equal(res.status, statusCase);
    assert.equal(res.issueAction, "escalated-needs-owner-decision");
    assert.equal(h.outputs["work-status"], statusCase);

    const commentCall = h.calls.find(
      ([name]) => name === "issues.createComment",
    );
    assert.ok(commentCall, "expected comment on escalated issue");
    assert.equal(commentCall[1].issue_number, 20309);
    assert.match(commentCall[1].body, /needs-owner-decision/u);
    assert.match(
      commentCall[1].body,
      /Two mutually exclusive schema options exist\./u,
    );

    const restWrite = h.calls.find(([name]) => name === "request");
    assert.ok(restWrite, "expected native issue-field-values write");
    assert.equal(
      restWrite[1],
      "POST /repos/{owner}/{repo}/issues/{issue_number}/issue-field-values",
    );
    assert.deepEqual(restWrite[2], {
      owner: "melodic-software",
      repo: "claude-code-plugins",
      issue_number: 20309,
      headers: { "X-GitHub-Api-Version": FIELD_API_VERSION },
      issue_field_values: [
        { field_id: 48484079, value: "needs-owner-decision" },
      ],
    });
    const restIndex = h.calls.findIndex(([name]) => name === "request");
    const commentIndex = h.calls.findIndex(
      ([name]) => name === "issues.createComment",
    );
    assert.ok(
      restIndex >= 0 && commentIndex > restIndex,
      "Work status must transition before posting the escalation comment",
    );
    assert.equal(
      h.calls.some(([name]) => name === "issues.update"),
      false,
      "escalated issue must remain open",
    );
    const summary = JSON.parse(fs.readFileSync(summaryPayload, "utf8"));
    assert.equal(summary.status, "hold");
  });
}

test("ready without an exported patch downgrades to needs-human, comments, and transitions Work status", async () => {
  const tmp = makeTemporaryDirectory("publish-work-ready-no-patch-");
  const { artifactName, summaryPayload } = writeWorkArtifact(tmp, {
    status: "ready",
    summary: "Claimed ready with empty diff.",
    tdd_proof: {
      applicable: false,
      failed_before_fix: false,
      passed_after_fix: false,
    },
    tidy_diff_applied: false,
  });
  const h = makeHarness({
    currentWorkStatus: "agent-ready",
    includeRestRequest: false,
  });
  const res = await publishWork({
    github: h.github,
    context: h.context,
    core: h.core,
    env: {
      SELECTED_ISSUE: "20309",
      SLOT_ID: "slot-1",
      ARTIFACT_NAME: artifactName,
      OUTPUT_DIR: tmp,
      PUSHED: "false",
      BRANCH: "",
      SUMMARY_PAYLOAD: summaryPayload,
    },
  });

  assert.equal(res.status, "needs-human");
  assert.equal(res.issueAction, "escalated-needs-owner-decision");
  assert.equal(h.outputs["work-status"], "needs-human");
  assert.equal(h.outputs["pr-number"], "");

  const commentCall = h.calls.find(([name]) => name === "issues.createComment");
  assert.ok(commentCall);
  assert.match(
    commentCall[1].body,
    /Work leg reported ready without an applicable exported patch/u,
  );

  const mutationCall = h.calls.find(
    ([name, query]) =>
      name === "graphql" && /updateIssueFieldValue/u.test(String(query)),
  );
  assert.ok(
    mutationCall,
    "expected GraphQL updateIssueFieldValue fallback when REST request is absent",
  );
  assert.deepEqual(mutationCall[2], {
    issueId: "I_kwDO_issue_20309",
    fieldId: "IFSS_work_status",
    optionId: "IFSSO_needs_owner",
  });
});

test("factory-work.yml delegates publish-work declaratively to publish-factory-work with issues: write", () => {
  const wf = parseWorkflow(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github", "workflows", "factory-work.yml"),
      "utf8",
    ),
  );
  const publishJob = wf.jobs["publish-work"];
  assert.equal(publishJob.permissions?.issues, "write");
  assert.equal(publishJob.permissions?.["pull-requests"], "write");
  const publishStep = publishJob.steps.find((s) => s.id === "publish");
  assert.equal(publishStep?.uses, "$/.github/actions/publish-factory-work");
  assert.equal(
    publishStep?.with?.["github-token"],
    `\${{ steps.mint.outputs.token || github.token }}`,
  );
  assert.equal(publishStep?.with?.["issue-token"], `\${{ github.token }}`);
});

test("missing Work status field warns gracefully, posts comment, and reports escalated-work-status-missing", async () => {
  const tmp = makeTemporaryDirectory("publish-work-missing-field-");
  const { artifactName, summaryPayload } = writeWorkArtifact(tmp, {
    status: "needs-human",
    summary: "Needs maintainer decision.",
    tdd_proof: {
      applicable: false,
      failed_before_fix: false,
      passed_after_fix: false,
    },
    tidy_diff_applied: false,
  });
  const h = makeHarness({ currentWorkStatus: "", workStatusField: null });
  const res = await publishWork({
    github: h.github,
    context: h.context,
    core: h.core,
    env: {
      SELECTED_ISSUE: "20309",
      SLOT_ID: "slot-1",
      ARTIFACT_NAME: artifactName,
      OUTPUT_DIR: tmp,
      PUSHED: "false",
      BRANCH: "",
      SUMMARY_PAYLOAD: summaryPayload,
    },
  });

  assert.equal(res.status, "needs-human");
  assert.equal(res.issueAction, "escalated-work-status-missing");
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /repository issue field or option not found/u);
  assert.equal(
    h.calls.some(([name]) => name === "request"),
    false,
  );
  const commentCall = h.calls.find(([name]) => name === "issues.createComment");
  assert.ok(commentCall);
  assert.match(commentCall[1].body, /field or option is unavailable/u);
});

test("REST issue-field-values throw logs warning and falls back to GraphQL mutation, rethrowing only if both fail", async () => {
  const tmp = makeTemporaryDirectory("publish-work-rest-fallback-");
  const { artifactName, summaryPayload } = writeWorkArtifact(tmp, {
    status: "needs-human",
    summary: "REST endpoint returned 403.",
    tdd_proof: {
      applicable: false,
      failed_before_fix: false,
      passed_after_fix: false,
    },
    tidy_diff_applied: false,
  });
  const h = makeHarness({
    currentWorkStatus: "agent-ready",
    restError: new Error("HTTP 403 Forbidden"),
  });
  const res = await publishWork({
    github: h.github,
    context: h.context,
    core: h.core,
    env: {
      SELECTED_ISSUE: "20309",
      SLOT_ID: "slot-1",
      ARTIFACT_NAME: artifactName,
      OUTPUT_DIR: tmp,
      PUSHED: "false",
      BRANCH: "",
      SUMMARY_PAYLOAD: summaryPayload,
    },
  });

  assert.equal(res.issueAction, "escalated-needs-owner-decision");
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /falling back to GraphQL mutation/u);
  const restIdx = h.calls.findIndex(([name]) => name === "request");
  const gqlMutIdx = h.calls.findIndex(
    ([name, query]) =>
      name === "graphql" && /updateIssueFieldValue/u.test(String(query)),
  );
  const commentIdx = h.calls.findIndex(
    ([name]) => name === "issues.createComment",
  );
  assert.ok(restIdx >= 0 && gqlMutIdx > restIdx && commentIdx > gqlMutIdx);

  const bothFail = makeHarness({
    currentWorkStatus: "agent-ready",
    restError: new Error("REST 500"),
    graphqlMutationError: new Error("GraphQL 500"),
  });
  await assert.rejects(
    publishWork({
      github: bothFail.github,
      context: bothFail.context,
      core: bothFail.core,
      env: {
        SELECTED_ISSUE: "20309",
        SLOT_ID: "slot-1",
        ARTIFACT_NAME: artifactName,
        OUTPUT_DIR: tmp,
        PUSHED: "false",
        BRANCH: "",
        SUMMARY_PAYLOAD: summaryPayload,
      },
    }),
    /GraphQL 500/u,
  );
});

test("already needs-owner-decision skips redundant write and arbitrary status maps to needs-human", async () => {
  const tmp = makeTemporaryDirectory("publish-work-already-held-");
  const { artifactName, summaryPayload } = writeWorkArtifact(tmp, {
    status: "unexpected\u2014@evil-status",
    summary: "Unknown status from agent output.",
    tdd_proof: {
      applicable: false,
      failed_before_fix: false,
      passed_after_fix: false,
    },
    tidy_diff_applied: false,
  });
  const h = makeHarness({ currentWorkStatus: "needs-owner-decision" });
  const res = await publishWork({
    github: h.github,
    context: h.context,
    core: h.core,
    env: {
      SELECTED_ISSUE: "20309",
      SLOT_ID: "slot-1",
      ARTIFACT_NAME: artifactName,
      OUTPUT_DIR: tmp,
      PUSHED: "false",
      BRANCH: "",
      SUMMARY_PAYLOAD: summaryPayload,
    },
  });

  assert.equal(res.status, "needs-human");
  assert.equal(h.outputs["work-status"], "needs-human");
  assert.equal(res.issueAction, "escalated-already-needs-owner-decision");
  assert.equal(
    h.calls.some(([name]) => name === "request"),
    false,
  );
  assert.equal(
    h.calls.some(
      ([name, query]) =>
        name === "graphql" &&
        /updateIssueFieldValue|createIssueFieldValue/u.test(String(query)),
    ),
    false,
  );
  const commentCall = h.calls.find(([name]) => name === "issues.createComment");
  assert.ok(commentCall);
  assert.match(commentCall[1].body, /Escalated \(needs-human\)/u);
  assert.doesNotMatch(commentCall[1].body, /@evil-status|\u2014/u);
});
