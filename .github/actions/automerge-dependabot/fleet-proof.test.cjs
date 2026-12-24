"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const zlib = require("node:zlib");

const { DEPENDABOT_ID } = require("./gate.cjs");
const {
  HEAD,
  REPOSITORY,
  WORKFLOW_FILE,
  commitMessage,
  pull,
  run,
  sessionPull,
} = require("./fleet-fixtures.cjs");
const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");

const RUN_ID = 100;
const MAIN_SHA = "c".repeat(40);
const SHARED = "melodic-software/ci-workflows/.github/workflows";
const VERDICT = "Review Pull Request / Publish Pipeline Verdict";
const PERSON = { id: 501, type: "User" };
const MERGED = [["mergePullRequest", "PR_7", HEAD]];

function storedZip(name, text) {
  const data = Buffer.from(text);
  const fields = Buffer.alloc(26);
  fields.writeUInt16LE(20, 0);
  fields.writeUInt32LE(zlib.crc32(data), 10);
  fields.writeUInt32LE(data.length, 14);
  fields.writeUInt32LE(data.length, 18);
  fields.writeUInt16LE(name.length, 22);
  const local = Buffer.concat([Buffer.from("PK\x03\x04"), fields, Buffer.from(name), data]);
  const central = Buffer.concat([
    Buffer.from("PK\x01\x02"),
    Buffer.from([20, 0]),
    fields,
    Buffer.alloc(14),
    Buffer.from(name),
  ]);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(1, 4);
  end.writeUInt16LE(1, 6);
  end.writeUInt32LE(central.length, 8);
  end.writeUInt32LE(local.length, 12);
  return Buffer.concat([local, central, Buffer.from("PK\x05\x06"), end]);
}

const passed = {
  verdict: "pass",
  provenance: "",
  findings_count: 0,
  partitions: [{ verdict: "pass", provenance: "primary" }],
};
const reviewFile = (overrides = {}) =>
  JSON.stringify({
    schema_version: 2,
    repository: REPOSITORY,
    pr_number: 7,
    run_id: RUN_ID,
    run_attempt: 1,
    base_ref: "main",
    head_sha: HEAD,
    unseen_files: [],
    code_review: passed,
    security_review: passed,
    ...overrides,
  });
const reviewRun = (overrides = {}) => ({
  id: RUN_ID,
  run_attempt: 1,
  path: ".github/workflows/on-pull-request-review.yml",
  event: "pull_request",
  head_sha: HEAD,
  head_branch: "feat/x",
  head_repository: { full_name: REPOSITORY },
  status: "completed",
  conclusion: "success",
  check_suite_id: 200,
  referenced_workflows: ["review-pull-request", "verify-trigger"].map((name) => ({
    path: `${SHARED}/${name}.yml@main`,
  })),
  actor: PERSON,
  triggering_actor: PERSON,
  ...overrides,
});
const HAND_STARTED = {
  event: "workflow_dispatch",
  head_branch: "main",
  head_sha: MAIN_SHA,
};

function fakeGh({ reviewRuns, file, jobs, failedDownload = "", member = "review-state.json" }) {
  const directory = makeTemporaryDirectory("fake-gh-");
  const [byHand, automatic] = ["workflow_dispatch", "workflow_run"].map((event) =>
    reviewRuns.filter((one) => one.event === event),
  );
  const ofPullRequest = reviewRuns.filter((one) => ![...byHand, ...automatic].includes(one));
  const answers = [
    [`runs/${RUN_ID}/jobs`, [{ jobs }]],
    [
      `runs/${RUN_ID}/artifacts`,
      [
        {
          artifacts: [
            {
              id: 9,
              name: `automation-review-state-7-${RUN_ID}-1`,
              workflow_run: { id: RUN_ID },
            },
          ],
        },
      ],
    ],
    ["event=workflow_dispatch", [{ workflow_runs: byHand }]],
    ["event=workflow_run", [{ workflow_runs: automatic }]],
    ["head_sha=", { workflow_runs: ofPullRequest }],
  ];
  const zip = path.join(directory, "artifact.zip");
  fs.writeFileSync(zip, storedZip(member, file));
  fs.writeFileSync(
    path.join(directory, "gh"),
    `#!${process.execPath}
const fs = require("node:fs");
const endpoint = process.argv[3];
if (process.env.GH_TOKEN !== "review-token") throw new Error("wrong token");
if (${JSON.stringify(failedDownload)} && endpoint.endsWith("/zip")) {
  console.error(${JSON.stringify(failedDownload)});
  process.exit(1);
}
if (endpoint.endsWith("/artifacts/9/zip")) {
  fs.writeSync(1, fs.readFileSync(${JSON.stringify(zip)}));
} else {
  const answer = ${JSON.stringify(answers)}.find(([part]) => endpoint.includes(part));
  if (!answer) { console.error("gh: #4711 " + endpoint + " (HTTP 404)"); process.exit(1); }
  fs.writeSync(1, JSON.stringify(answer[1]));
}
`,
    { mode: 0o755 },
  );
  return directory;
}

