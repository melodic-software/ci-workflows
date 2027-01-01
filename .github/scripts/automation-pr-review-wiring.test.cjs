const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluate, evaluateTemplate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");
const { STANDARDS_DIR } = require("./trusted-list-fixture.cjs");

const parsedFiles = new Map();

function readYaml(relativePath) {
  if (!parsedFiles.has(relativePath)) {
    parsedFiles.set(
      relativePath,
      parseWorkflow(fs.readFileSync(path.join(__dirname, "..", relativePath), "utf8")),
    );
  }
  return parsedFiles.get(relativePath);
}

const readWorkflow = (name) => readYaml(`workflows/${name}`);
const readAction = (name) => readYaml(`actions/${name}/action.yml`);

async function loadEsm(name) {
  return import(pathToFileURL(path.join(__dirname, name)).href);
}

test("review-pull-request.yml and commit-investigation action wire required payload env vars for overlap, verdict, and event summary steps", async () => {
  const reviewWf = readWorkflow("review-pull-request.yml");
  assert.equal(
    reviewWf.jobs["resolve-pr-context"].uses,
    "$/" + ".github/workflows/_resolve-pr-context.yml",
  );
  assert.equal(
    reviewWf.jobs["publish-pipeline-verdict"].steps.find((s) => s.id === "publish").uses,
    "$/" + ".github/actions/publish-pr-verdict",
  );
  const resolveWf = readWorkflow("_resolve-pr-context.yml");
  const verdictAction = readAction("publish-pr-verdict");
  const overlapStep = resolveWf.jobs["resolve-pr-context"].steps.find(
    (s) => s.with?.script === "stage-workflow-payload:pr-partition-payload",
  );
  assert.ok(overlapStep?.env, "expected overlap staging step env");
  assert.equal(overlapStep.env.OVERLAP_OPEN_PRS_FILE, `\${{ runner.temp }}/pr-open-files.json`);
  assert.equal(overlapStep.env.OVERLAP_PAYLOAD, `\${{ runner.temp }}/pr-overlap-payload.json`);

  const publishStep = verdictAction.runs.steps.find((s) => s.id === "publish");
  assert.ok(publishStep?.env, "expected publish step env");
  assert.equal(publishStep.env.CTX_RESULT, `\${{ steps.opts.outputs.ctx-result }}`);
  assert.equal(publishStep.env.HEAD_SHA, `\${{ steps.opts.outputs.head-sha }}`);
  assert.equal(
    publishStep.env.INVARIANT_COUNT,
    `\${{ steps.opts.outputs.triage-invariant-protected-count }}`,
  );
  assert.equal(
    publishStep.env.SUMMARY_PAYLOAD,
    `\${{ runner.temp }}/pr-review-summary-payload.json`,
  );

  const invAction = readAction("publish-investigation");
  const emitStep = invAction.runs.steps.find((s) => s.id === "emit");
  assert.ok(emitStep?.env, "expected investigation emit step env");
  assert.equal(
    emitStep.env.SUMMARY_PAYLOAD,
    `\${{ runner.temp }}/investigation-summary-payload.json`,
  );

  const prOps = await loadEsm("automation-pr-review-ops.mjs");
  const outputs = {};
  const tmpDir = makeTemporaryDirectory("publish-verdict-summary-");
  const summaryFile = path.join(tmpDir, "summary.json");
  const runtime = {
    github: {},
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      setOutput: (k, v) => {
        outputs[k] = v;
      },
      exportVariable: () => {},
      setFailed: () => {},
    },
    env: {
      PR_NUMBER: "42",
      HEAD_SHA: "a".repeat(40),
      CTX_RESULT: "success",
      REDUCED_JSON: JSON.stringify({
        pipelineOutcome: "pass",
        codeVerdict: "pass",
        securityVerdict: "pass",
        specStatus: "skip",
        verifyHold: false,
      }),
      INVARIANT_COUNT: "2",
      SUMMARY_PAYLOAD: summaryFile,
    },
  };
  await prOps.publishPrVerdict(runtime);
  assert.equal(outputs["pipeline-outcome"], "pass");
  const written = JSON.parse(fs.readFileSync(summaryFile, "utf8"));
  assert.equal(written.status, "pass");
  assert.match(written.metrics.botThreadsResolved, /invariant-protected: 2/u);
  for (const count of ["", "0"]) {
    runtime.env.INVARIANT_COUNT = count;
    await prOps.publishPrVerdict(runtime);
    const summary = JSON.parse(fs.readFileSync(summaryFile, "utf8"));
    assert.equal(summary.status, "pass");
    assert.equal(summary.metrics.botThreadsResolved, `0 (invariant-protected: ${count})`);
  }
});

test("review-pull-request.yml always blocks reads outside the checkout on the code, security and spec legs", () => {
  const reviewWf = readWorkflow("review-pull-request.yml");
  for (const jobId of ["review-code", "review-security", "verify-spec"]) {
    assert.match(
      String(reviewWf.jobs[jobId]?.with?.["options-json"] ?? ""),
      /"block-outside-reads":true/u,
      jobId,
    );
  }
});

function reviewOptions(expression, outputs) {
  const json = evaluate(expression, { needs: { "resolve-pr-context": { outputs } } });
  return JSON.parse(json.replaceAll("\n", "\\n"));
}

