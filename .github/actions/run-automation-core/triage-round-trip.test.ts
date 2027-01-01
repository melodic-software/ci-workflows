import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";

import { renderActionRequiredComment } from "#automation-core";
import { TEXT_RULES } from "#automation-core/text-rules/fixture";

import { executeCommandAsync } from "./cli.ts";
import { apply, makeRoot } from "./triage-apply-fixture.ts";
import "#scripts/use-text-rules-fixture.cjs";

const require = createRequire(import.meta.url);
const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");
const {
  LANES_BOT,
  LISTED_PERSON,
  STANDARDS_DIR,
} = require("../../scripts/trusted-list-fixture.cjs");

const SCRIPTS = path.join(import.meta.dirname, "..", "..", "scripts");
const WORKFLOW = path.join(import.meta.dirname, "..", "..", "workflows", "triage-work-item.yml");
type Ops = Record<string, (args: unknown) => Promise<void>>;

async function loadOps(): Promise<Ops> {
  return import(pathToFileURL(path.join(SCRIPTS, "automation-work-triage-ops.mjs")).href);
}

interface State {
  readonly lastEditedAt?: string;
  readonly events?: readonly object[];
  readonly pinned?: string;
  readonly comments?: readonly object[];
}

function fakeGithub({ lastEditedAt, events = [], pinned, comments = [] }: State = {}) {
  const pinnedIssueComment = pinned && {
    issueComment: {
      fullDatabaseId: "501",
      body: pinned,
      author: { __typename: "Bot", login: "melodic-automation-lanes" },
    },
  };
  return {
    graphql: async (query: string) => ({
      repository: {
        issue: query.includes("comments(")
          ? { comments: { pageInfo: { hasPreviousPage: false }, nodes: comments } }
          : { lastEditedAt, pinnedIssueComment, timelineItems: { nodes: events } },
      },
    }),
    rest: {
      issues: {
        get: async () => ({
          data: {
            title: "Retries never stop",
            body: "Body",
            labels: [] as string[],
            user: { type: "User", login: "reporter" },
          } as object,
        }),
      },
    },
  };
}