async function judge(t, { review = {}, file = {}, jobs, failedDownload, member, ...options } = {}) {
  const job = { id: 1, run_id: RUN_ID, status: "completed" };
  const names = [VERDICT, "Verify Trigger / Verify Trigger"];
  const directory = fakeGh({
    reviewRuns: review === null ? [] : [reviewRun(review)],
    file: reviewFile(file),
    failedDownload,
    member,
    jobs: jobs ?? names.map((name) => ({ ...job, name, conclusion: "success" })),
  });
  const before = process.env.PATH;
  process.env.PATH = `${directory}${path.delimiter}${before}`;
  t.after(() => {
    process.env.PATH = before;
  });
  return run({
    sessions: true,
    realProver: true,
    pulls: [sessionPull()],
    env: { REVIEW_TOKEN: "review-token" },
    ...options,
  });
}

test("a normal review and a hand-started one lead to a merge", async (t) => {
  assert.deepEqual((await judge(t)).mutations, MERGED);
  const byHand = await judge(t, { review: HAND_STARTED });
  assert.deepEqual(byHand.mutations, MERGED);
});

const RETARGETED = {
  states: [{ baseChanges: { nodes: [{ __typename: "BaseRefChangedEvent" }] } }],
};
const UNSEEN = [{ filename: "src/a.ts", reason: "git treats it as binary" }];
const switchedOff = { verdict: "skip", provenance: "" };
const verdictComment = {
  user: { login: "github-actions[bot]" },
  body: `<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 sha=${HEAD} outcome=pass code=pass security=pass code_findings=0 security_findings=0 -->`,
};
for (const [label, options] of [
  [
    "a review against another base branch, then a retarget",
    { file: { base_ref: "feat/y" }, ...RETARGETED },
  ],
  ["a retarget with a review file that names main", RETARGETED],
  [
    "a review against another base branch in an earlier pull request",
    {
      sameBranch: [
        {
          number: 6,
          baseRefName: "feat/y",
          isCrossRepository: false,
          baseChanges: { nodes: [] },
        },
      ],
    },
  ],
  [
    "both reviews switched off",
    { file: { code_review: switchedOff, security_review: switchedOff } },
  ],
  ["a file that no reviewer was shown in full", { file: { unseen_files: UNSEEN } }],
  ["a review file without the list of unseen files", { file: { unseen_files: undefined } }],
  ["a verdict comment without a run", { review: null, comments: [verdictComment] }],
  ["a check with the verdict's name that is no job of the run", { jobs: [] }],
  [
    "a pull request that edits its own review workflow",
    { files: [{ filename: ".github/workflows/on-pull-request-review.yml" }] },
  ],
]) {
  test(`${label} leads to no merge`, async (t) => {
    const { counts, mutations } = await judge(t, options);
    assert.deepEqual(mutations, []);
    assert.deepEqual(counts, { queued: 0, skipped: 1, failed: 0 });
  });
}

const PRIVATE = {
  repository: { visibility: "private" },
  contents: { ".github/merge-paths.json": '{"owner":[],"session":[]}' },
};