test("review-pull-request.yml binds each review stage to its own budgets", () => {
  const { jobs } = readWorkflow("review-pull-request.yml");
  const { outputs, steps } = readWorkflow("_resolve-pr-context.yml").jobs["resolve-pr-context"];
  const stageConfigsWith = steps.find(({ id }) => id === "stage-configs").with;
  const configs = JSON.parse(
    stageConfigsWith["payload-json"] ??
      JSON.parse(stageConfigsWith["options-json"])["payload-json"],
  );
  for (const [jobId, prefix, stage] of [
    ["review-code", "code", "code-review"],
    ["review-security", "sec", "security-review"],
    ["verify-spec", "spec", "spec-verify"],
  ]) {
    assert.equal(configs.find(({ id }) => id === prefix).stage, stage);
    const optsJson = String(jobs[jobId].with["options-json"] ?? "");
    const maxTurns = "37";
    const settings = { timeoutMinutes: "21", modelLevel: "strong" };
    const bound = reviewOptions(optsJson, {
      [`${prefix}-max-turns`]: maxTurns,
      "stage-budgets-json": JSON.stringify({ [prefix]: settings }),
    });
    assert.equal(bound["max-turns"], maxTurns, jobId);
    assert.equal(bound["timeout-minutes"], settings.timeoutMinutes, jobId);
    assert.equal(bound["model-level"], settings.modelLevel, jobId);
    assert.equal(
      outputs[`${prefix}-max-turns`],
      `\${{ steps.stage-configs.outputs.${prefix}-max-turns }}`,
      prefix,
    );
  }
});

async function fetchMetaWithClosingIssues(
  graphql,
  body = "PR body",
  baseRef = "main",
  eventEnv = {},
) {
  const prOps = await loadEsm("automation-pr-review-ops.mjs");
  const tmpDir = makeTemporaryDirectory("closing-issues-");
  const warnings = [];
  const infos = [];
  const { payload, ...eventVars } = eventEnv;
  const outputs = {};
  const env = {
    PR_NUMBER: "7",
    HEAD_SHA: "a".repeat(40),
    RUN_ATTEMPT: "1",
    STANDARDS_DIR,
    META_FILE: path.join(tmpDir, "meta.json"),
    THREADS_FILE: path.join(tmpDir, "threads.json"),
    ...eventVars,
  };
  await prOps.fetchPrMetadataAndThreads({
    github: {
      rest: {
        pulls: {
          get: async () => ({
            data: {
              user: { login: "octo" },
              body,
              commits: 1,
              base: { ref: baseRef, repo: { default_branch: "main" } },
            },
          }),
        },
      },
      graphql: async (query, vars) => {
        if (query.includes("closingIssuesReferences")) return graphql(vars);
        return { repository: { pullRequest: { reviewThreads: { nodes: [] } } } };
      },
    },
    context: { repo: { owner: "acme", repo: "demo" }, payload },
    core: {
      setOutput: (key, value) => {
        outputs[key] = value;
      },
      info: (msg) => infos.push(msg),
      warning: (msg) => warnings.push(msg),
    },
    env,
  });
  return {
    meta: JSON.parse(fs.readFileSync(env.META_FILE, "utf8")),
    outputs,
    warnings,
    infos,
    metaFile: env.META_FILE,
    tmpDir,
  };
}

const MAINTAINER = { __typename: "User", login: "maintainer" };
const VISITOR = { __typename: "User", login: "visitor" };

function trustedIssue(number, overrides = {}) {
  return {
    number,
    state: "OPEN",
    body: `## Acceptance criteria\n- [ ] issue ${number}`,
    authorAssociation: "OWNER",
    author: MAINTAINER,
    editor: MAINTAINER,
    lastEditedAt: "2026-12-01T00:00:00Z",
    userContentEdits: { totalCount: 2, nodes: [{ editor: MAINTAINER }, { editor: MAINTAINER }] },
    repository: { nameWithOwner: "acme/demo" },
    ...overrides,
  };
}

function closingIssues(nodes, totalCount = nodes.length) {
  return async () => ({
    repository: { pullRequest: { closingIssuesReferences: { totalCount, nodes } } },
  });
}

const NEVER_EDITED = {
  editor: null,
  lastEditedAt: null,
  userContentEdits: { totalCount: 0, nodes: [] },
};

const ACCEPTED_ISSUES = [
  trustedIssue(3, {
    authorAssociation: "MEMBER",
    author: { __typename: "User", login: "Maintainer" },
    repository: { nameWithOwner: "Acme/Demo" },
  }),
  trustedIssue(4, NEVER_EDITED),
  trustedIssue(5, {
    authorAssociation: "MEMBER",
    editor: null,
    lastEditedAt: null,
    userContentEdits: null,
  }),
];