async function stageAndDedup(state: State) {
  const ops = await loadOps();
  const dir = mkdtempSync(path.join(os.tmpdir(), "triage-round-trip-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const dedupFile = path.join(dir, "dedup.json");
  await ops.stageWorkTriageContext?.({
    github: fakeGithub(state),
    context: { repo: { owner: "acme", repo: "demo" } },
    core: { setOutput() {} },
    env: {
      STANDARDS_DIR,
      ISSUE_NUMBER: "7",
      RUN_ATTEMPT: "1",
      CONTEXT_DIR: path.join(dir, "context"),
      DEDUP_INPUT_FILE: dedupFile,
    },
  });
  const { outputs } = await executeCommandAsync({
    command: "evaluate-work-triage-dedup",
    workspaceDir: dir,
    payloadFile: dedupFile,
  });
  return { triaged: outputs["already-triaged"], restoresTodo: outputs["restore-todo"] };
}

const TRIAGED = "2027-01-01T10:00:00Z";
const LATER = "2027-01-01T11:00:00Z";
const LANES = { __typename: "Bot", login: "melodic-automation-lanes" };
const savedField = (actor: object = LANES, name = "Priority", createdAt = TRIAGED) => ({
  createdAt,
  actor,
  issueField: { name },
});
const PERSON = { ...LISTED_PERSON, __typename: "User" };
const said = (facts: object) => ({
  databaseId: 1,
  author: PERSON,
  body: "Three tries.",
  createdAt: "2027-01-01T09:00:00Z",
  lastEditedAt: null,
  editor: null,
  ...facts,
});
const REQUEST = renderActionRequiredComment({
  login: LISTED_PERSON.login,
  items: [{ kind: "manual-step", text: "Add criteria" }],
  rules: TEXT_RULES.actionRequired,
});
const ticked = (editor: object) =>
  said({ author: LANES_BOT, body: REQUEST, createdAt: TRIAGED, lastEditedAt: LATER, editor });

for (const [name, state, triaged, restoresTodo] of [
  ["never triaged", {}, "false", "false"],
  ["triaged and not changed", { events: [savedField()] }, "true", "true"],
  ["triaged, with the question still open", { pinned: REQUEST }, "true", "false"],
  ["edited before triage", { lastEditedAt: "2027-01-01T09:00:00Z" }, "true", "true"],
  ["edited after triage", { lastEditedAt: LATER }, "false", "false"],
  ["a person answered before triage", { comments: [said({})] }, "true", "true"],
  ["a person answered after triage", { comments: [said({ createdAt: LATER })] }, "false", "false"],
  [
    "a person edited their answer after triage",
    { comments: [said({ lastEditedAt: LATER, editor: PERSON })] },
    "false",
    "false",
  ],
  [
    "a person ticked the request",
    { comments: [ticked(PERSON)], pinned: REQUEST },
    "false",
    "false",
  ],
  [
    "a stranger edited the request",
    { comments: [ticked({ __typename: "User", login: "x", databaseId: 9 })], pinned: REQUEST },
    "true",
    "false",
  ],
  [
    "a stranger commented after triage",
    {
      comments: [
        said({ author: { __typename: "User", login: "x", databaseId: 9 }, createdAt: LATER }),
      ],
    },
    "true",
    "true",
  ],
  [
    "a hold ended after triage",
    { events: [savedField(), { createdAt: LATER, label: { name: "needs-human" } }] },
    "false",
    "false",
  ],
  [
    "another label was removed after triage",
    { events: [savedField(), { createdAt: LATER, label: { name: "duplicate" } }] },
    "true",
    "true",
  ],
  ["a person set the priority", { events: [savedField(PERSON)] }, "false", "false"],
  ["a program set another field", { events: [savedField(LANES, "Effort")] }, "false", "false"],
] as const) {
  test(`${name}: already triaged ${triaged}, was ready ${restoresTodo}`, async () => {
    const events = name === "never triaged" ? [] : [savedField()];
    assert.deepEqual(await stageAndDedup({ events, ...state }), { triaged, restoresTodo });
  });
}

const ROUTINE = {
  issue_type: "Bug",
  labels: [],
  conwip_eligible: false,
  triage_summary: "Routine bug.",
};

for (const [name, data, env, nextAction, admitted] of [
  ["an admitted item", { conwip_eligible: true }, {}, "", "true"],
  ["a research label", { labels: ["needs-research"] }, {}, "research", "false"],
  [
    "an exploration label",
    { labels: ["needs-exploration"], conwip_eligible: true },
    {},
    "explore",
    "true",
  ],
  ["a retired label", { labels: ["needs-prototype"] }, {}, "", "false"],
  [
    "several investigation labels",
    { labels: ["needs-research", "needs-exploration"] },
    {},
    "explore",
    "false",
  ],
  [
    "a research label from an untrusted author",
    { labels: ["needs-research"] },
    { TRUSTED_ORG_AUTHOR: "false" },
    "",
    "false",
  ],
  [
    "a research label with investigation off",
    { labels: ["needs-research"] },
    { INVESTIGATION_ENABLED: "false" },
    "",
    "false",
  ],
  [
    "an eligible item from an untrusted author",
    { conwip_eligible: true },
    { TRUSTED_ORG_AUTHOR: "false" },
    "",
    "false",
  ],
  [
    "an eligible item that the admission check refused",
    { conwip_eligible: true },
    { TRIAGE_ADMITTED: "false" },
    "",
    "false",
  ],
  ["an item that is not admitted", {}, {}, "", "false"],
  ["an out-of-scope item", {}, { SCOPE_EXCLUDED: "true" }, "", "false"],
  ["a feature", {}, { DETERMINISTIC_FEATURE: "true" }, "", "false"],
] as const) {
  test(`${name}: investigation "${nextAction}", admitted ${admitted}`, async () => {
    const root = makeRoot();
    after(() => rmSync(root, { recursive: true, force: true }));
    const { outputs, handoff, error } = await apply(root, { data: { ...ROUTINE, ...data }, env });
    assert.equal(error, undefined);
    assert.equal(handoff?.nextAction ?? "", nextAction);
    assert.equal(outputs["investigation-chain-allowed"], String(nextAction !== ""));
    assert.equal(outputs["work-admission-admitted"], admitted);
  });
}

test("the admission check sees the issue author", async () => {
  for (const [association, state, admitted, login = "reporter", id = 99] of [
    ["MEMBER", "open", "true"],
    ["NONE", "open", "false"],
    ["COLLABORATOR", "open", "false"],
    ["CONTRIBUTOR", "open", "true", LISTED_PERSON.login, LISTED_PERSON.databaseId],
    ["CONTRIBUTOR", "open", "false", "melodic-automation-lanes[bot]", LANES_BOT.databaseId],
    ["MEMBER", "closed", "false"],
  ]) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "triage-round-trip-"));
    try {
      const github = fakeGithub();
      github.rest.issues.get = async () => ({
        data: {
          title: "Retries never stop",
          body: "## Acceptance Criteria\n\n- Retries stop after three tries.",
          labels: [],
          state,
          author_association: association,
          user: { type: login.endsWith("[bot]") ? "Bot" : "User", login, id },
        },
      });
      const admissionFile = path.join(dir, "admission.json");
      await (await loadOps()).stageWorkTriageContext?.({
        github,
        context: { repo: { owner: "acme", repo: "demo" } },
        core: { setOutput() {} },
        env: {
          STANDARDS_DIR,
          ISSUE_NUMBER: "7",
          RUN_ATTEMPT: "1",
          CONTEXT_DIR: path.join(dir, "context"),
          DEDUP_INPUT_FILE: path.join(dir, "dedup.json"),
          ADMISSION_INPUT_FILE: admissionFile,
        },
      });
      const res = await executeCommandAsync({
        command: "evaluate-work-triage-admission",
        workspaceDir: dir,
        payloadFile: admissionFile,
      });
      assert.equal(res.outputs["triage-admitted"], admitted, `${login} ${association} ${state}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("the admission result reaches the workflow output callers read", () => {
  const action = parseWorkflow(
    readFileSync(
      path.join(import.meta.dirname, "..", "run-github-operation", "action.yml"),
      "utf8",
    ),
  ) as { outputs: Record<string, { value: string }> };
  assert.equal(
    action.outputs["work-admission-admitted"]?.value,
    `\${{ steps.js.outputs.work-admission-admitted }}`,
  );
  const workflow = parseWorkflow(readFileSync(WORKFLOW, "utf8")) as {
    jobs: Record<
      string,
      { outputs?: Record<string, string>; steps?: { id?: string; env?: Record<string, string> }[] }
    >;
  };
  assert.equal(
    workflow.jobs["apply-triage"]?.outputs?.["work-admission-admitted"],
    `\${{ steps.apply.outputs.work-admission-admitted }}`,
  );
  assert.equal(
    workflow.jobs["resolve-config"]?.outputs?.["triage-admitted"],
    `\${{ steps.admission.outputs.triage-admitted || 'false' }}`,
  );
  assert.equal(
    workflow.jobs["apply-triage"]?.steps?.find((step) => step.id === "apply")?.env?.TRIAGE_ADMITTED,
    `\${{ needs.resolve-config.outputs.triage-admitted }}`,
  );
  assert.equal(
    workflow.jobs["resolve-config"]?.outputs?.["triage-admission-reason"],
    `\${{ steps.admission.outputs.triage-admission-reason || '' }}`,
  );
  assert.equal(
    workflow.jobs["apply-triage"]?.steps?.find((step) => step.id === "apply")?.env
      ?.TRIAGE_ADMISSION_REASON,
    `\${{ needs.resolve-config.outputs.triage-admission-reason }}`,
  );
});

test("an investigation handoff carries the next action the apply step chose", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "triage-round-trip-"));
  try {
    for (const nextAction of ["research", "explore"]) {
      const outputFile = path.join(dir, `${nextAction}.json`);
      await executeCommandAsync({
        command: "build-triage-investigation-handoff",
        workspaceDir: dir,
        payload: { issueNumber: 7, commandLabel: "needs-research", nextAction, outputFile },
      });
      assert.equal(JSON.parse(readFileSync(outputFile, "utf8")).nextAction, nextAction);
    }
    for (const payload of [
      { commandLabel: "needs-research" },
      { commandLabel: "needs-research", nextAction: "investigate" },
      { commandLabel: "needs-research", nextAction: "constructor" },
      { commandLabel: "needs-research", nextAction: "implement" },
      { commandLabel: "needs-research", nextAction: "hold-human" },
    ]) {
      await assert.rejects(
        executeCommandAsync({
          command: "build-triage-investigation-handoff",
          workspaceDir: dir,
          payload: { issueNumber: 7, ...payload },
        }),
        /nextAction research or explore/u,
      );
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
    return { ...(workflow.env ?? {}), ...(step.jobEnv ?? {}), ...(step.env ?? {}) }.ALLOWED_LABELS;
  };
  assert.ok(allowed("apply"));
  assert.equal(allowed("stage"), allowed("apply"));
});
