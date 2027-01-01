import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";

import { executeCommandAsync } from "./cli.ts";

const require = createRequire(import.meta.url);
const { LISTED_PERSON, STANDARDS_DIR } = require("../../scripts/trusted-list-fixture.cjs");
const SCRIPTS = path.join(import.meta.dirname, "..", "..", "scripts");
const ops = await import(pathToFileURL(path.join(SCRIPTS, "automation-work-triage-ops.mjs")).href);

const root = mkdtempSync(path.join(os.tmpdir(), "triage-result-"));
after(() => rmSync(root, { recursive: true, force: true }));

const AUTHOR = { id: LISTED_PERSON.databaseId, login: LISTED_PERSON.login };
const READY = {
  issue_type: "Bug",
  labels: [],
  needs_human: false,
  conwip_eligible: true,
  escalation_reason: "",
  triage_summary: "A bug.",
};

interface Options {
  data?: object;
  env?: Record<string, string>;
  status?: string;
  state?: string;
  savedStatus?: string;
  refused?: boolean;
}

async function apply({
  data = {},
  env = {},
  status = "Backlog",
  state = "open",
  savedStatus = "Todo",
  refused = false,
}: Options) {
  const dir = mkdtempSync(path.join(root, "case-"));
  writeFileSync(path.join(dir, "triage.json"), JSON.stringify({ ...READY, ...data }));
  const patches: Record<string, unknown>[] = [];
  const assigned: string[] = [];
  const added: string[] = [];
  const github = {
    paginate: async () => [{ name: "needs-research" }, { name: "run:implement" }],
    request: async (route: string, params: Record<string, unknown>) => {
      if (route.startsWith("PATCH")) {
        patches.push(params);
        if (refused) throw new Error("Resource not accessible by integration");
      }
      return {
        data: { state, status: { name: route.startsWith("PATCH") ? savedStatus : status } },
      };
    },
    rest: {
      issues: {
        get: async () => ({ data: { state, user: AUTHOR } }),
        addLabels: async ({ labels }: { labels: string[] }) => {
          added.push(...labels);
        },
        addAssignees: async ({ assignees }: { assignees: string[] }) => {
          assigned.push(...assignees);
          return { data: { assignees: assignees.map((login) => ({ login })) } };
        },
      },
    },
  };
  const commentPayload = path.join(dir, "comment.json");
  await ops.applyWorkTriage({
    github,
    context: { repo: { owner: "acme", repo: "demo" } },
    core: { setOutput() {}, warning() {} },
    env: {
      STANDARDS_DIR,
      ENABLED: "true",
      ISSUE_NUMBER: "7",
      OUTPUT_DIR: dir,
      ARTIFACT_NAME: "triage.json",
      TRUSTED_ORG_AUTHOR: "true",
      TRIAGE_ADMITTED: "true",
      INVESTIGATION_ENABLED: "true",
      ALLOWED_LABELS: "needs-research,run:implement",
      BODY_SHA256: "a".repeat(64),
      COMMENT_PAYLOAD: commentPayload,
      SUMMARY_PAYLOAD: path.join(dir, "summary.json"),
      ...env,
    },
  });
  const comment =
    env.ALREADY_TRIAGED === "true"
      ? { reasons: [] }
      : JSON.parse(readFileSync(commentPayload, "utf8"));
  return {
    patches,
    assigned,
    added,
    reasons: (comment.reasons as string[]).join("\n"),
    storedText: comment.bodySha256 as string,
  };
}

const statuses = (patches: Record<string, unknown>[]) => patches.map((patch) => patch.status);

test("an issue that is ready to be ordered gets the status Todo in a request of its own", async () => {
  const { patches, assigned, reasons } = await apply({});
  assert.deepEqual(statuses(patches), ["Todo"]);
  assert.deepEqual(
    Object.keys(patches[0] ?? {}).sort((a, b) => a.localeCompare(b)),
    ["headers", "issue_number", "owner", "repo", "status"],
  );
  assert.deepEqual(assigned, []);
  assert.doesNotMatch(reasons, /could not be set/u);
});

for (const [name, options] of [
  ["refuses", { refused: true }],
  ["answers without", { savedStatus: "Backlog" }],
] as const) {
  test(`GitHub ${name} the status: the comment says so, and the next triage runs again`, async () => {
    const { patches, assigned, reasons, storedText } = await apply(options);
    assert.deepEqual([statuses(patches), assigned], [["Todo"], []]);
    assert.match(reasons, /This issue is ready, but its status could not be set to Todo/u);
    assert.equal(storedText, "");
  });
}