test("a review run that cannot be read is a failure without details", () => {
  const directory = fakeGh({ reviewRuns: [], file: "", jobs: [] });
  const options = {
    ...PRIVATE,
    sessions: true,
    realProver: true,
    pulls: [sessionPull()],
    env: { REVIEW_TOKEN: "other-token" },
  };
  const { stdout, stderr } = spawnSync(
    process.execPath,
    [
      "-e",
      `require(${JSON.stringify(path.join(__dirname, "fleet-fixtures.cjs"))}).run(${JSON.stringify(options)}).then(({ counts, mutations, log }) => console.log(JSON.stringify({ counts, mutations }), log))`,
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${directory}${path.delimiter}${process.env.PATH}`,
      },
    },
  );
  assert.match(stdout, /"counts":\{"queued":0,"skipped":0,"failed":1\},"mutations":\[\]/u);
  assert.doesNotMatch(stdout + stderr, /#7|feat\/x|wrong token|actions\/|gh/u);
});

test("a review file that cannot be downloaded is a failure, one that is missing in the archive is not", async (t) => {
  for (const [failedDownload, reported] of [
    ["gh: HTTP 502", "failed (HTTP 502)"],
    ["gh: API rate limit exceeded (HTTP 403)", "failed (HTTP 403)"],
    ["dial tcp: i/o timeout", "failed"],
  ]) {
    const failed = await judge(t, { failedDownload });
    assert.deepEqual(failed.mutations, []);
    assert.deepEqual(failed.counts, { queued: 0, skipped: 0, failed: 1 });
    assert.ok(failed.log.includes(`warning: #7: a GitHub API call ${reported}.\n`), failed.log);
  }
  const missing = await judge(t, { member: "other.json" });
  assert.deepEqual(missing.mutations, []);
  assert.deepEqual(missing.counts, { queued: 0, skipped: 1, failed: 0 });
  assert.match(missing.log, /the review file could not be read/u);
});

test("a major update merges on the review that Dependabot started, unless its provider was at its limit", async (t) => {
  const update = {
    pulls: [pull(7, { title: "build: bump actions/setup-dotnet from 6.0.0 to 7.0.0" })],
    files: [WORKFLOW_FILE],
    message: commitMessage("6.0.0", "7.0.0", "major"),
    review: {
      event: "workflow_run",
      head_branch: "main",
      head_sha: MAIN_SHA,
      display_title: `Dependabot review ${HEAD}`,
      actor: { id: DEPENDABOT_ID },
    },
  };
  assert.deepEqual((await judge(t, update)).mutations, MERGED);
  const code_review = { ...passed, provenance: "degraded-deterministic" };
  const refused = await judge(t, { ...update, file: { code_review } });
  assert.deepEqual(refused.mutations, []);
  assert.match(refused.log, /code review pass came from 'degraded-deterministic'/u);
});

test("a review file that GitHub refuses to give leaves the pull request open with a warning", async (t) => {
  const update = pull(7, {
    title: "build: bump actions/setup-dotnet from 6.0.0 to 7.0.0",
  });
  const majorUpdate = {
    pulls: [update],
    files: [WORKFLOW_FILE],
    message: commitMessage("6.0.0", "7.0.0", "major"),
    comments: [verdictComment],
    review: { event: "pull_request_target", head_branch: update.head.ref },
  };
  assert.deepEqual((await judge(t, majorUpdate)).mutations, MERGED);
  for (const unseen of [UNSEEN, undefined]) {
    const update = await judge(t, { ...majorUpdate, file: { unseen_files: unseen } });
    assert.deepEqual(update.mutations, MERGED);
  }
  for (const [status, options] of [
    [401, {}],
    [403, {}],
    [403, majorUpdate],
  ]) {
    const { counts, mutations, log } = await judge(t, {
      ...options,
      failedDownload: `gh: HTTP ${status}`,
    });
    assert.deepEqual(mutations, []);
    assert.deepEqual(counts, { queued: 0, skipped: 1, failed: 0 });
    assert.match(
      log,
      /^warning: melodic-software\/target: no pull request that needs a review can merge: its review runs cannot be read\.$/mu,
    );
    assert.doesNotMatch(log, /^failed:/mu);
  }
});

test("without a review token, only a public repository can be read, and the log says so", async (t) => {
  const env = { READ_TOKEN: "review-token" };
  const readable = await judge(t, { env });
  assert.deepEqual(readable.mutations, MERGED);
  assert.doesNotMatch(readable.log, /cannot be read/u);
  const { counts, mutations, log } = await judge(t, { ...PRIVATE, env });
  assert.deepEqual(mutations, []);
  assert.equal(counts.skipped, 1);
  assert.match(
    log,
    /^warning: melodic-software\/target: no pull request that needs a review can merge: its review runs cannot be read\.$/mu,
  );
});
