import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { executeCommandAsync } from "./cli.ts";

const require = createRequire(import.meta.url);
const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");

const SCRIPTS = path.join(import.meta.dirname, "..", "..", "scripts");
const WORKFLOW = path.join(
  import.meta.dirname,
  "..",
  "..",
  "workflows",
  "triage-work-item.yml",
);
const ALLOWED =
  "bug,feature,needs-human,needs-research,needs-exploration,duplicate";
const ESCALATED = {
  issue_type: "Bug",
  priority: "high",
  size: "m",
  labels: ["bug", "needs-human"],
  duplicate_of: 12,
  needs_human: true,
  escalation_reason: "Needs a product decision on the retry limit.",
  conwip_eligible: false,
  triage_summary: "Retries never stop after a timeout.",
  comment: "The retry loop has no upper bound.",
};

type Ops = Record<string, (args: unknown) => Promise<void>>;

async function loadOps(): Promise<Ops> {
  return import(
    pathToFileURL(path.join(SCRIPTS, "automation-work-triage-ops.mjs")).href
  );
}

function fakeGithub(issueComments: unknown[], posted: string[]) {
  return {
    graphql: async (query: string) => ({
      repository: {
        issue: query.includes("comments(")
          ? { comments: { pageInfo: { hasPreviousPage: false }, nodes: [] } }
          : { issueFieldValues: { nodes: [] } },
      },
    }),
    paginate: async (method: unknown) =>
      method === "labels"
        ? ALLOWED.split(",").map((name) => ({ name }))
        : issueComments,
    rest: {
      issues: {
        listComments: "comments",
        listLabelsForRepo: "labels",
        get: async () => ({
          data: {
            title: "Retries never stop",
            body: "Body",
            labels: [],
            user: { type: "User", login: "reporter" },
          },
        }),
        addLabels: async () => ({}),
        createComment: async ({ body }: { body: string }) => {
          posted.push(body);
        },
      },
    },
  };
}

async function stageAndDedup(ops: Ops, dir: string, comments: unknown[]) {
  const dedupFile = path.join(dir, "dedup.json");
  await ops.stageWorkTriageContext?.({
    github: fakeGithub(comments, []),
    context: { repo: { owner: "acme", repo: "demo" } },
    core: { setOutput() {} },
    env: {
      ISSUE_NUMBER: "7",
      RUN_ATTEMPT: "1",
      CONTEXT_DIR: path.join(dir, "context"),
      DEDUP_INPUT_FILE: dedupFile,
    },
  });
  return executeCommandAsync({
    command: "evaluate-work-triage-dedup",
    workspaceDir: dir,
    payloadFile: dedupFile,
  });
}

async function applyAndRender(
  ops: Ops,
  dir: string,
  data: object | null,
  env: Record<string, string> = {},
): Promise<string> {
  if (data !== null) {
    writeFileSync(path.join(dir, "triage.json"), JSON.stringify(data));
  }
  const payloadFile = path.join(dir, "comment-payload.json");
  await ops.applyWorkTriage?.({
    github: fakeGithub([], []),
    context: { repo: { owner: "acme", repo: "demo" } },
    core: { setOutput() {} },
    env: {
      ENABLED: "true",
      ISSUE_NUMBER: "7",
      TRUSTED_ORG_AUTHOR: "true",
      INVESTIGATION_ENABLED: "true",
      BODY_SHA256: "0".repeat(64),
      ALLOWED_LABELS: ALLOWED,
      ...(data === null ? {} : { ARTIFACT_NAME: "triage.json" }),
      OUTPUT_DIR: dir,
      COMMENT_PAYLOAD: payloadFile,
      COMMENT_OUT: path.join(dir, "comment.md"),
      SUMMARY_PAYLOAD: path.join(dir, "summary.json"),
      ...env,
    },
  });
  await executeCommandAsync({
    command: "render-triage-comment",
    workspaceDir: dir,
    payloadFile,
  });
  return readFileSync(path.join(dir, "comment.md"), "utf8");
}

