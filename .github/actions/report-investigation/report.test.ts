import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import expressions from "../../scripts/actions-expression.cjs";
import workflowYaml from "../../scripts/workflow-yaml.cjs";
import { type InvestigationInput, writeInput } from "../build-investigation-input/prepare.ts";
import { postReport } from "./post.mjs";
import { hideHomeFolders, readOutcome, renderComment, renderEvidence } from "./render.ts";

const { evaluate, evaluateTemplate } = expressions;

const root = mkdtempSync(path.join(tmpdir(), "report-investigation-"));
after(() => rmSync(root, { recursive: true, force: true }));

const input: InvestigationInput = {
  repository: "owner/name",
  commit: "a".repeat(40),
  issue: { body: "", labels: [], issue_type: "" },
  questions: { q1: "Why does it fail?", q2: "Which color?" },
  activities: [],
  sources: [],
  model: "opus",
  effort: "high",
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
    { kind: "file", name: "base.test.ts", content: "test('base')", shows: "The failing test" },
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
  const comment = renderComment(outcome.answers, input, "evidence.md");
  assert.match(comment, /1 of 2 questions answered/u);
  assert.match(comment, /#### Why does it fail\?/u);
  assert.match(comment, /\*\*Blocked\.\*\*/u);
  assert.match(comment, /\*\*Evidence:\*\* none/u);
  assert.match(comment, /Needs a person:\*\* Red or blue\?/u);
  assert.ok(comment.includes(`owner/name/blob/${input.commit}/src/a%20b.ts#L7`));
  assert.match(comment, /1 more in the artifact/u);
  assert.doesNotMatch(comment, /@someone/u);
  const evidence = renderEvidence(outcome.answers, input);
  assert.match(evidence, /\n`{4}text\n`{3}\n@types\/node\n`{4}\n/u);
  assert.match(evidence, /The failing test\n\n`{3}text\ntest\('base'\)\n/u);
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
    "an inconclusive question without evidence",
    outcomeOf(
      JSON.stringify({ q1: { ...answered, result: "inconclusive", evidence: [] }, q2: blocked }),
    ),
    /q1\/evidence/u,
  ],
  [
    "an empty question for a person",
    outcomeOf(JSON.stringify({ q1: answered, q2: { ...blocked, needs_person: "" } })),
    /needs_person/u,
  ],
  [
    "an answer that does not say if it needs a person",
    outcomeOf(JSON.stringify({ q1: incomplete, q2: blocked })),
    /needs_person/u,
  ],
  ["a result that is not JSON", outcomeOf("Done."), /not JSON/u],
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
  const missingLabel = async (params: unknown) => {
    calls.unlabel = params;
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
  assert.deepEqual(Object.keys(plain), ["unlabel", "comment", "body"]);
  assert.equal((plain as { unlabel?: { name: string } }).unlabel?.name, "run:investigate");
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
  const stopped = await post({ REASON: "", SCAN_OUTCOME: "skipped", NEEDS_PERSON: "true" });
  assert.match(stopped.body, /re-run the failed jobs/u);
  const secretFound = await post({ REASON: "", SCAN_OUTCOME: "failure", NEEDS_PERSON: "true" });
  assert.match(secretFound.body, /secret scan[\s\S]*Start a new run/u);
  assert.doesNotMatch(secretFound.body, /The answers\n?$/u);
  assert.ok("failed" in secretFound && !("assign" in secretFound));
});

test("a personal home folder is hidden, and other text stays as it is", () => {
  const inFolder = (person: string) => [
    `at /home/${person}/x`,
    `file:///Users/${person}/x`,
    `(/mnt/c/Users/${person}/x)`,
    `C:\\Users\\${person}\\x`,
    `"C:\\\\Users\\\\${person}\\\\x"`,
  ];
  for (const person of ["jsmith", "Jane Smith"]) {
    assert.deepEqual(inFolder(person).map(hideHomeFolders), inFolder("[user]"));
  }
  const link = "[src/home/index.ts](https://github.com/owner/name/blob/abc/home/page.ts#L1)";
  assert.equal(hideHomeFolders(link), link);
});

const PERSON = "jsmith";

function render(answers: object, env: Record<string, string> = {}) {
  const directory = mkdtempSync(path.join(root, "render-"));
  const file = (name: string) => path.join(directory, name);
  writeFileSync(file("result.json"), JSON.stringify(answers));
  const { status, stderr } = spawnSync(
    process.execPath,
    [path.join(import.meta.dirname, "render.ts")],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        IS_STARTED: "true",
        AGENT_RESULT: "success",
        INPUT_DIR: inputDir,
        RESULT_FILE: file("result.json"),
        OUTPUT_DIR: file("report"),
        GITHUB_RUN_ID: "5",
        GITHUB_OUTPUT: file("output"),
        ...env,
      },
    },
  );
  assert.equal(status, 0, stderr);
  return {
    output: readFileSync(file("output"), "utf8"),
    files: (existsSync(file("report")) ? readdirSync(file("report")) : []).map((name) => [
      name,
      readFileSync(path.join(file("report"), name), "utf8"),
    ]),
  };
}

test("both texts are written without home folders, and the need for a person is passed on", () => {
  const text = `at /home/${PERSON}/x`;
  const seen = { kind: "command", command: "npm test", output: text, shows: "It" };
  const withPath = { ...answered, answer: text, evidence: [seen] };
  const { output, files } = render({ q1: withPath, q2: blocked });
  assert.match(output, /^needs-person=true$/mu);
  assert.match(output, /^evidence-name=investigation-evidence-5\.md$/mu);
  assert.deepEqual(
    files.map(([name]) => name),
    ["comment.md", "investigation-evidence-5.md"],
  );
  for (const [, written] of files) assert.match(written ?? "", /\/home\/\[user\]\/x/u);
  assert.match(render({ q1: withPath, q2: answered }).output, /^needs-person=false$/mu);
});

test("a run that prepare did not finish writes no answers, even if a result exists", () => {
  const { output, files } = render({ q1: answered, q2: blocked }, { IS_STARTED: "" });
  assert.match(output, /^reason=The job `Prepare`/mu);
  assert.deepEqual(files, []);
});

test("nothing is published before the secret scan has passed", () => {
  const { steps } = workflowYaml.parseWorkflow(
    readFileSync(path.join(import.meta.dirname, "action.yml"), "utf8"),
  ).runs;
  const find = (id: string) => steps.findIndex((step: { id?: string }) => step.id === id);
  const [scan, evidence, post] = [steps[find("scan")], steps[find("evidence")], steps.at(-1)];
  assert.ok(find("render") < find("scan") && find("scan") < find("evidence"));
  assert.match(scan.run, /scan-staged-files\.mjs"$/u);
  assert.equal(scan.if, evidence.if);
  assert.ok(!("continue-on-error" in scan));
  const rendered = (reason: string) => ({ steps: { render: { outputs: { reason } } } });
  assert.ok(evaluate(scan.if, rendered("")) && !evaluate(scan.if, rendered("No result")));
  const isPublished = (published: string) =>
    evaluateTemplate(post.env.IS_PUBLISHED, { steps: { evidence: { outputs: { published } } } });
  assert.deepEqual(["true", ""].map(isPublished), ["true", ""]);
});
