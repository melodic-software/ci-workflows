import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test, { after } from "node:test";

import { renderActionRequiredComment } from "#automation-core";
import { TEXT_RULES } from "#automation-core/text-rules/fixture";

import { apply, makeRoot, ops, PERSON, type Scenario } from "./triage-apply-fixture.ts";

const root = makeRoot();
after(() => rmSync(root, { recursive: true, force: true }));
const run = (scenario?: Scenario) => apply(root, scenario);

const QUESTION = { text: "Which limit applies?", recommended_answer: "Three tries" };
const PINNED = renderActionRequiredComment({
  login: PERSON,
  items: [{ kind: "decision", text: "Which limit?", recommended: "Three" }],
  rules: TEXT_RULES.actionRequired,
});
const ASKED = ["type", "status", "comment", "pin", "assign"];
const COMMENT_STEPS = new Set(["comment", "edit", "pin", "assign"]);

const requestsOf = (comment: string) =>
  comment.split("\n").filter((line) => line.startsWith("- [ ] "));

test("a ready issue gets its native values and no comment", async () => {
  const { writes, error } = await run({ data: { labels: ["needs-unknown"] } });
  assert.equal(error, undefined);
  assert.deepEqual(writes, [
    ["type", "Bug"],
    ["status", "Todo"],
    ["fields", 2],
  ]);
});

for (const [name, scenario, requests] of [
  [
    "the agent has a question",
    { data: { question: QUESTION } },
    ["**Decision:** Which limit applies? Recommended: Three tries."],
  ],
  [
    "acceptance criteria are missing",
    { env: { TRIAGE_ADMITTED: "false", TRIAGE_ADMISSION_REASON: "Missing Acceptance Criteria" } },
    ["**Manual step:** Add to the issue: Missing Acceptance Criteria."],
  ],
  [
    "criteria are missing and the agent has a question",
    {
      data: { question: QUESTION },
      env: { TRIAGE_ADMITTED: "false", TRIAGE_ADMISSION_REASON: "Missing Acceptance Criteria" },
    },
    [
      "**Manual step:** Add to the issue: Missing Acceptance Criteria.",
      "**Decision:** Which limit applies? Recommended: Three tries.",
    ],
  ],
  [
    "a feature lacks acceptance criteria",
    {
      env: {
        DETERMINISTIC_FEATURE: "true",
        TRIAGE_ADMITTED: "false",
        TRIAGE_ADMISSION_REASON: "Missing Acceptance Criteria",
      },
    },
    ["**Manual step:** Add to the issue: Missing Acceptance Criteria."],
  ],
  [
    "the author is not trusted",
    { env: { TRUSTED_ORG_AUTHOR: "false" } },
    [
      "**Decision:** Does this issue go ahead? Its author is not a member of this organization. Recommended: If it fits, add the label run:implement; otherwise close it.",
    ],
  ],
  [
    "the agent does not call the issue ready",
    { data: { conwip_eligible: false } },
    [
      "**Manual step:** Add what makes this narrow, with unambiguous acceptance criteria, or add the label run:implement to order it.",
    ],
  ],
  [
    "the issue is out of scope",
    { env: { SCOPE_EXCLUDED: "true", SCOPE_EXCLUSION_REASON: "SCOPE.md: no plugins" } },
    [
      "**Decision:** Close this issue? It is out of scope: SCOPE.md: no plugins. Recommended: Close it as not planned.",
    ],
  ],
] as const satisfies readonly (readonly [string, Scenario, readonly string[]])[]) {
  test(`${name}: Draft, then a pinned comment, then the assignment`, async () => {
    const { steps, named, comment, error } = await run(scenario);
    assert.equal(error, undefined);
    assert.deepEqual(
      steps.filter((step) => step !== "fields"),
      ASKED,
    );
    assert.deepEqual(named("status"), ["Draft"]);
    assert.deepEqual(named("pin"), [900]);
    assert.deepEqual(named("assign"), [[PERSON]]);
    assert.ok(comment.includes("## Action required\n"), comment);
    assert.deepEqual(
      requestsOf(comment),
      requests.map((request) => `- [ ] @${PERSON} ${request}`),
    );
    assert.doesNotMatch(comment, /Priority|Size|Type:|Labels|duplicate|A bug\./iu);
  });
}

