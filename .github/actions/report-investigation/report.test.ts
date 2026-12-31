import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { type InvestigationInput, writeInput } from "../prepare-investigation/prepare.ts";
import { postReport } from "./post.mjs";
import { readOutcome, renderComment, renderEvidence } from "./render.ts";

const root = mkdtempSync(path.join(tmpdir(), "report-investigation-"));
after(() => rmSync(root, { recursive: true, force: true }));

const input: InvestigationInput = {
  repository: "owner/name",
  commit: "a".repeat(40),
  issue: { body: "", labels: [], issue_type: "" },
  questions: { q1: "Why does it fail?", q2: "Which color?" },
  activities: [],
  sources: [],
  limits: { turns: 1, minutes: 1 },
};
const inputDir = path.join(root, "input");
writeInput(inputDir, input);

const answered = {
  result: "answered",
  reason: "Seen in the code",
  answer: "The base is `HEAD`. Ask @someone.",
  evidence: [
    { kind: "code", path: "src/a b.ts", line: 7, shows: "The fallback" },
    { kind: "command", command: "npm test", output: "```\n@types/node", shows: "It fails" },
    { kind: "source", url: "https://example.com/x", date: "2026-01-02", shows: "The rule" },
    { kind: "code", path: "b.ts", line: 1, shows: "The caller" },
  ],
  needs_person: null,
};
const blocked = {
  result: "blocked",
  reason: "A matter of taste",
  answer: "",
  evidence: [],
  needs_person: "Red or blue?",
};

let files = 0;
function outcomeOf(
  text: string | undefined,
  other: { agentResult?: string; notStarted?: string } = {},
) {
  files += 1;
  const resultFile = path.join(root, `result-${files}.json`);
  if (text !== undefined) writeFileSync(resultFile, text);
  return readOutcome({ notStarted: "", agentResult: "success", inputDir, resultFile, ...other });
}

test("a valid result becomes a comment that answers each question", () => {
  const outcome = outcomeOf(JSON.stringify({ q1: answered, q2: blocked }));
  assert.equal(outcome.reason, "");
  assert.ok("answers" in outcome);
  const comment = renderComment(outcome.answers, input);
  assert.match(comment, /1 of 2 questions answered/u);
  assert.match(comment, /#### Why does it fail\?/u);
  assert.match(comment, /\*\*Blocked\.\*\*/u);
  assert.match(comment, /Needs a person:\*\* Red or blue\?/u);
  assert.ok(comment.includes(`owner/name/blob/${input.commit}/src/a%20b.ts#L7`));
  assert.match(comment, /1 more in the artifact/u);
  assert.doesNotMatch(comment, /@someone/u);
  const evidence = renderEvidence(outcome.answers, input);
  assert.match(evidence, /\n`{4}text\n`{3}\n@types\/node\n`{4}\n/u);
  assert.match(evidence, /The caller/u);
});

const { needs_person: _, ...incomplete } = answered;
const NOT_PUBLISHED: readonly [string, ReturnType<typeof outcomeOf>, RegExp][] = [
  ["a result without one of the questions", outcomeOf(JSON.stringify({ q1: answered })), /q2/u],
  [
    "an answer without evidence",
    outcomeOf(JSON.stringify({ q1: { ...answered, evidence: [] }, q2: blocked })),
    /q1\/evidence/u,
  ],
  [
    "an answer that does not say if it needs a person",
    outcomeOf(JSON.stringify({ q1: incomplete, q2: blocked })),
    /needs_person/u,
  ],
  ["a result that is not JSON", outcomeOf("Done."), /not JSON/u],
  ["a missing result", outcomeOf(undefined), /did not start/u],
  [
    "a result of an agent job that failed",
    outcomeOf(JSON.stringify({ q1: answered, q2: blocked }), { agentResult: "failure" }),
    /did not start/u,
  ],
  [
    "a run that prepare did not start",
    outcomeOf(undefined, { agentResult: "skipped", notStarted: "Nothing to do." }),
    /Nothing to do/u,
  ],
];
for (const [name, outcome, reason] of NOT_PUBLISHED) {
  test(`${name} is a failed run`, () => {
    assert.match(outcome.reason, reason);
    assert.ok(!("answers" in outcome));
  });
}

async function post(env: Record<string, string>) {
  const calls: Record<string, unknown> = {};
  const record = (name: string) => async (params: unknown) => {
    calls[name] = params;
  };
  const missingLabel = async () => {
    throw Object.assign(new Error("Label does not exist"), { status: 404 });
  };
  const commentFile = path.join(root, "comment.md");
  writeFileSync(commentFile, "The answers");
  await postReport({
    github: {
      rest: {
        issues: {
          createComment: record("comment"),
          addAssignees: record("assign"),
          removeLabel: missingLabel,
        },
      },
    },
    context: {
      actor: "asker",
      runId: 5,
      serverUrl: "https://github.com",
      repo: { owner: "owner", repo: "name" },
    },
    core: {
      setFailed: (reason: string) => {
        calls.failed = reason;
      },
    },
    env: { ISSUE_NUMBER: "3", COMMENT_FILE: commentFile, ...env },
  });
  return { ...calls, body: (calls.comment as { body: string }).body };
}

test("published answers pass, and assign a person only when one is needed", async () => {
  const plain = await post({ IS_PUBLISHED: "true", NEEDS_PERSON: "false" });
  assert.equal(plain.body, "The answers");
  assert.ok(!("assign" in plain) && !("failed" in plain));
  const asking = await post({ IS_PUBLISHED: "true", NEEDS_PERSON: "true" });
  assert.deepEqual((asking as { assign?: unknown }).assign, {
    owner: "owner",
    repo: "name",
    issue_number: 3,
    assignees: ["asker"],
  });
});

test("a run without published answers says why on the issue, and fails", async () => {
  const notStarted = await post({ REASON: "Nothing to do.", NEEDS_PERSON: "false" });
  assert.match(
    notStarted.body,
    /Investigation failed\n\nNothing to do\.[\s\S]*\/actions\/runs\/5/u,
  );
  assert.ok("failed" in notStarted);
  const secretFound = await post({ REASON: "", IS_PUBLISHED: "", NEEDS_PERSON: "true" });
  assert.match(secretFound.body, /secret scan/u);
  assert.doesNotMatch(secretFound.body, /The answers\n?$/u);
  assert.ok("failed" in secretFound && !("assign" in secretFound));
});