for (const [name, options, ask] of [
  [
    "the agent needs an answer",
    { data: { needs_human: true, escalation_reason: "Which limit?" } },
    /answer the escalation above/u,
  ],
  ["the author is not trusted", { env: { TRUSTED_ORG_AUTHOR: "false" } }, /run:implement/u],
  [
    "acceptance criteria are missing",
    { env: { TRIAGE_ADMITTED: "false", TRIAGE_ADMISSION_REASON: "Missing Acceptance Criteria" } },
    /add to the issue: Missing Acceptance Criteria/u,
  ],
  [
    "a feature without acceptance criteria",
    {
      env: {
        DETERMINISTIC_FEATURE: "true",
        TRIAGE_ADMITTED: "false",
        TRIAGE_ADMISSION_REASON: "Missing Acceptance Criteria",
      },
    },
    /add to the issue: Missing Acceptance Criteria/u,
  ],
  [
    "the agent does not call the issue ready",
    { data: { conwip_eligible: false } },
    /run:implement/u,
  ],
] as const) {
  test(`${name}: a person is assigned and told what to do, and no status is set`, async () => {
    const { patches, assigned, reasons } = await apply(options);
    assert.deepEqual(statuses(patches), []);
    assert.deepEqual(assigned, [LISTED_PERSON.login]);
    assert.ok(reasons.includes(`Needed from ${LISTED_PERSON.login}: `), reasons);
    assert.match(reasons, ask);
  });
}

for (const [name, options] of [
  ["classified by the rule", { env: { DETERMINISTIC_FEATURE: "true" } }],
  ["classified by the agent", { data: { issue_type: "Feature", conwip_eligible: false } }],
] as const) {
  test(`a trusted feature ${name} gets nobody, and the comment names the label`, async () => {
    const { patches, assigned, reasons } = await apply(options);
    assert.deepEqual([statuses(patches), assigned], [[], []]);
    assert.match(reasons, /To order this feature, add the label run:implement/u);
  });
}

for (const [name, options] of [
  ["out of scope", { env: { SCOPE_EXCLUDED: "true" } }],
  ["an investigation starts next", { data: { labels: ["needs-research"], needs_human: true } }],
  ["closed", { state: "closed", data: { needs_human: true } }],
] as const) {
  test(`${name}: no status and nobody`, async () => {
    const { patches, assigned } = await apply(options);
    assert.deepEqual([statuses(patches), assigned], [[], []]);
  });
}

test("a held issue that a person sends to triage gets nobody, and the comment names the hold", async () => {
  const { patches, assigned, reasons, storedText } = await apply({
    env: { HELD: "true", TRIAGE_ADMITTED: "false", TRIAGE_ADMISSION_REASON: "A hold label" },
  });
  assert.deepEqual([statuses(patches), assigned], [[], []]);
  assert.match(reasons, /Nothing starts until it is removed/u);
  assert.doesNotMatch(reasons, /add to the issue/u);
  assert.equal(storedText, "", "the next triage must run again");
});

for (const status of ["Draft", "Todo", "In progress", "In review"]) {
  test(`a ready issue in ${status} keeps its status`, async () => {
    const { patches, reasons } = await apply({ status });
    assert.deepEqual(statuses(patches), []);
    assert.doesNotMatch(reasons, /could not be set/u);
  });
}

test("triage never adds run:implement", async () => {
  const { added } = await apply({ data: { labels: ["run:implement"] } });
  assert.deepEqual(added, []);
});

async function dedup(outcome: string, nextAction: string, body = "Body") {
  const first = await executeCommandAsync({
    command: "evaluate-work-triage-dedup",
    workspaceDir: root,
    payload: { issueNumber: 7, body: "Body", linkedPullRequestNumbers: [] },
  });
  const card = await executeCommandAsync({
    command: "render-triage-comment",
    workspaceDir: root,
    payload: {
      workItemId: "7",
      outcome,
      nextAction,
      bodySha256: first.outputs["body-sha256"],
      summary: "x",
    },
  });
  const second = await executeCommandAsync({
    command: "evaluate-work-triage-dedup",
    workspaceDir: root,
    payload: {
      issueNumber: 7,
      body,
      comments: [{ id: "1", authorTrusted: true, body: card.outputs["comment-body"] }],
      linkedPullRequestNumbers: [],
    },
  });
  return second.outputs["restore-todo"];
}

function plan(env: Record<string, string>) {
  const outputs: Record<string, string> = {};
  ops.planWorkTriage({
    core: { notice() {}, setOutput: (name: string, value: string) => (outputs[name] = value) },
    env: { ENABLED: "true", ALREADY_TRIAGED: "true", ...env },
  });
  return outputs;
}

test("a reopened, unchanged issue that was ready gets Todo again without an agent", async () => {
  assert.equal(await dedup("ready", "implement"), "true");
  assert.equal(await dedup("ready", "research"), "false");
  assert.equal(await dedup("blocked", "hold-human"), "false");
  assert.equal(await dedup("ready", "implement", "Changed"), "false");

  const reopened = { RESTORE_TODO: "true", EVENT_ACTION: "reopened" };
  assert.deepEqual(plan(reopened), {
    "run-apply": "true",
    "run-agent": "false",
    "restore-todo": "true",
  });
  assert.equal(plan({ ...reopened, EVENT_ACTION: "labeled" })["run-apply"], "false");
  assert.equal(plan({ ...reopened, HELD: "true" })["run-apply"], "false");

  const env = { ALREADY_TRIAGED: "true", RESTORE_TODO: "true" };
  assert.deepEqual(statuses((await apply({ env })).patches), ["Todo"]);
});

test("a status that GitHub does not save fails the restoring job, so that it can run again", async () => {
  const env = { ALREADY_TRIAGED: "true", RESTORE_TODO: "true" };
  await assert.rejects(apply({ env, savedStatus: "Backlog" }), /Fix: run this job again/u);
});
