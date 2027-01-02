import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test, { after, before } from "node:test";
import { promisify } from "node:util";

import { LANES } from "./lanes.mjs";

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const NOT_COPIED = [".git", ".work", "node_modules"].map((name) => path.join(ROOT, name));
const REVIEW = "packages/automation-core/src/capabilities/pull-request-review";
const LANE_SETTINGS = "evals/pr-review/live/lanes.mjs";
const BROKEN = '\nthrow new Error("broken");\n';

const ANSWERS = {
  "/repos/o/r/pulls/7": { state: "open", draft: false, labels: [] },
  "/repos/o/r/actions/workflows/maintenance-run-review-evals.yml/runs": { workflow_runs: [] },
};
const github = http.createServer(({ url }, response) => {
  const answer = ANSWERS[url.split("?")[0]];
  response.writeHead(answer ? 200 : 404).end(JSON.stringify(answer ?? {}));
});

let repository;
let baseCommit;

function git(...args) {
  const settings = ["user.name=t", "user.email=t@example.com", "commit.gpgsign=false"];
  const options = [...settings, "core.hooksPath=/dev/null"].flatMap((item) => ["-c", item]);
  return execFileSync("git", ["-C", repository, ...options, ...args], { encoding: "utf8" }).trim();
}

function commitAll() {
  git("add", "--all");
  git("commit", "--quiet", "--message", "change");
  return git("rev-parse", "HEAD");
}

before(async () => {
  github.listen(0, "127.0.0.1");
  await once(github, "listening");
  repository = fs.mkdtempSync(path.join(os.tmpdir(), "live-start-test-"));
  fs.cpSync(ROOT, repository, {
    recursive: true,
    filter: (source) => !NOT_COPIED.includes(source),
  });
  git("init", "--quiet");
  fs.writeFileSync(path.join(repository, ".git/info/exclude"), "/node_modules\n");
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(repository, "node_modules"));
  baseCommit = commitAll();
});

after(() => {
  github.close();
  fs.rmSync(repository, { recursive: true, force: true });
});

function edit([name, from, to]) {
  const file = path.join(repository, name);
  const text = fs.readFileSync(file, "utf8");
  assert.ok(text.includes(from), `${name} has no ${from}`);
  fs.writeFileSync(
    file,
    text.replace(from, () => to),
  );
}

async function planPullRequest(changes, { base = baseCommit, env = {} } = {}) {
  git("reset", "--quiet", "--hard", base);
  changes.forEach(edit);
  commitAll();
  const plan = ["evals/pr-review/live/plan.mjs"];
  const { stdout: log } = await promisify(execFile)(process.execPath, plan, {
    cwd: repository,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      EVALS_DISABLED: "false",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REPOSITORY: "o/r",
      GITHUB_API_URL: `http://127.0.0.1:${github.address().port}`,
      HEAD_REPOSITORY: "o/r",
      PULL_NUMBER: "7",
      GITHUB_OUTPUT: path.join(repository, ".git/github-output"),
      ...env,
    },
  });
  const [, lanes] = /^Live review eval lanes: (.*)$/mu.exec(log);
  return { lanes: JSON.parse(lanes).map(({ lane }) => lane), log };
}

for (const [name, expected, ...changes] of [
  [
    "only case files, a baseline and docs change",
    [],
    ["evals/pr-review/live/cases/code-review/positives.json", '"pr": 44,', '"pr": 45,'],
    ["evals/pr-review/baseline/code-review.json", '"reps": 3', '"reps": 2'],
    ["evals/pr-review/README.md", "# PR Review Evals", "# Evals"],
  ],
  ["a schema only gets another layout", [], [`${REVIEW}/code-review.schema.json`, "{\n", "{\n\n"]],
  [
    "a prompt changes",
    ["code-review"],
    [`${REVIEW}/code-review.md`, "test value; omit", "test value; always omit"],
  ],
  [
    "a schema changes",
    ["security-review"],
    [
      `${REVIEW}/security-review.schema.json`,
      '  "required": [',
      '  "minProperties": 1,\n  "required": [',
    ],
  ],
  [
    "the code that builds the prompts changes",
    LANES,
    [
      ".github/scripts/stage-review-prompts.mjs",
      "text: composePrompt(base,",
      'text: "Be brief. " + composePrompt(base,',
    ],
  ],
  [
    "the flags of the reviewer change",
    LANES,
    [
      "packages/automation-core/src/shared/agent-execution/harnesses/claude-code/driver.ts",
      '"--strict-mcp-config",',
      '"--strict-mcp-config", "--debug",',
    ],
  ],
  [
    "the turns of a lane in one repository change",
    ["security-review"],
    [LANE_SETTINGS, '"security-review": 50', '"security-review": 51'],
  ],
  [
    "the frontier level names another model",
    ["code-review", "security-review"],
    [
      ".github/actions/run-automation-core/levels.json",
      '"frontier": "best"',
      '"frontier": "other"',
    ],
  ],
  [
    "the balanced level names another model",
    ["merge-risk-classifier"],
    [
      ".github/actions/run-automation-core/levels.json",
      '"balanced": "sonnet"',
      '"balanced": "other"',
    ],
  ],
]) {
  test(`when ${name}, a pull request starts ${expected.join(", ") || "no lane"}`, async () => {
    const { lanes } = await planPullRequest(changes);
    assert.deepEqual(lanes, [...expected]);
  });
}

test("a base whose start cannot be read starts the lanes and says why", async () => {
  git("reset", "--quiet", "--hard", baseCommit);
  fs.appendFileSync(path.join(repository, LANE_SETTINGS), BROKEN);
  const { lanes, log } = await planPullRequest([[LANE_SETTINGS, BROKEN, ""]], {
    base: commitAll(),
  });
  assert.deepEqual(lanes, [...LANES]);
  assert.match(log, /^code-review: its start at the base cannot be read, so it runs: "broken"$/mu);
});

for (const [name, env] of [
  ["the evals are switched off", { EVALS_DISABLED: "true" }],
  ["it comes from a fork", { HEAD_REPOSITORY: "fork/r" }],
]) {
  test(`when ${name}, a pull request whose reviewer cannot start fails nothing`, async () => {
    const start = "const ADAPTER_CLI =";
    const change = ["evals/pr-review/live/invoke.mjs", start, `${BROKEN}${start}`];
    const { lanes } = await planPullRequest([change], { env });
    assert.deepEqual(lanes, []);
  });
}