const UNTRUSTED_ISSUES = {
  "its author is a stranger": { authorAssociation: "NONE" },
  "its author is an outside collaborator": { authorAssociation: "COLLABORATOR" },
  "its author is our lanes app": {
    ...NEVER_EDITED,
    author: { __typename: "Bot", login: "melodic-automation-lanes" },
    authorAssociation: "CONTRIBUTOR",
  },
  "its author account was deleted": { ...NEVER_EDITED, author: null },
  "its accounts carry no account type": {
    author: { login: "maintainer" },
    editor: { login: "maintainer" },
    userContentEdits: {
      totalCount: 2,
      nodes: [{ editor: { login: "maintainer" } }, { editor: { login: "maintainer" } }],
    },
  },
  "its last editor's account was deleted": { editor: null },
  "another account edited it last": { editor: VISITOR },
  "a same-named app edited it last": { editor: { __typename: "Bot", login: "maintainer" } },
  "another account edited it earlier": {
    userContentEdits: { totalCount: 2, nodes: [{ editor: MAINTAINER }, { editor: VISITOR }] },
  },
  "its edit history is missing": { userContentEdits: null },
  "it was edited but its history is empty": { userContentEdits: { totalCount: 0, nodes: [] } },
  "it has an editor but no edit time or history": {
    lastEditedAt: null,
    userContentEdits: { totalCount: 0, nodes: [] },
  },
  "its edit history is longer than one page": {
    userContentEdits: {
      totalCount: 21,
      nodes: Array.from({ length: 20 }, () => ({ editor: MAINTAINER })),
    },
  },
};

for (const [name, overrides] of Object.entries(UNTRUSTED_ISSUES)) {
  test(`fetchPrMetadataAndThreads ignores a closing issue when ${name}`, async () => {
    const { meta, infos } = await fetchMetaWithClosingIssues(
      closingIssues([trustedIssue(9, overrides)]),
    );
    assert.deepEqual(meta.linkedIssues, []);
    assert.equal(infos.length, 1);
    assert.match(infos[0], /^Ignored 1 closing issue\(s\) for #7 /u);
  });
}

test("fetchPrMetadataAndThreads keeps trusted same-repo closing issues and passes them to the partition payload", async () => {
  const { meta, warnings, infos, metaFile, tmpDir } = await fetchMetaWithClosingIssues(
    closingIssues([
      ...ACCEPTED_ISSUES,
      trustedIssue(6, { repository: { nameWithOwner: "other/repo" } }),
      trustedIssue(7, { authorAssociation: "NONE" }),
    ]),
  );
  assert.deepEqual(
    meta.linkedIssues,
    ACCEPTED_ISSUES.map(({ number, body }) => ({ number, body })),
  );
  assert.deepEqual(warnings, []);
  assert.equal(infos.length, 1);
  assert.match(infos[0], /^Ignored 1 closing issue\(s\) for #7 /u);

  const { stageWorkflowPayload } = await loadEsm("stage-workflow-payload.mjs");
  const partitionPayload = path.join(tmpDir, "partition.json");
  stageWorkflowPayload("pr-partition-payload", {
    STANDARDS_DIR,
    META_FILE: metaFile,
    PARTITION_PAYLOAD: partitionPayload,
  });
  assert.deepEqual(
    JSON.parse(fs.readFileSync(partitionPayload, "utf8")).linkedIssues,
    meta.linkedIssues,
  );
});

test("only a pull request that Dependabot did not open uses the paths the reviews leave out", async () => {
  const { meta } = await fetchMetaWithClosingIssues(closingIssues([]));
  assert.equal(meta.authorKind, "not-dependabot");

  const { stageWorkflowPayload } = await loadEsm("stage-workflow-payload.mjs");
  const tmpDir = makeTemporaryDirectory("skip-paths-");
  const metaFile = path.join(tmpDir, "meta.json");
  const payloadFile = path.join(tmpDir, "payload.json");
  for (const [authorKind, usesSkipPaths] of [
    ["not-dependabot", true],
    ["dependabot", false],
    [undefined, false],
  ]) {
    fs.writeFileSync(metaFile, JSON.stringify({ authorKind }));
    for (const [handler, output] of [
      ["pr-partition-payload", "PARTITION_PAYLOAD"],
      ["diff-select-paths", "SELECT_PAYLOAD"],
    ]) {
      stageWorkflowPayload(handler, { STANDARDS_DIR, META_FILE: metaFile, [output]: payloadFile });
      const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
      assert.equal(payload.usesSkipPaths, usesSkipPaths, `${handler} ${authorKind}`);
    }
  }
});

test("fetchPrMetadataAndThreads logs when a pull request closes more issues than it reads", async () => {
  const { meta, infos } = await fetchMetaWithClosingIssues(closingIssues([trustedIssue(3)], 11));
  assert.deepEqual(meta.linkedIssues, [{ number: 3, body: trustedIssue(3).body }]);
  assert.equal(infos.length, 1);
  assert.match(infos[0], /closes 11 issues; spec-verify reads the first 10$/u);
});

test("fetchPrMetadataAndThreads warns and records no linked issues when the closing-issue read fails", async () => {
  const { meta, warnings } = await fetchMetaWithClosingIssues(async () => {
    throw new Error("HTTP 502");
  });
  assert.deepEqual(meta.linkedIssues, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /closing issues for #7: HTTP 502/u);
});

const UNREADABLE_CLOSING_ISSUES = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures/closing-issues/unreadable.json"), "utf8"),
).data;

const CLOSING_BODIES = {
  "Closes #12": "#12",
  "closed: #12": "#12",
  "FIX #12.": "#12",
  "Fixed acme/demo#12": "#12",
  "Resolves https://github.com/Acme/Demo/issues/12": "#12",
  "Fixes #12, closes #12, resolves #3": "#12, #3",
  "`x` Fixes #12": "#12",
  "```js``` is a tag\n\nFixes #12": "#12",
  "```\ncode\n```\r\nFixes #12": "#12",
  "<!-- note -->\nFixes #12": "#12",
  [Array.from({ length: 11 }, (_, i) => `Fixes #${i + 1}`).join("\n")]:
    "#1, #2, #3, #4, #5, #6, #7, #8, #9, #10",
};

for (const [body, listed] of Object.entries(CLOSING_BODIES)) {
  test(`fetchPrMetadataAndThreads warns when GitHub lists no linked issue for ${JSON.stringify(body)}`, async () => {
    const { meta, warnings } = await fetchMetaWithClosingIssues(
      async () => UNREADABLE_CLOSING_ISSUES,
      body,
    );
    assert.deepEqual(meta.linkedIssues, []);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].startsWith(`The body of #7 closes ${listed}, but GitHub`), warnings[0]);
  });
}