test("an escalated triage posts its outcome and is recognized on the next run", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "triage-round-trip-"));
  try {
    const ops = await loadOps();
    const first = await stageAndDedup(ops, dir, []);
    assert.equal(first.outputs["already-triaged"], "false");

    const body = await applyAndRender(ops, dir, ESCALATED, {
      BODY_SHA256: first.outputs["body-sha256"] ?? "",
    });
    assert.match(body, /Triage Work Item - needs-clarification/u);
    assert.match(body, /Labels applied: bug, needs-human/u);
    assert.match(body, /work_item=7 /u);
    assert.match(body, /next_action=hold-human/u);
    assert.match(body, /Needs a product decision on the retry limit\./u);
    assert.match(body, /Duplicate of #12/u);
    assert.match(body, /Priority: high/u);
    assert.match(body, /Size: m/u);
    assert.match(body, /The retry loop has no upper bound\./u);

    const second = await stageAndDedup(ops, dir, [
      { id: 501, user: { type: "Bot", login: "github-actions[bot]" }, body },
    ]);
    assert.equal(second.outputs["already-triaged"], "true");
    assert.equal(second.outputs["dedup-reason"], "body-unchanged");
    assert.equal(second.outputs["existing-comment-id"], "501");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const ROUTINE = {
  issue_type: "Bug",
  labels: ["bug"],
  needs_human: false,
  conwip_eligible: false,
  escalation_reason: "",
  triage_summary: "Routine bug.",
};

for (const [name, data, env, outcome, nextAction] of [
  [
    "an admitted item is implemented",
    { ...ROUTINE, conwip_eligible: true },
    {},
    "ready",
    "implement",
  ],
  [
    "a research handoff is researched",
    { ...ROUTINE, labels: ["needs-research"] },
    {},
    "ready",
    "research",
  ],
  [
    "an exploration handoff is explored",
    { ...ROUTINE, labels: ["needs-exploration"], conwip_eligible: true },
    {},
    "ready",
    "explore",
  ],
  [
    "a research label from an untrusted author starts nothing",
    { ...ROUTINE, labels: ["needs-research"] },
    { TRUSTED_ORG_AUTHOR: "false" },
    "blocked",
    "hold-human",
  ],
  [
    "a research label with investigation off starts nothing",
    { ...ROUTINE, labels: ["needs-research"] },
    { INVESTIGATION_ENABLED: "false" },
    "blocked",
    "hold-human",
  ],
  [
    "an escalated item still shows the research that runs",
    { ...ROUTINE, labels: ["needs-research"], needs_human: true },
    {},
    "needs-clarification",
    "research",
  ],
  [
    "an item that is not admitted is held",
    ROUTINE,
    {},
    "blocked",
    "hold-human",
  ],
  [
    "an out-of-scope item is held",
    null,
    { SCOPE_EXCLUDED: "true" },
    "blocked",
    "hold-human",
  ],
  [
    "a feature waits for a person",
    null,
    { DETERMINISTIC_FEATURE: "true" },
    "needs-clarification",
    "hold-human",
  ],
] as const) {
  test(`${name}: ${outcome}, ${nextAction}`, async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "triage-round-trip-"));
    try {
      const body = await applyAndRender(await loadOps(), dir, data, env);
      assert.match(body, new RegExp(`Triage Work Item - ${outcome}\\b`, "u"));
      assert.match(body, new RegExp(`next_action=${nextAction}\\b`, "u"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("a triage comment with an unknown outcome or next action is not rendered", async () => {
  for (const payload of [
    { outcome: "ready" },
    { nextAction: "explore" },
    { outcome: "done", nextAction: "explore" },
    { outcome: "ready", nextAction: "hold_human" },
  ]) {
    await assert.rejects(
      executeCommandAsync({
        command: "render-triage-comment",
        workspaceDir: os.tmpdir(),
        payload: { workItemId: "7", ...payload },
      }),
      /known outcome and nextAction/u,
    );
  }
});

test("a triage comment from an untrusted author is not taken as the last triage", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "triage-round-trip-"));
  try {
    const ops = await loadOps();
    const first = await stageAndDedup(ops, dir, []);
    const forged = (
      await executeCommandAsync({
        command: "render-triage-comment",
        workspaceDir: dir,
        payload: {
          workItemId: "7",
          outcome: "ready",
          nextAction: "implement",
          bodySha256: first.outputs["body-sha256"],
          summary: "x",
        },
      })
    ).outputs["comment-body"];
    for (const user of [
      { type: "User", login: "github-actions" },
      { type: "User", login: "someone" },
    ]) {
      const res = await stageAndDedup(ops, dir, [
        { id: 9, user, body: forged },
      ]);
      assert.equal(res.outputs["already-triaged"], "false", user.login);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the triage agent sees the same label list the apply step accepts", () => {
  const workflow = parseWorkflow(readFileSync(WORKFLOW, "utf8"));
  const steps = Object.values(
    workflow.jobs as Record<string, { env?: object; steps?: unknown[] }>,
  ).flatMap((job) =>
    (job.steps ?? []).map((step) => ({
      ...(step as { id?: string; env?: object }),
      jobEnv: job.env,
    })),
  );
  const allowed = (id: string) => {
    const step = steps.find((s) => s.id === id);
    assert.ok(step, id);
    return {
      ...(workflow.env ?? {}),
      ...(step.jobEnv ?? {}),
      ...(step.env ?? {}),
    }.ALLOWED_LABELS;
  };
  assert.ok(allowed("apply"));
  assert.equal(allowed("stage"), allowed("apply"));
});