test("a question is asked while an investigation starts", async () => {
  const { steps, outputs } = await run({
    data: { labels: ["needs-research"], question: QUESTION },
  });
  assert.deepEqual(steps, ["labels", ...ASKED, "fields"]);
  assert.equal(outputs["investigation-chain-allowed"], "true");
});

for (const [name, scenario] of [
  ["a feature that the rule found", { env: { DETERMINISTIC_FEATURE: "true" } }],
  ["a feature that the agent found", { data: { issue_type: "Feature", conwip_eligible: false } }],
  ["an investigation starts next", { data: { labels: ["needs-research"] } }],
  ["a closed issue", { state: "closed", data: { question: QUESTION } }],
  ["a held issue", { env: { HELD: "true", TRIAGE_ADMITTED: "false" } }],
] as const satisfies readonly (readonly [string, Scenario])[]) {
  test(`${name}: no comment, no status and nobody`, async () => {
    const { steps, error } = await run(scenario);
    assert.equal(error, undefined);
    assert.deepEqual(
      steps.filter((step) => COMMENT_STEPS.has(step) || step === "status"),
      [],
    );
  });
}

test("a question that is still open updates the pinned comment", async () => {
  const { steps, named } = await run({
    pinned: PINNED,
    status: "Draft",
    data: { question: QUESTION },
  });
  assert.deepEqual(steps, ["type", "status", "edit", "assign", "fields"]);
  assert.match(JSON.stringify(named("edit")), /^\[\[501,.*Which limit applies\?/u);
});

for (const [name, data, status] of [
  ["a ready issue", {}, "Todo"],
  ["a feature", { issue_type: "Feature", conwip_eligible: false }, "Backlog"],
] as const) {
  test(`the answer is there for ${name}: nobody is assigned, and the comment is unpinned`, async () => {
    const { writes } = await run({
      pinned: PINNED,
      status: "Draft",
      data,
      assignees: [PERSON, "another"],
    });
    assert.deepEqual(writes.slice(1, 4), [
      ["unassign", [PERSON]],
      ["status", status],
      ["unpin", 501],
    ]);
  });
}

for (const [name, scenario] of [
  ["a person pinned another comment of ours", { pinned: "<!-- automation-research -->\nReport" }],
  ["the pinned comment is from a stranger", { pinned: PINNED, pinnedBy: "stranger" }],
] as const) {
  test(`${name}: it stays pinned`, async () => {
    const { steps } = await run(scenario);
    assert.deepEqual(steps, ["type", "status", "fields"]);
  });
}

for (const status of ["Draft", "Todo", "In progress", "In review"]) {
  test(`a ready issue in ${status} that nobody was asked about keeps its status`, async () => {
    assert.deepEqual((await run({ status })).named("status"), []);
  });
}

const DUPLICATE = { number: 12, confidence: "high", reason: "Both describe the retry loop." };

test("a certain duplicate is closed with the native reason and link, and nothing else happens", async () => {
  const { writes, outputs, error } = await run({
    data: { duplicate: DUPLICATE, question: QUESTION, labels: ["needs-research"] },
  });
  assert.equal(error, undefined);
  assert.deepEqual(writes, [
    [
      "close",
      {
        issueId: "I_7",
        duplicateIssueId: "I_12",
        isSuggestion: false,
        confidence: "HIGH",
        rationale: "Both describe the retry loop.",
      },
    ],
  ]);
  assert.equal(outputs["work-admission-admitted"], "false");
  assert.equal(outputs["needs-human"], "false");
  assert.equal(outputs["investigation-chain-allowed"], "false");
});

test("a certain duplicate ends the open question", async () => {
  const { steps } = await run({
    data: { duplicate: DUPLICATE },
    pinned: PINNED,
    status: "Draft",
    assignees: [PERSON],
  });
  assert.deepEqual(steps, ["close", "unassign", "unpin"]);
});

for (const [name, scenario, confidence] of [
  ["an uncertain duplicate", { data: { duplicate: { ...DUPLICATE, confidence: "low" } } }, "LOW"],
  ["a duplicate that a person reopened", { data: { duplicate: DUPLICATE }, reopened: 1 }, "MEDIUM"],
  ["a held duplicate", { data: { duplicate: DUPLICATE }, env: { HELD: "true" } }, "MEDIUM"],
] as const) {
  test(`${name} is suggested for a person to confirm, and triage goes on without a comment`, async () => {
    const { steps, named, error } = await run(scenario);
    assert.equal(error, undefined);
    assert.deepEqual(steps.slice(0, 2), ["close", "type"]);
    const [close] = named("close") as { isSuggestion: boolean; confidence: string }[];
    assert.equal(close?.isSuggestion, true);
    assert.equal(close?.confidence, confidence);
    assert.ok(!steps.some((step) => COMMENT_STEPS.has(step)));
  });
}

test("an issue cannot be a duplicate of itself", async () => {
  const { steps, error } = await run({ data: { duplicate: { ...DUPLICATE, number: 7 } } });
  assert.match(error?.message ?? "", /#7 .*itself/u);
  assert.deepEqual(steps, []);
});

const ASK = { data: { question: QUESTION } };
const ANSWERED = { pinned: PINNED, status: "Draft", assignees: [PERSON] };
const CERTAIN = { data: { duplicate: DUPLICATE } };
for (const [refuse, scenario, last] of [
  ["type", {}, "type"],
  ["status", {}, "status"],
  ["status", ASK, "status"],
  ["comment", ASK, "comment"],
  ["pin", ASK, "delete"],
  ["assign", ASK, "assign"],
  ["unassign", ANSWERED, "unassign"],
  ["unpin", ANSWERED, "unpin"],
  ["fields", {}, "fields"],
  ["close", CERTAIN, "close"],
] as const satisfies readonly (readonly [string, Scenario, string])[]) {
  test(`GitHub refuses the step ${refuse} (${Object.keys(scenario).join()}): the run fails and writes no other text`, async () => {
    const { steps, error, outputs } = await run({ ...scenario, refuse });
    assert.ok(error instanceof Error);
    assert.equal(steps.at(-1), last);
    assert.equal(steps.filter((step) => step === "comment").length > 1, false);
    assert.equal(outputs["triage-applied"], undefined);
  });
}

for (const [ignore, scenario] of [
  ["type", {}],
  ["status", ASK],
  ["assign", ASK],
  ["unassign", ANSWERED],
  ["close", CERTAIN],
] as const satisfies readonly (readonly [string, Scenario])[]) {
  test(`GitHub answers the step ${ignore} without doing it: the run fails`, async () => {
    const { steps, error } = await run({ ...scenario, ignore });
    assert.match(error?.message ?? "", /#7/u);
    assert.equal(steps.at(-1), ignore);
  });
}

test("triage never adds run:implement or a label for a duplicate", async () => {
  const { named } = await run({ data: { labels: ["run:implement", "duplicate"] } });
  assert.deepEqual(named("labels"), []);
});

function plan(env: Record<string, string>) {
  const outputs: Record<string, string> = {};
  ops.planWorkTriage({
    core: { notice() {}, setOutput: (name: string, value: string) => (outputs[name] = value) },
    env: { ENABLED: "true", ALREADY_TRIAGED: "true", ...env },
  });
  return outputs;
}

test("a reopened, unchanged issue that was ready gets Todo again without an agent", async () => {
  const reopened = { RESTORE_TODO: "true", EVENT_ACTION: "reopened", TRIAGE_ADMITTED: "true" };
  assert.deepEqual(plan(reopened), {
    "run-apply": "true",
    "run-agent": "false",
    "restore-todo": "true",
  });
  assert.equal(plan({ ...reopened, EVENT_ACTION: "labeled" })["run-apply"], "false");
  assert.equal(plan({ ...reopened, TRIAGE_ADMITTED: "false" })["run-apply"], "false");

  const env = { ALREADY_TRIAGED: "true", RESTORE_TODO: "true" };
  assert.deepEqual((await run({ env })).writes, [["status", "Todo"]]);
  const { error } = await run({ env, ignore: "status" });
  assert.match(error?.message ?? "", /Fix: run this job again/u);
});