const NON_CLOSING_BODIES = [
  null,
  "PR body",
  "Refs #12",
  "prefix #12",
  "Fixes #12abc",
  "Fixes other/repo#12",
  "Fixes https://github.com/other/repo/issues/12",
  "Fixes https://github.com/acme/demo/pull/12",
  "Use `Fixes #12` in the body",
  "Use ``Fixes #12`` in the body",
  "```\nFixes #12\n```",
  "~~~text\r\nFixes #12\r\n~~~\r\n",
  "```\nFixes #12",
  "<!-- Fixes #12 -->",
  "<!--\nFixes #12",
];

for (const body of NON_CLOSING_BODIES) {
  test(`fetchPrMetadataAndThreads does not warn for ${JSON.stringify(body)}`, async () => {
    const { warnings } = await fetchMetaWithClosingIssues(
      async () => UNREADABLE_CLOSING_ISSUES,
      body,
    );
    assert.deepEqual(warnings, []);
  });
}

test("fetchPrMetadataAndThreads does not warn when the base is not the default branch", async () => {
  const { warnings } = await fetchMetaWithClosingIssues(
    async () => UNREADABLE_CLOSING_ISSUES,
    "Fixes #12",
    "stack/one",
  );
  assert.deepEqual(warnings, []);
});

test("fetchPrMetadataAndThreads does not warn when GitHub lists a linked issue", async () => {
  for (const overrides of [{}, { authorAssociation: "NONE" }]) {
    const { warnings } = await fetchMetaWithClosingIssues(
      closingIssues([trustedIssue(12, overrides)]),
      "Fixes #12 and fixes #13",
    );
    assert.deepEqual(warnings, []);
  }
});

test("fetchPrMetadataAndThreads scans a long body of repeated markers in linear time", async () => {
  const units = [
    "`",
    "~",
    "~~~\r",
    "~~~\u2028",
    "\u2028~~~",
    "\u2028```",
    "<!--",
    "fix ",
    "```\n",
    "fixes a/",
    "a/",
    " ",
    `fix${" ".repeat(40)}`,
    `fixes ${"a".repeat(100)}/${"a".repeat(100)} `,
  ];
  for (const unit of units) {
    const before = process.threadCpuUsage();
    await fetchMetaWithClosingIssues(
      async () => UNREADABLE_CLOSING_ISSUES,
      unit.repeat(Math.ceil(65536 / unit.length)),
    );
    const { user, system } = process.threadCpuUsage(before);
    const cpuMs = (user + system) / 1000;
    assert.ok(cpuMs < 2000, `${JSON.stringify(unit)} took ${cpuMs} ms of CPU time`);
  }
});

test("publishPrVerdict fails the step on hold, on fail and on a wait that no required status shows", async () => {
  const prOps = await loadEsm("automation-pr-review-ops.mjs");
  const WAIT = { waiting: { resetsAt: null, stages: ["code-review"] } };
  const cases = [
    ["pass", { holdReasons: [] }, []],
    ["hold", { verifyHold: true, holdReasons: ["spec held"] }, ["spec held"]],
    ["fail", { failureReasons: ["code failed"] }, ["code failed"]],
    ["waiting", WAIT, [], "true"],
    ["waiting", WAIT, ["Waits for quota, end unknown"], ""],
    ["waiting", WAIT, ["Do not merge"], undefined],
    ["", {}, ["fail-closed policy gate"]],
  ];
  for (const [outcome, extra, expectedReasons, required] of cases) {
    const failed = [];
    await prOps.publishPrVerdict({
      github: {},
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        setOutput: () => {},
        exportVariable: () => {},
        notice: () => {},
        setFailed: (msg) => failed.push(msg),
      },
      env: {
        PR_NUMBER: "42",
        HEAD_SHA: "a".repeat(40),
        CTX_RESULT: "success",
        REVIEW_STATUS_REQUIRED: required,
        REDUCED_JSON: outcome === "" ? "" : JSON.stringify({ pipelineOutcome: outcome, ...extra }),
      },
    });
    assert.equal(failed.length, expectedReasons.length, outcome);
    for (const reason of expectedReasons) {
      assert.match(failed[0], new RegExp(reason, "u"), outcome);
    }
  }
});

