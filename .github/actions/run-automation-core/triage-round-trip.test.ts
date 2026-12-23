import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { executeCommandAsync } from "./cli.ts";

const require = createRequire(import.meta.url);
const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");
const {
  LANES_BOT,
  LISTED_PERSON,
  STANDARDS_DIR,
} = require("../../scripts/trusted-list-fixture.cjs");

const SCRIPTS = path.join(import.meta.dirname, "..", "..", "scripts");
const WORKFLOW = path.join(
  import.meta.dirname,
  "..",
  "..",
  "workflows",
  "triage-work-item.yml",
);
const ALLOWED =
  "bug,feature,needs-human,needs-research,needs-exploration,needs-prototype,duplicate";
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
      STANDARDS_DIR,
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
): Promise<{
  body: string;
  outputs: Record<string, string>;
  handoff: { nextAction?: string } | null;
}> {
  if (data !== null) {
    writeFileSync(path.join(dir, "triage.json"), JSON.stringify(data));
  }
  const payloadFile = path.join(dir, "comment-payload.json");
  const outputs: Record<string, string> = {};
  await ops.applyWorkTriage?.({
    github: fakeGithub([], []),
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      setOutput(name: string, value: string) {
        outputs[name] = value;
      },
    },
    env: {
      ENABLED: "true",
      ISSUE_NUMBER: "7",
      TRUSTED_ORG_AUTHOR: "true",
      TRIAGE_ADMITTED: "true",
      TRIAGE_ADMISSION_REASON: "ready",
      INVESTIGATION_ENABLED: "true",
      HANDOFF_INPUT: path.join(dir, "handoff-input.json"),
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
  const handoffInput = path.join(dir, "handoff-input.json");
  return {
    body: readFileSync(path.join(dir, "comment.md"), "utf8"),
    outputs,
    handoff: existsSync(handoffInput)
      ? JSON.parse(readFileSync(handoffInput, "utf8"))
      : null,
  };
}

test("an escalated triage posts its outcome and is recognized on the next run", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "triage-round-trip-"));
  try {
    const ops = await loadOps();
    const first = await stageAndDedup(ops, dir, []);
    assert.equal(first.outputs["already-triaged"], "false");

    const { body } = await applyAndRender(ops, dir, ESCALATED, {
      BODY_SHA256: first.outputs["body-sha256"] ?? "",
    });
    assert.match(body, /Triage Work Item - needs-clarification/u);
    assert.match(body, /Labels applied: bug, needs-human/u);
    assert.match(body, /work_item=7 /u);
    assert.match(body, /next_action=hold-human/u);
    assert.match(body, /Needs a product decision on the retry limit\./u);
    assert.match(body, /Possible duplicate: #12/u);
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

const NOT_ADMITTED = "Not admitted for autonomous implementation";

for (const [
  name,
  data,
  env,
  outcome,
  nextAction,
  handoff,
  admitted,
  reason,
] of [
  [
    "an admitted item is implemented",
    { ...ROUTINE, conwip_eligible: true },
    {},
    "ready",
    "implement",
    "false",
    "true",
    "Labels applied: bug",
  ],
  [
    "a research label starts research",
    { ...ROUTINE, labels: ["needs-research"] },
    {},
    "ready",
    "research",
    "true",
    "false",
    "Labels applied: needs-research",
  ],
  [
    "an exploration label starts exploration",
    { ...ROUTINE, labels: ["needs-exploration"], conwip_eligible: true },
    {},
    "ready",
    "explore",
    "true",
    "true",
    "Labels applied: needs-exploration",
  ],
  [
    "retired needs-prototype label does not trigger an investigation handoff",
    { ...ROUTINE, labels: ["needs-prototype"] },
    {},
    "blocked",
    "hold-human",
    "false",
    "false",
    NOT_ADMITTED,
  ],
  [
    "several investigation labels start exploration",
    { ...ROUTINE, labels: ["needs-research", "needs-exploration"] },
    {},
    "ready",
    "explore",
    "true",
    "false",
    "Labels applied: needs-research, needs-exploration",
  ],
  [
    "a research label from an untrusted author starts nothing",
    { ...ROUTINE, labels: ["needs-research"] },
    { TRUSTED_ORG_AUTHOR: "false" },
    "blocked",
    "hold-human",
    "false",
    "false",
    NOT_ADMITTED,
  ],
  [
    "a research label with investigation off starts nothing",
    { ...ROUTINE, labels: ["needs-research"] },
    { INVESTIGATION_ENABLED: "false" },
    "blocked",
    "hold-human",
    "false",
    "false",
    NOT_ADMITTED,
  ],
  [
    "an escalated item with a research label starts research",
    { ...ROUTINE, labels: ["needs-research"], needs_human: true },
    {},
    "needs-clarification",
    "research",
    "true",
    "false",
    "Escalation: no reason given",
  ],
  [
    "an eligible item from an untrusted author is held",
    { ...ROUTINE, conwip_eligible: true },
    { TRUSTED_ORG_AUTHOR: "false" },
    "blocked",
    "hold-human",
    "false",
    "false",
    NOT_ADMITTED,
  ],
  [
    "an eligible item the admission check refused is held with its reason",
    { ...ROUTINE, conwip_eligible: true },
    {
      TRIAGE_ADMITTED: "false",
      TRIAGE_ADMISSION_REASON: "Missing non-empty Acceptance Criteria section",
    },
    "blocked",
    "hold-human",
    "false",
    "false",
    `${NOT_ADMITTED}: Missing non-empty Acceptance Criteria section`,
  ],
  [
    "an item that is not admitted is held",
    ROUTINE,
    {},
    "blocked",
    "hold-human",
    "false",
    "false",
    NOT_ADMITTED,
  ],
  [
    "an out-of-scope item is held with its reason",
    null,
    { SCOPE_EXCLUDED: "true", SCOPE_EXCLUSION_REASON: "SCOPE.md: no plugins" },
    "blocked",
    "hold-human",
    "false",
    "false",
    "Out of scope: SCOPE.md: no plugins",
  ],
  [
    "an out-of-scope item without a recorded reason is held",
    null,
    { SCOPE_EXCLUDED: "true" },
    "blocked",
    "hold-human",
    "false",
    "false",
    "Out of scope: matched repository out-of-scope memory",
  ],
  [
    "a feature waits for a person",
    null,
    { DETERMINISTIC_FEATURE: "true" },
    "needs-clarification",
    "hold-human",
    "false",
    "false",
    "Escalation: Feature issues require human design approval before autonomous work (deterministic pre-classification).",
  ],
] as const) {
  test(`${name}: ${outcome}, ${nextAction}`, async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "triage-round-trip-"));
    try {
      const {
        body,
        outputs,
        handoff: handoffInput,
      } = await applyAndRender(await loadOps(), dir, data, env);
      assert.equal(
        handoffInput?.nextAction ?? "",
        handoff === "true" ? nextAction : "",
        "handoff input",
      );
      assert.match(body, new RegExp(`Triage Work Item - ${outcome}\\b`, "u"));
      assert.match(body, new RegExp(`next_action=${nextAction}\\b`, "u"));
      assert.equal(outputs["investigation-chain-allowed"], handoff);
      assert.equal(outputs["work-admission-admitted"], admitted);
      assert.ok(body.split("\n").includes(`- ${reason}`), reason);
      assert.equal(
        body.includes(NOT_ADMITTED),
        reason.startsWith(NOT_ADMITTED),
        "hold reason",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("the admission check sees the issue author", async () => {
  for (const [association, state, admitted, login = "reporter", id = 99] of [
    ["MEMBER", "open", "true"],
    ["NONE", "open", "false"],
    ["COLLABORATOR", "open", "false"],
    [
      "CONTRIBUTOR",
      "open",
      "true",
      LISTED_PERSON.login,
      LISTED_PERSON.databaseId,
    ],
    [
      "CONTRIBUTOR",
      "open",
      "false",
      "melodic-automation-lanes[bot]",
      LANES_BOT.databaseId,
    ],
    ["MEMBER", "closed", "false"],
  ]) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "triage-round-trip-"));
    try {
      const github = fakeGithub([], []);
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
      assert.equal(
        res.outputs["triage-admitted"],
        admitted,
        `${login} ${association} ${state}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("the admission result reaches the workflow output callers read", () => {
  const action = parseWorkflow(
    readFileSync(
      path.join(
        import.meta.dirname,
        "..",
        "run-automation-script",
        "action.yml",
      ),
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
      {
        outputs?: Record<string, string>;
        steps?: { id?: string; env?: Record<string, string> }[];
      }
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
    workflow.jobs["apply-triage"]?.steps?.find((step) => step.id === "apply")
      ?.env?.TRIAGE_ADMITTED,
    `\${{ needs.resolve-config.outputs.triage-admitted }}`,
  );
  assert.equal(
    workflow.jobs["resolve-config"]?.outputs?.["triage-admission-reason"],
    `\${{ steps.admission.outputs.triage-admission-reason || '' }}`,
  );
  assert.equal(
    workflow.jobs["apply-triage"]?.steps?.find((step) => step.id === "apply")
      ?.env?.TRIAGE_ADMISSION_REASON,
    `\${{ needs.resolve-config.outputs.triage-admission-reason }}`,
  );
});

test("the agent's comment is shown as plain text and cannot close the details block", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "triage-round-trip-"));
  try {
    const comment =
      "</details>\n<img src=x onerror=alert(1)>\n```\n`code` &lt; <b>done</b>";
    const { body } = await applyAndRender(await loadOps(), dir, {
      ...ROUTINE,
      comment,
    });
    const lines = body.split("\n");
    const open = lines.indexOf("````text");
    assert.notEqual(open, -1, body);
    assert.deepEqual(lines.slice(open + 1, open + 5), comment.split("\n"));
    assert.deepEqual(lines.slice(open + 5), ["````", "", "</details>"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invisible characters cannot rebuild a fence that closes the agent's comment", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "triage-round-trip-"));
  try {
    const { body } = await applyAndRender(await loadOps(), dir, {
      ...ROUTINE,
      comment: "`\u200b`\u200b`\ufeff`\n</details><h1>x</h1>",
    });
    const lines = body.split("\n");
    const open = lines.indexOf("`````text");
    assert.notEqual(open, -1, body);
    assert.deepEqual(lines.slice(open + 1), [
      "````",
      "</details><h1>x</h1>",
      "`````",
      "",
      "</details>",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent text in the summary and reasons cannot open a fence or form an entity", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "triage-round-trip-"));
  try {
    const { body } = await applyAndRender(await loadOps(), dir, {
      ...ROUTINE,
      needs_human: true,
      escalation_reason: "```",
      triage_summary: "~~~\n`\u200b`\u200b`\n&commat;someone \\`x`",
      comment: "ok",
    });
    assert.ok(
      body.includes(
        "\n\\~\\~\\~\n\\`\\`\\`\n&amp;commat;someone \\\\\\`x\\`\n",
      ),
      body,
    );
    assert.ok(body.includes("\n- Escalation: \\`\\`\\`\n"), body);
    assert.deepEqual(
      body.split("\n").filter((line) => /^\s*(?:`{3,}|~{3,})/u.test(line)),
      ["```text", "```"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("secrets in the summary and reasons are redacted before escaping", async () => {
  for (const lineBreak of ["\r", "\n", "\r\n"]) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "triage-round-trip-"));
    try {
      const { body } = await applyAndRender(await loadOps(), dir, {
        ...ROUTINE,
        needs_human: true,
        escalation_reason: `Bearer${lineBreak}abc~def\u200bghijklmnopqrstu`,
        triage_summary: "see https://bot:p~ss@example.com/x",
      });
      const label = JSON.stringify(lineBreak);
      assert.doesNotMatch(body, /p\\?~ss|defghijklmnopqrstu/u, label);
      assert.match(body, /- Escalation: Bearer \[REDACTED\]/u, label);
      assert.match(body, /https:\/\/bot:\[REDACTED\]/u, label);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a comment ending in a token prefix keeps its closing fence", async () => {
  for (const comment of [
    "note x-access-token:",
    "note x-access-token:\\n",
    "note x-access-token: \\u0000\t",
    "note X-Access-Token:",
  ]) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "triage-round-trip-"));
    try {
      const { body } = await applyAndRender(await loadOps(), dir, {
        ...ROUTINE,
        comment,
      });
      const lines = body.split("\n");
      const open = lines.indexOf("```text");
      assert.deepEqual(
        lines.slice(open + 1),
        [
          `${comment.slice(0, "note x-access-token:".length)} [REDACTED]`,
          "```",
          "",
          "</details>",
        ],
        comment,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a comment of only invisible characters adds no details text", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "triage-round-trip-"));
  try {
    const { body } = await applyAndRender(await loadOps(), dir, {
      ...ROUTINE,
      comment: "\u200b\ufeff",
    });
    assert.doesNotMatch(body, /```/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent text in the summary and reasons cannot add HTML", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "triage-round-trip-"));
  try {
    const { body } = await applyAndRender(await loadOps(), dir, {
      ...ROUTINE,
      needs_human: true,
      escalation_reason: "</details><b>x</b>",
      triage_summary: "<img src=x> done",
    });
    assert.equal(body.match(/<\/details>/gu)?.length, 1);
    assert.doesNotMatch(body, /<img|<b>/u);
    assert.match(body, /Escalation: &lt;\/details&gt;&lt;b&gt;x&lt;\/b&gt;/u);
    assert.match(body, /&lt;img src=x&gt; done/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a trusted comment that holds the triage marker below its first line is not the last triage", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "triage-round-trip-"));
  try {
    const ops = await loadOps();
    const first = await stageAndDedup(ops, dir, []);
    const card = (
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
    const res = await stageAndDedup(ops, dir, [
      {
        id: 9,
        user: { type: "Bot", login: "github-actions[bot]" },
        body: `Echoed issue text:\n${card}`,
      },
    ]);
    assert.equal(res.outputs["already-triaged"], "false");
    assert.equal(res.outputs["existing-comment-id"], "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an investigation handoff carries the next action the apply step chose", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "triage-round-trip-"));
  try {
    for (const nextAction of ["research", "explore"]) {
      const outputFile = path.join(dir, `${nextAction}.json`);
      await executeCommandAsync({
        command: "build-triage-investigation-handoff",
        workspaceDir: dir,
        payload: {
          issueNumber: 7,
          commandLabel: "needs-research",
          nextAction,
          outputFile,
        },
      });
      assert.equal(
        JSON.parse(readFileSync(outputFile, "utf8")).nextAction,
        nextAction,
      );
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

test("admitted bug with investigation label defers agent-ready Work status", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "triage-field-defer-"));
  try {
    const ops = await loadOps();
    const triagePath = path.join(dir, "triage.json");
    writeFileSync(
      triagePath,
      JSON.stringify({
        issue_type: "Bug",
        needs_human: false,
        conwip_eligible: true,
        labels: ["needs-exploration"],
        priority: "P2",
      }),
    );
    const postedValues: unknown[] = [];
    const github = {
      paginate: async () => [{ name: "needs-exploration" }],
      rest: {
        issues: {
          addLabels: async () => ({}),
          update: async () => ({}),
        },
      },
      graphql: async () => ({
        repository: {
          issueFields: {
            nodes: [
              {
                fullDatabaseId: 101,
                name: "Work status",
                options: [{ name: "agent-ready" }, { name: "needs-triage" }],
              },
            ],
          },
        },
      }),
      request: async (
        _route: string,
        params: { issue_field_values: unknown[] },
      ) => {
        postedValues.push(...params.issue_field_values);
        return {};
      },
    };
    const outputs: Record<string, string> = {};
    assert.ok(ops.applyWorkTriage);
    await ops.applyWorkTriage({
      github,
      context: { repo: { owner: "melodic-software", repo: "test" } },
      core: {
        warning: () => {},
        setOutput: (k: string, v: string) => {
          outputs[k] = String(v);
        },
      },
      env: {
        ENABLED: "true",
        ISSUE_NUMBER: "42",
        OUTPUT_DIR: dir,
        ARTIFACT_NAME: "triage.json",
        TRUSTED_ORG_AUTHOR: "true",
        TRIAGE_ADMITTED: "true",
        INVESTIGATION_ENABLED: "true",
        ALLOWED_LABELS: "needs-exploration,needs-research",
        COMMENT_PAYLOAD: path.join(dir, "comment.json"),
        SUMMARY_PAYLOAD: path.join(dir, "summary.json"),
      },
    });
    assert.equal(outputs["investigation-command"], "needs-exploration");
    assert.deepEqual(postedValues, [{ field_id: 101, value: "needs-triage" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("org issue field write failure propagates before triage marks complete", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "triage-field-err-"));
  try {
    const ops = await loadOps();
    const triagePath = path.join(dir, "triage.json");
    writeFileSync(
      triagePath,
      JSON.stringify({
        issue_type: "Bug",
        needs_human: false,
        conwip_eligible: true,
        labels: [],
      }),
    );
    const github = {
      paginate: async () => [],
      rest: {
        issues: { addLabels: async () => ({}), update: async () => ({}) },
      },
      graphql: async () => {
        throw new Error("simulated GraphQL outage");
      },
      request: async () => ({}),
    };
    assert.ok(ops.applyWorkTriage);
    await assert.rejects(
      ops.applyWorkTriage({
        github,
        context: { repo: { owner: "melodic-software", repo: "test" } },
        core: { warning: () => {}, setOutput: () => {} },
        env: {
          ENABLED: "true",
          ISSUE_NUMBER: "43",
          OUTPUT_DIR: dir,
          ARTIFACT_NAME: "triage.json",
          TRUSTED_ORG_AUTHOR: "true",
          TRIAGE_ADMITTED: "true",
          ALLOWED_LABELS: "",
          SUMMARY_PAYLOAD: path.join(dir, "summary.json"),
        },
      }),
      /simulated GraphQL outage/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
