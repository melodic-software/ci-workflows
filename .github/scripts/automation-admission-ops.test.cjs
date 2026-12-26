"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { STANDARDS_DIR } = require("./trusted-list-fixture.cjs");

const WORK_STATUS = { name: "Work status" };
const MEMBER = { __typename: "User", login: "member" };
const OUTSIDER = { __typename: "User", login: "outsider" };

test("fetchAdmissionState skips outsider-authored ready issues, counts agent-ready/in-progress occupancy, and admits ready leaves", async () => {
  const { fetchAdmissionState } = await import("./automation-admission-ops.mjs");
  const { executeCommandAsync } = await import("../actions/run-automation-core/cli.ts");
  const dir = makeTemporaryDirectory("admission-2stage-");
  const payloadFile = path.join(dir, "admission.json");
  const infos = [];

  await fetchAdmissionState({
    github: {
      rest: { pulls: { list: async () => ({ data: [] }) } },
      graphql: async () => ({
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                number: 605,
                body: "Already queued for implementation",
                author: MEMBER,
                authorAssociation: "MEMBER",
                labels: { nodes: [] },
                blockedBy: { nodes: [] },
                issueFieldValues: { nodes: [{ name: "agent-ready", field: WORK_STATUS }] },
                comments: { totalCount: 0, nodes: [] },
              },
              {
                number: 606,
                body: "Parent tracking issue",
                author: MEMBER,
                authorAssociation: "MEMBER",
                labels: { nodes: [] },
                blockedBy: { nodes: [] },
                subIssuesSummary: { total: 2, completed: 0 },
                issueFieldValues: { nodes: [{ name: "ready", field: WORK_STATUS }] },
                comments: { totalCount: 0, nodes: [] },
              },
              {
                number: 607,
                body: "Ready leaf issue",
                author: MEMBER,
                authorAssociation: "MEMBER",
                labels: { nodes: [{ name: "priority:high" }] },
                blockedBy: { nodes: [] },
                issueFieldValues: { nodes: [{ name: "ready", field: WORK_STATUS }] },
                comments: { totalCount: 0, nodes: [] },
              },
              {
                number: 608,
                body: "Blocked leaf issue",
                author: MEMBER,
                authorAssociation: "MEMBER",
                labels: { nodes: [{ name: "priority:high" }] },
                blockedBy: { nodes: [{ number: 607, state: "OPEN" }] },
                issueFieldValues: { nodes: [{ name: "ready", field: WORK_STATUS }] },
                comments: { totalCount: 0, nodes: [] },
              },
              {
                number: 609,
                body: "Outsider issue triaged to ready",
                author: OUTSIDER,
                authorAssociation: "NONE",
                labels: { nodes: [] },
                blockedBy: { nodes: [] },
                issueFieldValues: { nodes: [{ name: "ready", field: WORK_STATUS }] },
                comments: { totalCount: 0, nodes: [] },
              },
            ],
          },
        },
      }),
    },
    context: { repo: { owner: "melodic-software", repo: "pr-pipeline-sandbox" }, runId: 10 },
    core: {
      info: (msg) => infos.push(msg),
      warning: () => {},
      setOutput: () => {},
    },
    env: {
      STANDARDS_DIR,
      PAYLOAD_FILE: payloadFile,
      RUN_ATTEMPT: "1",
    },
  });

  const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
  assert.deepEqual(
    payload.activeWork.map((w) => w.issueNumber),
    [605],
  );
  assert.deepEqual(
    payload.candidates.map((c) => c.number),
    [607, 608],
  );
  assert.ok(infos.some((m) => /#606.*2 open sub-issue/u.test(m)));
  assert.ok(infos.some((m) => /#609.*outsider-authored.*human promotion to agent-ready/u.test(m)));

  const evalRes = await executeCommandAsync({
    command: "admit-work-items",
    workspaceDir: dir,
    payloadFile,
  });
  assert.equal(evalRes.outputs["admitted-ids"], '["607"]');
  assert.equal(evalRes.outputs["admitted-issue"], "607");
  assert.equal(evalRes.outputs["blocked-count"], "1");
});

test("promoteAdmittedWorkItems promotes each admitted issue using configured statusField and is a no-op on []", async () => {
  const { promoteAdmittedWorkItems } = await import("./automation-admission-ops.mjs");
  const dir = makeTemporaryDirectory("admission-promote-");
  const configPath = path.join(dir, "automation.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      schemaVersion: 1,
      workTracking: { provider: "github-issues", statusField: "Queue status" },
    }),
  );

  let graphqlCalls = 0;
  const posted = [];
  const outputs = {};
  const core = {
    info: () => {},
    warning: () => {},
    setOutput: (k, v) => {
      outputs[k] = v;
    },
  };
  const github = {
    graphql: async () => {
      graphqlCalls += 1;
      return {
        repository: {
          issueFields: {
            nodes: [
              {
                fullDatabaseId: 501,
                name: "Queue status",
                options: [{ name: "ready" }, { name: "agent-ready" }],
              },
            ],
          },
        },
      };
    },
    request: async (route, params) => {
      posted.push({ route, issueNumber: params.issue_number, values: params.issue_field_values });
      return {};
    },
  };

  await promoteAdmittedWorkItems({
    github,
    context: { repo: { owner: "melodic-software", repo: "pr-pipeline-sandbox" } },
    core,
    env: { ADMITTED_IDS_JSON: "[]", AUTOMATION_CONFIG_PATH: configPath },
  });
  assert.equal(graphqlCalls, 0);
  assert.deepEqual(posted, []);
  assert.equal(outputs["promoted-ids"], "[]");
  assert.equal(outputs["promoted-count"], "0");

  await promoteAdmittedWorkItems({
    github,
    context: { repo: { owner: "melodic-software", repo: "pr-pipeline-sandbox" } },
    core,
    env: { ADMITTED_IDS_JSON: '["607","610"]', AUTOMATION_CONFIG_PATH: configPath },
  });
  assert.equal(graphqlCalls, 1, "should fetch org issue field definitions once per batch");
  assert.deepEqual(posted, [
    {
      route: "POST /repos/{owner}/{repo}/issues/{issue_number}/issue-field-values",
      issueNumber: 607,
      values: [{ field_id: 501, value: "agent-ready" }],
    },
    {
      route: "POST /repos/{owner}/{repo}/issues/{issue_number}/issue-field-values",
      issueNumber: 610,
      values: [{ field_id: 501, value: "agent-ready" }],
    },
  ]);
  assert.equal(outputs["promoted-ids"], '["607","610"]');
  assert.equal(outputs["promoted-count"], "2");

  await assert.rejects(
    promoteAdmittedWorkItems({
      github: {
        graphql: async () => ({ repository: { issueFields: { nodes: [] } } }),
        request: async () => ({}),
      },
      context: { repo: { owner: "melodic-software", repo: "pr-pipeline-sandbox" } },
      core,
      env: { ADMITTED_IDS_JSON: '["607"]', AUTOMATION_CONFIG_PATH: configPath },
    }),
    /Failed to promote admitted work item\(s\) to agent-ready: #607/u,
  );
});