test("the metadata and verdict steps compare the event's base branch, and publish-pr-verdict skips redundant checkout", () => {
  const resolveSteps = readWorkflow("_resolve-pr-context.yml").jobs["resolve-pr-context"].steps;
  const verdictSteps = readAction("publish-pr-verdict").runs.steps;
  const resolveCheckout = resolveSteps.find((s) => s.name === "Check out trusted base branch");
  const fetchStep = resolveSteps.find((s) => s.id === "fetch");
  assert.equal(
    resolveCheckout.with.ref,
    `\${{ github.event.pull_request.base.sha || github.event.repository.default_branch }}`,
  );
  assert.equal(fetchStep.env.EVENT_BASE_REF, undefined);

  assert.equal(
    verdictSteps.some((s) => String(s.uses || "").startsWith("actions/checkout")),
    false,
    "publish-pr-verdict should not run a redundant actions/checkout",
  );
  const publishStep = verdictSteps.find((s) => s.id === "publish");
  assert.equal(publishStep.env.EVENT_BASE_REF, undefined);
  assert.equal(publishStep.env.WRITE_STEP_SUMMARY, "true");

  const downloadSteps = verdictSteps.filter((s) =>
    String(s.uses || "").startsWith("actions/download-artifact"),
  );
  assert.equal(
    downloadSteps.length,
    1,
    "publish-pr-verdict should download review artifacts in one parallel step",
  );
  assert.equal(downloadSteps[0].with.pattern, "automation-{pr-context,structured-output,otel}-*");
  const codexWaitStep = verdictSteps.find((s) => s.with?.command === "await-codex-fallback");
  assert.match(
    String(codexWaitStep.if || ""),
    /steps\.prepare-reduce\.outputs\.needs-codex-fallback == 'true'/u,
  );
});

test("the review run records the base branch it checked and passes it to the merge job", () => {
  const { jobs } = readWorkflow("review-pull-request.yml");
  const resolveJobs = readWorkflow("_resolve-pr-context.yml").jobs;
  const steps = readAction("publish-pr-verdict").runs.steps;
  assert.equal(
    resolveJobs["resolve-pr-context"].outputs["base-ref"],
    `\${{ steps.fetch.outputs.base-ref }}`,
  );
  assert.equal(
    steps.find((s) => s.id === "publish").env.REVIEWED_BASE_REF,
    `\${{ steps.opts.outputs.base-ref }}`,
  );
  const publishIndex = steps.findIndex((s) => s.id === "publish");
  const telemetryIndex = steps.findIndex((s) => s.id === "emit-telemetry");
  assert.ok(publishIndex >= 0 && telemetryIndex > publishIndex);
  assert.equal(steps[telemetryIndex].env?.TELEMETRY_BASE_REF, undefined);
  const fetchEnv = resolveJobs["resolve-pr-context"].steps.find((s) => s.id === "fetch").env;
  for (const key of ["EVENT_HAS_PR", "EVENT_HEAD_REPO_FULL_NAME", "EVENT_HEAD_REPO_ID"]) {
    assert.equal(fetchEnv[key], undefined, key);
  }
  const mergeOpts = String(jobs["merge-pull-request"].with["options-json"] ?? "");
  assert.match(mergeOpts, /"base-ref":/u);
  assert.ok(mergeOpts.includes("needs.resolve-pr-context.outputs.base-ref"));
});

async function publishForBase(eventBase, liveBase, extraEnv = {}) {
  const prOps = await loadEsm("automation-pr-review-ops.mjs");
  const tmpDir = makeTemporaryDirectory("publish-base-");
  const commentOut = path.join(tmpDir, "comment.md");
  fs.writeFileSync(commentOut, "verdict");
  const writes = [];
  const outputs = {};
  const exported = {};
  const failed = [];
  await prOps.publishPrVerdict({
    github: {
      paginate: async () => [],
      rest: {
        pulls: { get: async () => ({ data: { base: { ref: liveBase } } }) },
        issues: {
          createComment: async () => writes.push("comment"),
          updateComment: async () => writes.push("comment"),
        },
      },
      graphql: async () => {
        writes.push("thread");
        return { resolveReviewThread: { thread: { isResolved: true } } };
      },
    },
    context: {
      repo: { owner: "acme", repo: "demo" },
      payload: eventBase === null ? {} : { pull_request: { base: { ref: eventBase } } },
    },
    core: {
      setOutput: (key, value) => {
        outputs[key] = value;
      },
      exportVariable: (key, value) => {
        exported[key] = value;
      },
      setFailed: (msg) => failed.push(msg),
      info: () => {},
      warning: () => {},
    },
    env: {
      PR_NUMBER: "7",
      HEAD_SHA: "a".repeat(40),
      CTX_RESULT: "success",
      AUTO_RESOLVE_IDS: JSON.stringify(["PRRT_1"]),
      REDUCED_JSON: JSON.stringify({ pipelineOutcome: "pass", advisoryReasons: ["advisory"] }),
      COMMENTS_FILE: path.join(tmpDir, "none.json"),
      COMMENT_OUT: commentOut,
      ...extraEnv,
    },
  });
  return { writes, outputs, exported, failed };
}

test("publishPrVerdict fails without writing when the event names another base branch", async () => {
  const { writes, outputs, failed } = await publishForBase("feat/parent", "main");
  assert.deepEqual(writes, []);
  assert.deepEqual(outputs, {
    "code-review-verdict": "skip",
    "security-review-verdict": "skip",
    "spec-verify-status": "hold",
    "verify-hold": "true",
    "auto-resolved-threads": "0",
    "pipeline-outcome": "fail",
  });
  assert.equal(failed.length, 1);
  assert.match(failed[0], /base branch of #7 changed/u);
});

test("publishPrVerdict publishes when the event's base branch is still current", async () => {
  const { writes, outputs, exported, failed } = await publishForBase("main", "main");
  assert.deepEqual(writes, ["thread", "comment"]);
  assert.equal(outputs["pipeline-outcome"], "pass");
  assert.deepEqual(exported, { TELEMETRY_BASE_REF: "main" });
  assert.deepEqual(failed, []);
});

test("publishPrVerdict publishes when the run has no pull request event", async () => {
  const { writes, outputs, failed } = await publishForBase(null, "main");
  assert.deepEqual(writes, ["thread", "comment"]);
  assert.equal(outputs["pipeline-outcome"], "pass");
  assert.deepEqual(failed, []);
});

test("publishPrVerdict checks a dispatched run against the base branch its review read", async () => {
  const dispatched = (reviewedBase, liveBase) =>
    publishForBase(null, liveBase, { REVIEWED_BASE_REF: reviewedBase });
  const moved = await dispatched("feat/parent", "main");
  assert.deepEqual(moved.writes, []);
  assert.equal(moved.outputs["pipeline-outcome"], "fail");
  assert.match(moved.failed[0], /base branch of #7 changed/u);
  assert.deepEqual(moved.exported, {});
  const current = await dispatched("main", "main");
  assert.equal(current.outputs["pipeline-outcome"], "pass");
  assert.deepEqual(current.exported, { TELEMETRY_BASE_REF: "main" });
  const unknown = await dispatched("", "main");
  assert.deepEqual(unknown.exported, { TELEMETRY_BASE_REF: "" });
  assert.equal(unknown.outputs["pipeline-outcome"], "pass");
});

const fetchMetaForBase = (eventHasPr, eventBaseRef, liveBaseRef, extra = {}) =>
  fetchMetaWithClosingIssues(closingIssues([]), "PR body", liveBaseRef, {
    payload: eventHasPr === "true" ? { pull_request: { base: { ref: eventBaseRef } } } : {},
    ...extra,
  });

test("fetchPrMetadataAndThreads stops a review whose event names another base branch", async () => {
  const tmpDir = makeTemporaryDirectory("event-base-");
  const META_FILE = path.join(tmpDir, "meta.json");
  for (const [eventBase, liveBase] of [
    ["feat/parent", "main"],
    ["main", "feat/parent"],
    ["main", null],
    ["", "main"],
    ["Main", "main"],
  ]) {
    await assert.rejects(
      fetchMetaForBase("true", eventBase, liveBase, { META_FILE }),
      /base branch of #7 changed/u,
      `${eventBase} -> ${liveBase}`,
    );
    assert.equal(fs.existsSync(META_FILE), false, `${eventBase} -> ${liveBase}`);
  }
});

test("fetchPrMetadataAndThreads reviews when the event's base branch is still current or the run has no pull request event", async () => {
  for (const [eventHasPr, eventBase, liveBase] of [
    ["true", "main", "main"],
    ["true", "feat/parent", "feat/parent"],
    ["false", "", "feat/parent"],
  ]) {
    const { meta, outputs } = await fetchMetaForBase(eventHasPr, eventBase, liveBase);
    assert.equal(meta.baseRef, liveBase);
    assert.equal(outputs["base-ref"], liveBase);
  }
});

test("review-pull-request.yml opts into closed-pr-ok on verdict mint and publish-pr-verdict skips work cleanly when mint skipped", () => {
  const { jobs } = readWorkflow("review-pull-request.yml");
  const mintStep = jobs["publish-pipeline-verdict"].steps.find((s) => s.id === "mint");
  assert.ok(mintStep, "expected mint step in publish-pipeline-verdict");
  assert.equal(mintStep.with["allow-kill-switch-skip"], "true");
  assert.deepEqual(JSON.parse(mintStep.with["options-json"]), { "closed-pr-ok": true });

  assert.equal(
    jobs["publish-pipeline-verdict"].outputs["mint-skip-status"],
    `\${{ steps.mint.outputs.skip-status }}`,
    "publish-pipeline-verdict must expose mint-skip-status",
  );

  const mergeJobIf = jobs["merge-pull-request"].if;
  const evalMergeIf = (verdictContext) =>
    evaluate(mergeJobIf, {
      github: { event_name: "workflow_dispatch" },
      needs: {
        "resolve-pr-context": { outputs: { stage: "all", "run-auto-merge": "true" } },
        "publish-pipeline-verdict": verdictContext,
      },
    });
  assert.equal(
    evalMergeIf({
      result: "success",
      outputs: { "pipeline-outcome": "", "mint-skip-status": "skipped-pr-closed" },
    }),
    false,
    "closed-PR verdict skip must skip merge-pull-request",
  );
  assert.equal(
    evalMergeIf({
      result: "success",
      outputs: { "pipeline-outcome": "", "mint-skip-status": "skipped-kill-switch" },
    }),
    true,
    "kill-switch verdict skip must still run merge-pull-request so reconcile disarms stale auto-merge",
  );
  assert.equal(
    evalMergeIf({ result: "failure", outputs: { "pipeline-outcome": "", "mint-skip-status": "" } }),
    true,
    "failed verdict job with empty outcome must still run merge-pull-request to disarm auto-merge",
  );
  assert.equal(
    evalMergeIf({
      result: "success",
      outputs: { "pipeline-outcome": "pass", "mint-skip-status": "" },
    }),
    true,
    "passing verdict must run merge-pull-request",
  );
  assert.equal(
    evalMergeIf({
      result: "failure",
      outputs: { "pipeline-outcome": "hold", "mint-skip-status": "" },
    }),
    true,
    "hold verdict must still run merge-pull-request to disarm auto-merge",
  );
  assert.equal(
    evalMergeIf({
      result: "success",
      outputs: { "pipeline-outcome": "hold", "mint-skip-status": "" },
    }),
    true,
    "a green hold must still run merge-pull-request to disarm auto-merge",
  );

  const verdictSteps = readAction("publish-pr-verdict").runs.steps;
  for (const stepName of [
    "Resolve verdict options",
    "Download review artifacts",
    "Download standards for policy and owner-release verification",
    "Collect owner-release reviews and comments",
    "Stage reduction input and poll Codex fallback",
    "Await Codex fallback review when triggered",
    "Reduce SHA-bound pipeline verdicts and render comment",
    "Publish PR verdict comment and auto-resolve bot threads",
    "Publish additive PR review artifact",
  ]) {
    const step = verdictSteps.find((s) => s.name === stepName);
    assert.ok(step, `expected step ${stepName} in publish-pr-verdict`);
    assert.equal(
      evaluate(step.if, {
        inputs: { "mint-skip-status": "skipped-pr-closed" },
        steps: {
          opts: { outputs: { "context-artifact": "ctx", "ctx-result": "success" } },
          "prepare-reduce": { outputs: { "needs-codex-fallback": "true" } },
        },
      }),
      false,
      `step "${stepName}" must skip when mint-skip-status is set`,
    );
  }

  const telemetryStep = verdictSteps.find((s) => s.id === "emit-telemetry");
  const telemetryJson = (mintSkipStatus, pipelineOutcome) =>
    JSON.parse(
      evaluate(telemetryStep.with["options-json"], {
        github: { run_id: "123", run_attempt: "1" },
        inputs: { "mint-skip-status": mintSkipStatus, "pr-number": "42", traceparent: "" },
        steps: { publish: { outputs: { "pipeline-outcome": pipelineOutcome, "verify-hold": "" } } },
      }),
    );
  assert.equal(
    telemetryJson("skipped-pr-closed", "")["task-result"],
    "skipped",
    "emit-telemetry must report task-result=skipped when mint-skip-status is set",
  );
  assert.equal(
    telemetryJson("", "waiting")["task-result"],
    "skipped",
    "a review that waits for quota is no failure and no success",
  );
  assert.equal(
    telemetryJson("", "pass")["task-result"],
    "success",
    "emit-telemetry must report task-result=success on pass",
  );
  assert.equal(
    telemetryJson("", "fail")["task-result"],
    "failure",
    "emit-telemetry must report task-result=failure on fail",
  );
});

test("review-pull-request wires timeout-minutes, model-level, classifier-provider and _execute-agent forwards them", () => {
  const reviewWf = readWorkflow("review-pull-request.yml");
  assert.match(
    reviewWf.jobs["assess-merge-risk"].with["stage-flags"],
    /classifier-provider/u,
    "assess-merge-risk must use classifier-provider for fallback routing",
  );

  const execWf = readWorkflow("_execute-agent.yml");
  const steps = Object.values(execWf.jobs)[0].steps;
  const adapterStep = steps.find((s) => s.id === "adapter");
  assert.ok(adapterStep?.env?.AUTOMATION_INVOKE_TIMEOUT_MINUTES);
  assert.ok(adapterStep?.env?.AUTOMATION_INVOKE_MODEL_LEVEL);
});

test("PR_REVIEW_STATUS_DISABLED leaves out a pass, never what withdraws one", () => {
  const { jobs } = readWorkflow("pr-review-report-status.yml");
  const lanes = { AUTOMATION_LANES_ENABLED: "true", AUTOMATION_LANES_REPO_ENABLED: "true" };
  const runs = (vars, event = {}, outcome = "") =>
    evaluate(jobs["report-review-status"].if, {
      vars: { ...lanes, ...vars },
      github: { event_name: "pull_request", event },
      inputs: { "review-outcome": outcome },
    });
  assert.equal(runs({}), true);
  assert.equal(runs({ PR_REVIEW_STATUS_DISABLED: "false" }), true);
  const queue = { workflow_run: { event: "merge_group" } };
  assert.equal(runs({}, queue), true);
  assert.equal(runs({ PR_REVIEW_STATUS_DISABLED: "true" }, queue), false);
  assert.equal(runs({ PR_REVIEW_STATUS_DISABLED: "true" }, {}, "pass"), false);
  for (const outcome of ["fail", "hold", "waiting", "unknown"]) {
    assert.equal(runs({ PR_REVIEW_STATUS_DISABLED: "true" }, {}, outcome), true, outcome);
  }
  const hold = { label: { name: "needs-human" } };
  assert.equal(runs({ PR_REVIEW_STATUS_DISABLED: "true" }, hold), true);
  assert.equal(
    runs({ PR_REVIEW_STATUS_DISABLED: "true", WORKFLOWS_DISABLED: "true" }, hold),
    false,
  );

  const skipped = { "report-review-status": { result: "skipped", outputs: {} } };
  assert.equal(evaluate(jobs["approve-merge"].if, { needs: skipped }), false);
});

test("the approval request waits only for a written hold and is withdrawn by the next review", () => {
  const { jobs } = readWorkflow("pr-review-report-status.yml");
  const approve = jobs["approve-merge"];
  const contexts = (result, environment) => ({
    github: { workflow: "PR Review" },
    needs: {
      "report-review-status": {
        result,
        outputs: { "approval-environment": environment, "pr-number": "7", sha: "abc" },
      },
      "resolve-review-trigger": { outputs: { "pr-number": "7" } },
    },
  });
  const waiting = contexts("success", "merge-approval");
  assert.equal(evaluate(approve.if, waiting), true);
  assert.equal(evaluate(approve.if, contexts("success", "")), false);
  assert.equal(evaluate(approve.if, contexts("failure", "merge-approval")), false);

  const reviewCaller = Object.values(readWorkflow("on-pull-request-review.yml").jobs).find(
    ({ uses }) => uses?.includes("/review-pull-request.yml"),
  );
  assert.equal(
    evaluateTemplate(approve.concurrency.group, waiting),
    evaluateTemplate(reviewCaller.concurrency.group, waiting),
  );
  assert.equal(reviewCaller.concurrency["cancel-in-progress"], true);
  assert.equal(approve.concurrency["cancel-in-progress"], false);
  assert.equal(approve.environment.deployment, false);
});

test("only a full review of a caller that names an environment asks for approval", () => {
  const { steps } = readAction("publish-pr-verdict").runs;
  const stepOf = (wanted) => steps.find(({ id }) => id === wanted);
  const asks = (stage, environment, status = "true") => {
    const outputs = { stage, "approval-environment": environment, "ctx-result": "success" };
    const isChecked = evaluate(stepOf("review-status").if, { steps: { opts: { outputs } } });
    const required = isChecked ? status : "";
    const known = { steps: { opts: { outputs }, "review-status": { outputs: { required } } } };
    assert.equal(
      evaluateTemplate(stepOf("publish").env.REVIEW_STATUS_REQUIRED, known),
      required,
      "the publish step learns whether the status is required",
    );
    return [isChecked, evaluate(stepOf("approval").if, known)];
  };
  assert.deepEqual(asks("all", "merge-approval"), [true, true]);
  assert.deepEqual(asks("all", "merge-approval", ""), [true, false]);
  assert.deepEqual(asks("security-review", "merge-approval"), [false, false]);
  assert.deepEqual(asks("all", ""), [true, false]);
});

test("an approval starts the merge only where the merge stage may merge", () => {
  const { jobs } = readWorkflow("pr-review-report-status.yml");
  const merge = jobs["merge-approved"];
  const starts = (allowed, state) =>
    evaluate(merge.if, {
      inputs: { "merge-after-approval": allowed },
      needs: { "record-approval": { outputs: { state } } },
    });
  assert.equal(starts("true", "success"), true);
  assert.equal(starts("false", "success"), false);
  assert.equal(starts("true", "failure"), false);
  assert.equal(starts("true", ""), false);
  assert.equal(
    evaluateTemplate(jobs["record-approval"].outputs.state, {
      steps: { status: { outputs: { state: "success" } } },
    }),
    "success",
  );
  assert.equal(merge.uses, "$/.github/workflows/merge-pull-request.yml");
  assert.equal(merge.with["pipeline-outcome"], "pass");

  const { outputs } = readWorkflow("review-pull-request.yml").on.workflow_call;
  const allowed = (stage, policy, branch) => {
    const known = { "run-auto-merge": stage, "merge-enabled": policy, "is-same-repo": branch };
    return evaluateTemplate(outputs["merge-after-approval"].value, {
      jobs: { "resolve-pr-context": { outputs: known } },
    });
  };
  assert.equal(allowed("true", "true", "true"), "true");
  assert.equal(allowed("false", "true", "true"), "false");
  assert.equal(allowed("true", "false", "true"), "false");
  assert.equal(allowed("true", "true", "false"), "false");
  assert.equal(allowed("", "", ""), "false");
});

test("the answer of an approval request is recorded, a withdrawn request is not", () => {
  const record = readWorkflow("pr-review-report-status.yml").jobs["record-approval"];
  const recorded = (result) => evaluate(record.if, { needs: { "approve-merge": { result } } });
  assert.deepEqual(["success", "failure", "cancelled", "skipped"].map(recorded), [
    true,
    true,
    false,
    false,
  ]);
  const needs = { "report-review-status": { outputs: { sha: "abc" } } };
  const report = readWorkflow("pr-review-report-status.yml").jobs["report-review-status"];
  assert.equal(
    evaluateTemplate(record.concurrency.group, { needs }),
    evaluateTemplate(report.concurrency.group, { inputs: { "head-sha": "abc" }, github: {} }),
  );
});
