"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { flattenSteps } = require("./workflow-steps.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const repositoryRoot = path.join(__dirname, "..", "..");
const ciWorkflowPath = path.join(repositoryRoot, ".github", "workflows", "pr-require-checks.yml");
const ciJobsPath = path.join(repositoryRoot, ".github", "workflows", "_ci.yml");
const reviewWorkflowPath = path.join(
  repositoryRoot,
  ".github",
  "workflows",
  "on-pull-request-review.yml",
);
const ciStatusActionPath = path.join(
  repositoryRoot,
  ".github",
  "actions",
  "pr-require-checks/aggregate-results",
  "action.yml",
);

const ciWorkflow = fs.readFileSync(ciWorkflowPath, "utf8");
const ciJobs = fs.readFileSync(ciJobsPath, "utf8");
const ciStatusAction = fs.readFileSync(ciStatusActionPath, "utf8");

const parsedFiles = new Map();
function parseFile(file) {
  if (!parsedFiles.has(file)) {
    parsedFiles.set(file, parseWorkflow(fs.readFileSync(file, "utf8")));
  }
  return parsedFiles.get(file);
}

test("pr-require-checks.yml uses canonical concurrency without contract-only triggers or predicates", () => {
  assert.match(
    ciWorkflow,
    /^concurrency:\n {2}group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.event\.pull_request\.number \|\| github\.run_id \}\}\n {2}cancel-in-progress: true\n/mu,
  );
  assert.match(ciWorkflow, /^ {4}types: \[opened, synchronize, reopened, ready_for_review\]$/mu);
  assert.match(ciWorkflow, /^ {10}draft: refuse$/mu);
  assert.doesNotMatch(ciWorkflow, /ci-contract-/u);
  assert.doesNotMatch(ciWorkflow, /labeled:false,unlabeled:false,edited:false/u);
});

const jobBlocks = [ciWorkflow, ciJobs].flatMap((text) =>
  text
    .slice(text.search(/^jobs:$/mu))
    .split(/^ {2}(?=[a-z0-9-]+:$)/mu)
    .slice(1),
);
const jobName = (block) => /^([a-z0-9-]+):$/mu.exec(block)?.[1];
const jobCondition = (block) => /^ {4}if: (.*)$/mu.exec(block)?.[1] ?? "";
const jobBlock = (name) => {
  const block = jobBlocks.find((candidate) => jobName(candidate) === name);
  assert.ok(block !== undefined, `no job named ${name}`);
  return block;
};
const aggregatedJobs = Object.keys(parseFile(ciJobsPath).jobs);

test("pr-require-checks.yml does not trigger on issues or run retired intake-label-needs-triage", () => {
  assert.doesNotMatch(ciWorkflow, /^ {2}issues:$/mu);
  assert.doesNotMatch(ciWorkflow, /^ {2}intake-label-needs-triage:$/mu);
  assert.doesNotMatch(ciWorkflow, /intake-label-needs-triage/u);
});

const mergeGroupContext = {
  github: {
    event_name: "merge_group",
    repository: "melodic-software/ci-workflows",
    workflow: "pr-require-checks",
    run_id: "42",
    event: {
      action: "checks_requested",
      merge_group: {
        head_ref: "refs/heads/gh-readonly-queue/main/pr-7-0123456789abcdef0123456789abcdef01234567",
        head_sha: "1".repeat(40),
        base_sha: "2".repeat(40),
      },
    },
  },
};

test("pr-require-checks.yml drops redundant push on main and keeps pull_request, merge_group, schedule, and workflow_dispatch", () => {
  const parsed = parseFile(ciWorkflowPath);
  assert.equal(parsed.on?.push, undefined);
  assert.ok(parsed.on?.pull_request);
  assert.ok(parsed.on?.merge_group);
  assert.ok(Array.isArray(parsed.on?.schedule) && parsed.on.schedule.length > 0);
  assert.ok("workflow_dispatch" in (parsed.on ?? {}));
  const { jobs } = parseFile(ciJobsPath);
  for (const [jobId, job] of [
    ["detect-changes", jobs["detect-changes"]],
    ["check-managed-files", jobs["check-managed-files"]],
    ["ci-status", parsed.jobs?.["ci-status"]],
  ]) {
    assert.equal(job?.["cache-mode"], "none", `${jobId} must set cache-mode: none`);
  }
});

test("the managed-files guard reads the live standards manifest", () => {
  const guard = parseFile(ciJobsPath).jobs["check-managed-files"].steps.find(
    (step) => step.uses === "$/.github/actions/check-managed-files",
  );
  assert.ok(guard);
  assert.equal(guard.with?.["standards-ref"], undefined);
});

test("every direct workflow job declares explicit cache-mode (read/none) except shared cache writers", () => {
  const workflowsDir = path.join(repositoryRoot, ".github", "workflows");
  const expectedRead = new Set([
    "_run-checks-single.yml#run-checks-single",
    "_run-repo-code-checks.yml#run-repo-code-checks",
  ]);
  const expectedWrite = new Set([
    "_pr-test-contracts.yml#test-contracts",
    "check-links-online.yml#check-links",
    "maintenance-file-recurring-issues.yml#file-dead-suppressions",
    "maintenance-scan-secrets-and-code.yml#scan",
    "pr-run-checks-dotnet-mutation.yml#run-mutation-tests",
    "pr-run-checks-go.yml#check-linux",
    "pr-run-checks-go.yml#check-windows",
    "pr-run-checks-go.yml#govulncheck",
    "run-checks.yml#run-checks",
  ]);
  const isSuppressedSave = (step, saveEnabled, envSaveCacheDisabled) =>
    !saveEnabled ||
    (envSaveCacheDisabled && /\.outputs\.should-save == 'true'/u.test(String(step.if ?? "")));
  const setupActionUsesCache = (uses, step) => {
    if (uses.startsWith("actions/setup-go@")) {
      return String(step.with?.cache ?? "true") !== "false";
    }
    if (uses.startsWith("actions/setup-dotnet@")) {
      return String(step.with?.cache ?? "false") !== "false";
    }
    return false;
  };
  const directStepCacheOps = (step, saveEnabled, envSaveCacheDisabled) => {
    const uses = String(step?.uses ?? "");
    if (uses.startsWith("actions/cache/restore@")) return ["restore"];
    if (uses.startsWith("actions/cache/save@")) {
      return isSuppressedSave(step, saveEnabled, envSaveCacheDisabled) ? [] : ["save"];
    }
    if (uses.startsWith("actions/cache@") || setupActionUsesCache(uses, step)) {
      return ["restore", "save"];
    }
    return [];
  };
  const childSavesAllowed = (step, saveEnabled) =>
    saveEnabled &&
    String(step.with?.["save-cache"] ?? "true") !== "false" &&
    !(
      step.uses === "$/.github/actions/setup-check-tool-cache" &&
      String(step.with?.mode ?? "restore") === "restore"
    );
  const compositeHonorsSaveCacheEnv = (steps) =>
    flattenSteps(steps).some(
      (step) =>
        String(step.run ?? "").includes("check-cached-asset.sh") &&
        String(step.env?.SAVE_CACHE ?? "") !== "true",
    );
  const collectLocalActionOps = (step, saveEnabled, envSaveCacheDisabled, seen) => {
    const uses = String(step?.uses ?? "");
    if (!uses.startsWith("$/.github/actions/")) return [];
    const actionPath = path.join(repositoryRoot, uses.slice(2), "action.yml");
    const childSaveEnabled = childSavesAllowed(step, saveEnabled);
    const key = `${actionPath}:${String(childSaveEnabled)}:${String(envSaveCacheDisabled)}`;
    if (seen.has(key) || !fs.existsSync(actionPath)) return [];
    const nextSeen = new Set(seen);
    nextSeen.add(key);
    const action = parseFile(actionPath);
    if (action.runs?.using !== "composite") return [];
    const childEnvSaveDisabled =
      envSaveCacheDisabled && compositeHonorsSaveCacheEnv(action.runs.steps);
    return collectCacheOps(action.runs.steps, {
      saveEnabled: childSaveEnabled,
      envSaveCacheDisabled: childEnvSaveDisabled,
      seen: nextSeen,
    });
  };
  const collectCacheOps = (
    steps,
    { saveEnabled = true, envSaveCacheDisabled = false, seen = new Set() } = {},
  ) =>
    flattenSteps(steps).flatMap((step) => [
      ...directStepCacheOps(step, saveEnabled, envSaveCacheDisabled),
      ...collectLocalActionOps(step, saveEnabled, envSaveCacheDisabled, seen),
    ]);
  for (const file of fs
    .readdirSync(workflowsDir)
    .filter((entry) => entry.endsWith(".yml"))
    .sort()) {
    const doc = parseFile(path.join(workflowsDir, file));
    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      if (job.uses) continue;
      const key = `${file}#${jobId}`;
      const ops = new Set(
        collectCacheOps(job.steps, {
          envSaveCacheDisabled: String(job.env?.SAVE_CACHE ?? "") === "false",
        }),
      );
      if (expectedWrite.has(key)) {
        assert.equal(job["cache-mode"], undefined, `${key} writes shared tool cache`);
      } else if (expectedRead.has(key)) {
        assert.equal(job["cache-mode"], "read", `${key} must set cache-mode: read`);
        assert.equal(
          ops.has("save"),
          false,
          `${key} sets cache-mode: read so it must not invoke cache saves`,
        );
      } else {
        assert.equal(job["cache-mode"], "none", `${key} must set cache-mode: none`);
        assert.equal(
          ops.size,
          0,
          `${key} sets cache-mode: none so it must not invoke cache ops (${[...ops].join(",")})`,
        );
      }
    }
  }
});

test("pr-require-checks.yml runs on merge_group checks_requested only", () => {
  assert.match(ciWorkflow, /^ {2}merge_group:\n {4}types: \[checks_requested\]$/mu);
});

test("on merge_group every aggregated lane and ci-status run in full", () => {
  const relevant = JSON.stringify(
    Object.fromEntries(
      [...ciJobs.matchAll(/\['(?<group>[a-z-]+)'\] != 'false'/gu)].map((match) => [
        match.groups.group,
        "true",
      ]),
    ),
  );
  const contexts = {
    ...mergeGroupContext,
    needs: {
      ci: { result: "success" },
      "detect-changes": { outputs: { "run-url": "", results: relevant, skipped: "" } },
    },
  };
  const gated = [];
  for (const name of [...aggregatedJobs, "ci", "ci-status"]) {
    const cond = jobCondition(jobBlock(name));
    if (cond) {
      const evaluated = evaluate(cond, contexts);
      if (typeof evaluated !== "boolean" || !evaluated) {
        gated.push(name);
      }
    }
  }
  assert.deepEqual(gated, []);
});

test("a draft pull request skips the contract and Go jobs, and CI Status still refuses it", () => {
  const { on: triggers, jobs: gateJobs } = parseFile(ciWorkflowPath);
  const { jobs } = parseFile(ciJobsPath);
  const { draft: draftPolicy, "options-json": options } = gateJobs["ci-status"].steps.find(
    ({ id }) => id === "report",
  ).with;
  const scopeOutputs = JSON.parse(options)["scope-outputs"];
  const draftSkippedJobs = ["test-contracts", "pr-run-checks-go"];
  const contextsFor = (eventName, event) => ({
    github: { event_name: eventName, event },
    needs: {
      ci: { result: "success", outputs: { skipped: "" } },
      "detect-changes": { outputs: { "run-url": "", skipped: "" } },
    },
  });
  const startedJobs = (contexts) =>
    draftSkippedJobs.filter((job) => evaluate(jobs[job].if, contexts));

  const draft = contextsFor("pull_request", { pull_request: { draft: true } });
  assert.deepEqual(startedJobs(draft), [], "these jobs run on a draft that CI Status refuses");
  assert.equal(evaluate(gateJobs["ci-status"].if, draft), true);
  assert.equal(draftPolicy, "refuse");
  for (const job of draftSkippedJobs) {
    assert.equal(
      evaluate(scopeOutputs[job], draft),
      true,
      `scope-outputs must keep ${job} required on a draft, so its skip never counts as a pass`,
    );
  }

  assert.ok(
    triggers.pull_request.types.includes("ready_for_review"),
    "marking a draft ready must start the skipped jobs",
  );
  for (const [eventName, event] of [
    ["pull_request", { pull_request: { draft: false } }],
    ["merge_group", mergeGroupContext.github.event],
    ["schedule", {}],
    ["workflow_dispatch", {}],
  ]) {
    assert.deepEqual(startedJobs(contextsFor(eventName, event)), draftSkippedJobs, eventName);
  }
});

test("on merge_group the advisory lanes stay off and no run shares a group", () => {
  const parsedCi = parseFile(ciWorkflowPath);
  assert.equal(
    parsedCi.concurrency?.group,
    `\${{ github.workflow }}-\${{ github.event.pull_request.number || github.run_id }}`,
  );
  assert.equal(
    evaluate(
      "format('{0}-{1}', github.workflow, github.event.pull_request.number || github.run_id)",
      mergeGroupContext,
    ),
    "pr-require-checks-42",
  );
  const reviewWorkflow = parseFile(reviewWorkflowPath);
  assert.equal(
    "merge_group" in (reviewWorkflow.on ?? {}),
    false,
    "on-pull-request-review.yml must stay off merge_group",
  );
});

test("the advisory lanes stay out of ci-status", () => {
  for (const job of ["pr-pipeline"]) {
    assert.ok(!aggregatedJobs.includes(job), `ci-status waits on ${job}`);
    for (const text of [ciWorkflow, ciJobs]) {
      assert.doesNotMatch(text, new RegExp(`^ {2}${job}:$`, "mu"));
      assert.doesNotMatch(text, new RegExp(`needs\\.${job}\\.result`, "u"));
    }
  }
});

test("on-pull-request-review.yml scopes concurrency after eligibility, drops dead pull_request_target, and routes pull_request and workflow_dispatch through resolve-review-trigger", async () => {
  const { evaluateReviewTrigger } = await import(
    pathToFileURL(
      path.join(repositoryRoot, ".github/actions/resolve-pr-review-trigger/resolve.mjs"),
    ).href
  );
  const reviewWorkflow = parseFile(reviewWorkflowPath);
  assert.equal(reviewWorkflow.concurrency, undefined);
  const reviewJob = reviewWorkflow.jobs?.["review-pull-request"];
  assert.ok(reviewJob);
  assert.equal(reviewJob.concurrency?.["cancel-in-progress"], true);
  assert.match(
    String(reviewJob.concurrency?.group ?? ""),
    /needs\.resolve-review-trigger\.outputs\.pr-number \|\| github\.event\.pull_request\.number/u,
  );
  assert.equal(
    reviewJob.uses,
    "melodic-software/ci-workflows/.github/workflows/review-pull-request.yml@v1",
  );
  assert.equal(reviewWorkflow.jobs["verify-trigger"], undefined);
  assert.deepEqual(reviewJob.needs, ["resolve-review-trigger"]);
  assert.ok(reviewWorkflow.on?.pull_request?.types?.includes("edited"));
  assert.equal(reviewWorkflow.on?.pull_request_target, undefined);
  assert.equal(reviewWorkflow.on?.workflow_dispatch?.inputs?.["head-sha"]?.required, false);
  const resolveJob = reviewWorkflow.jobs?.["resolve-review-trigger"];
  assert.ok(resolveJob);
  assert.equal(resolveJob.uses, "$/.github/workflows/pr-review-resolve-trigger.yml");
  assert.equal(
    reviewJob.with?.["pr-number"],
    `\${{ needs.resolve-review-trigger.outputs.pr-number }}`,
  );
  assert.equal(
    reviewJob.with?.["head-sha"],
    `\${{ needs.resolve-review-trigger.outputs.head-sha }}`,
  );
  assert.equal(
    String(reviewJob.if ?? "").trim(),
    `\${{ !cancelled() && needs.resolve-review-trigger.outputs.proceed == 'true' }}`,
  );

  const prEdited = (changes) =>
    evaluateReviewTrigger({
      eventName: "pull_request",
      ref: "refs/heads/feat",
      repository: "melodic-software/ci-workflows",
      repositoryId: "1",
      payload: {
        action: "edited",
        changes,
        sender: { id: 1, login: "kyle-sexton" },
        pull_request: {
          number: 42,
          state: "open",
          draft: false,
          labels: [],
          user: { id: 1, login: "kyle-sexton" },
          author_association: "MEMBER",
          base: { ref: "main", repo: { default_branch: "main" } },
          head: {
            ref: "feat",
            sha: "a".repeat(40),
            repo: { full_name: "melodic-software/ci-workflows", id: 1 },
          },
        },
      },
    });
  assert.equal(prEdited({}).proceed, false);
  assert.equal(prEdited({ base: { ref: { from: "main" } } }).proceed, true);

  const dependabotHead = {
    ref: "dependabot/npm/a",
    sha: "b".repeat(40),
    repo: { full_name: "melodic-software/ci-workflows", id: 1 },
  };
  assert.equal(
    evaluateReviewTrigger({
      eventName: "pull_request",
      repository: "melodic-software/ci-workflows",
      repositoryId: "1",
      payload: {
        action: "opened",
        sender: { login: "dependabot[bot]" },
        pull_request: {
          number: 43,
          state: "open",
          draft: false,
          labels: [],
          user: { login: "dependabot[bot]" },
          head: dependabotHead,
        },
      },
    }).proceed,
    false,
  );
  const { DEPENDABOT_USER_ID } = await import("#automation-core/code-hosting");
  const dependabotTarget = ({ userId = DEPENDABOT_USER_ID, baseRef = "main" } = {}) =>
    evaluateReviewTrigger({
      eventName: "pull_request_target",
      repository: "melodic-software/ci-workflows",
      repositoryId: "1",
      trustedIds: new Set([DEPENDABOT_USER_ID]),
      payload: {
        action: "opened",
        repository: { default_branch: "main" },
        sender: { id: userId, login: "dependabot[bot]" },
        pull_request: {
          number: 43,
          state: "open",
          draft: false,
          labels: [],
          user: { id: userId, login: "dependabot[bot]" },
          base: { ref: baseRef, repo: { default_branch: "main" } },
          head: dependabotHead,
        },
      },
    });
  assert.equal(dependabotTarget().proceed, true);
  assert.equal(dependabotTarget({ userId: 12345 }).proceed, false);
  assert.equal(dependabotTarget({ baseRef: "release/v1" }).proceed, false);
  const dispatch = (verifyProceed) =>
    evaluateReviewTrigger({
      eventName: "workflow_dispatch",
      ref: "refs/heads/main",
      verifyProceed,
      inputPrNumber: "99",
    });
  assert.equal(dispatch("true").needsHeadLookup, true);
  for (const verdict of ["false", "", undefined]) {
    assert.deepEqual(dispatch(verdict), { proceed: false, reason: "trigger-not-verified" });
  }
});

const ciStatusCompositePath = path.join(
  repositoryRoot,
  ".github",
  "actions",
  "pr-require-checks/report-ci-status",
  "action.yml",
);
const ciStatusComposite = fs.readFileSync(ciStatusCompositePath, "utf8");
const compositeSteps = ciStatusComposite
  .slice(ciStatusComposite.search(/^ {2}steps:$/mu))
  .split(/^ {4}- /mu)
  .slice(1);
const compositeStep = (uses) => {
  const step = compositeSteps.find((candidate) =>
    candidate.includes(`uses: $/.github/actions/pr-require-checks/${uses}\n`),
  );
  assert.ok(step !== undefined, `the report-ci-status composite has no ${uses} step`);
  return step;
};

test("the ci-status job runs report-ci-status with read-only permissions and pure lane aggregation", () => {
  const ciStatusJob = ciWorkflow.slice(ciWorkflow.search(/^ {2}ci-status:$/mu));
  assert.match(ciStatusJob, /^ {6}contents: read$/mu);
  assert.doesNotMatch(ciStatusJob, /^ {6}(?:statuses|pull-requests|actions): write$/mu);
  assert.match(
    ciStatusJob,
    /^ {8}uses: \$\/\.github\/actions\/pr-require-checks\/report-ci-status$/mu,
  );
  assert.doesNotMatch(ciStatusJob, /pr-require-checks\/(?:check-contract|aggregate-results)/u);
  assert.doesNotMatch(ciStatusJob, /treat-skipped-as/u);
  const timeoutMinutes = Number(
    /^ {4}timeout-minutes: (?<minutes>\d+)$/mu.exec(ciStatusJob)?.groups?.minutes,
  );
  assert.ok(Number.isInteger(timeoutMinutes), "ci-status has no timeout-minutes");
  assert.ok(
    aggregatedJobs.includes("check-managed-files"),
    "ci-status must wait on check-managed-files",
  );
  assert.match(
    ciStatusJob,
    /^ {10}results: \$\{\{ needs\.ci\.outputs\.jobs \|\| toJSON\(needs\) \}\}$/mu,
    "ci-status must pass every lane by name",
  );
  assert.equal(parseFile(ciJobsPath).on.workflow_call.outputs.jobs.value, "${{ toJSON(jobs) }}");
  const aggAction = parseWorkflow(ciStatusAction);
  assert.equal(aggAction.runs.steps.length, 1);
});

test("ci-status passes a skipped lane only when change detection or the event explains it", () => {
  const { jobs, on: triggers } = parseFile(ciJobsPath);
  assert.equal(
    triggers.workflow_call.outputs.skipped.value,
    "${{ jobs.detect-changes.outputs.skipped }}",
  );
  const optionsTemplate =
    parseFile(ciWorkflowPath).jobs["ci-status"].steps[0].with["options-json"].toString();
  const parsedOptions = JSON.parse(optionsTemplate);
  assert.equal(parsedOptions["earlier-pass-job"], "detect-changes");
  const scopeOutputs = parsedOptions["scope-outputs"];
  for (const [lane, expression] of Object.entries(scopeOutputs)) {
    const condition = expression
      .replace("${{ ", "")
      .replace(" }}", "")
      .replace("needs.ci.outputs.skipped", "needs.detect-changes.outputs.skipped");
    assert.equal(
      jobs[lane].if,
      `\${{ !cancelled() && !github.event.pull_request.draft && needs.detect-changes.outputs.run-url == '' && ${condition} }}`,
      lane,
    );
  }

  const directory = makeTemporaryDirectory("ci-status-");
  const lanes = aggregatedJobs;
  const resolve = ({ skippedLanes, skipped, event, detection }) => {
    const needs = Object.fromEntries(
      lanes.map((lane) => [lane, { result: skippedLanes.includes(lane) ? "skipped" : "success" }]),
    );
    needs["detect-changes"].result = detection ?? "success";
    needs["detect-changes"].outputs = { skipped };
    const options = optionsTemplate.replaceAll(/\$\{\{ (.+?) \}\}/gu, (_, expression) =>
      String(evaluate(expression, { needs: { ci: { outputs: { skipped } } } })),
    );
    const output = path.join(directory, "output");
    fs.writeFileSync(output, "");
    execFileSync("bash", [path.join(path.dirname(ciStatusCompositePath), "resolve-options.sh")], {
      env: {
        ...process.env,
        GITHUB_OUTPUT: output,
        EVENT_NAME: event ?? "pull_request",
        RESULTS: JSON.stringify(needs),
        OPTIONS_JSON: options,
      },
    });
    const resolved = fs.readFileSync(output, "utf8");
    assert.match(resolved, /^treat-skipped-as=fail$/mu);
    return [...resolved.matchAll(/([\w-]+)=skipped\b/gu)].map(([, lane]) => lane);
  };

  const everyScope = `,${[...ciJobs.matchAll(/^ {12}([\w-]+):$/gmu)].map(([, scope]) => scope).join(",")},`;
  const gated = lanes.filter((lane) => Object.hasOwn(scopeOutputs, lane));
  assert.deepEqual(resolve({ skippedLanes: gated, skipped: everyScope }), []);
  assert.deepEqual(resolve({ skippedLanes: gated, skipped: "" }), gated);
  assert.deepEqual(
    resolve({
      skippedLanes: gated,
      skipped: everyScope,
      detection: "failure",
    }),
    gated,
  );
  for (const [lane, scope] of [
    ["test-contracts", "python"],
    ["pr-run-checks-go", "go"],
  ]) {
    assert.deepEqual(
      resolve({
        skippedLanes: gated,
        skipped: everyScope.replace(`,${scope},`, ","),
      }),
      [lane],
    );
  }

  const managed = { skippedLanes: ["check-managed-files"], skipped: "" };
  for (const event of ["pull_request", "merge_group"]) {
    assert.deepEqual(resolve({ ...managed, event }), ["check-managed-files"]);
  }
  for (const event of ["schedule", "workflow_dispatch"]) {
    assert.deepEqual(resolve({ ...managed, event }), []);
  }
  assert.deepEqual(resolve({ skippedLanes: ["pr-run-checks"], skipped: everyScope }), [
    "pr-run-checks",
  ]);
});

test("the report-ci-status composite runs draft policy and pure lane aggregation without check-contract or carry-forward", () => {
  assert.doesNotMatch(
    ciStatusComposite,
    /uses: \$\/\.github\/actions\/pr-require-checks\/check-contract\n/u,
  );
  assert.doesNotMatch(ciStatusComposite, /build-aggregate-options\.sh/u);
  const draft = ciStatusComposite.indexOf('run: bash "$GITHUB_ACTION_PATH/draft.sh"');
  const aggregate = ciStatusComposite.indexOf(
    "uses: $/.github/actions/pr-require-checks/aggregate-results\n",
  );
  assert.ok(draft !== -1 && aggregate !== -1 && draft < aggregate);
  const aggregateStep = compositeStep("aggregate-results");
  assert.match(aggregateStep, /^ {6}if: \$\{\{ !cancelled\(\) \}\}$/mu);
  assert.match(ciStatusComposite, /^ {2}draft:\n(?: {4}.*\n)*? {4}default: allow$/mu);
  assert.match(ciStatusComposite, /^ {2}fail-on-draft:\n(?: {4}.*\n)*? {4}default: 'true'$/mu);
  assert.match(ciStatusComposite, /^ {2}options-json:\n(?: {4}.*\n)*? {4}default: '\{\}'$/mu);
  const parsedReport = parseWorkflow(ciStatusComposite);
  for (const retired of ["step-name", "exempt-authors", "token"]) {
    assert.equal(
      parsedReport.inputs?.[retired],
      undefined,
      `retired report-ci-status input ${retired} must stay deleted`,
    );
  }
  assert.equal(
    parsedReport.outputs?.contract,
    undefined,
    "retired report-ci-status output contract must stay deleted",
  );
  const failDraftIdx = ciStatusComposite.indexOf("- name: Fail on the draft policy");
  assert.ok(
    failDraftIdx > aggregate,
    "Fail on the draft policy step must run after aggregate-results",
  );
});

test("pr-require-checks.yml consolidates the hygiene composites into the checks reusable", async () => {
  assert.match(ciJobs, /^ {2}pr-run-checks:$/mu);
  assert.match(ciJobs, /^ {4}uses: \$\/\.github\/workflows\/run-checks\.yml$/mu);

  // A called workflow cannot elevate permissions, so the caller grants pull-requests: read
  // (https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows).
  const checksJob = ciJobs.slice(
    ciJobs.search(/^ {2}pr-run-checks:$/mu),
    ciJobs.search(/^ {2}check-managed-files:$/mu),
  );
  assert.match(checksJob, /^ {6}contents: read$/mu);
  assert.match(checksJob, /^ {6}pull-requests: read$/mu);
  const resolverDirectory = path.join(repositoryRoot, ".github/actions/resolve-run-checks-options");
  const { resolveRunChecksOptions } = await import(
    pathToFileURL(path.join(resolverDirectory, "resolve.ts")).href
  );
  const { readCheckDefaults } = await import(
    pathToFileURL(path.join(resolverDirectory, "check-defaults.ts")).href
  );
  const resolved = resolveRunChecksOptions({
    rootDir: repositoryRoot,
    optionsJson: parseWorkflow(ciJobs).jobs["pr-run-checks"].with["options-json"],
  });
  assert.equal(resolved["comment-lint"], "true");
  assert.equal(resolved.biome, "true");
  assert.equal(resolved["managed-files-guard"], "false");
  assert.equal(resolved.zizmor, "true");
  for (const tool of ["ruff", "knip"]) {
    assert.equal(
      resolved[`${tool}-mode`],
      readCheckDefaults().staticAnalysis.mode,
      "this repository exempts no tool from the shared mode",
    );
  }

  for (const job of [
    "hygiene",
    "editorconfig",
    "exec-bit",
    "machine-specific-paths",
    "eol-renormalize",
    "comment-hygiene",
    "typos",
    "gitleaks",
    "markdown",
    "links",
    "psscriptanalyzer",
    "check-markdown-references",
    "check-python",
    "biome",
    "check-dotnet",
    "actionlint",
    "check-schemas",
    "check-workflow-naming",
    "shfmt",
    "zizmor-fleet-check",
  ]) {
    assert.doesNotMatch(ciJobs, new RegExp(`^ {2}${job}:$`, "mu"));
  }

  assert.ok(aggregatedJobs.includes("pr-run-checks"));
  for (const lane of [
    "hygiene",
    "editorconfig",
    "exec-bit",
    "comment-hygiene",
    "typos",
    "gitleaks",
    "markdown",
    "links",
  ]) {
    assert.doesNotMatch(ciWorkflow, new RegExp(`needs\\.${lane}\\.result`, "u"));
  }

  const testContractsWorkflow = fs.readFileSync(
    path.join(repositoryRoot, ".github", "workflows", "_pr-test-contracts.yml"),
    "utf8",
  );
  const parsedCiWorkflow = parseFile(ciJobsPath);
  const parsedTestContracts = parseWorkflow(testContractsWorkflow);
  assert.equal(
    parsedCiWorkflow.jobs?.["test-contracts"]?.uses,
    "$/" + ".github/workflows/_pr-test-contracts.yml",
  );
  assert.equal(parsedTestContracts.jobs?.["test-contracts"]?.["runs-on"], "ubuntu-24.04-arm");
});

function yamlFilesUnder(directory) {
  return execFileSync("git", ["-C", directory, "ls-files", "-z"], {
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => /\.ya?ml$/u.test(file))
    .map((file) => path.join(directory, file))
    .sort();
}

const movingLabels = /\b(?:ubuntu|windows)-latest\b/u;

test("the label check reads tracked files, not packages installed under .github", () => {
  const root = makeTemporaryDirectory("ci-fanout-labels-");
  for (const file of [
    ".github/workflows/tracked.yml",
    ".github/actions/pkg/node_modules/dep/.github/workflows/ci.yml",
  ]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), "runs-on: ubuntu-latest\n");
  }
  execFileSync("git", ["-C", root, "init", "-q"]);
  execFileSync("git", ["-C", root, "add", ".github/workflows/tracked.yml"]);
  const githubRoot = path.join(root, ".github");
  const offenders = yamlFilesUnder(githubRoot)
    .filter((file) => movingLabels.test(fs.readFileSync(file, "utf8")))
    .map((file) => path.relative(githubRoot, file));
  assert.deepEqual(offenders, [path.join("workflows", "tracked.yml")]);
});

test("hosted workflow contracts use explicit GA operating-system labels", () => {
  const githubRoot = path.join(repositoryRoot, ".github");
  const files = yamlFilesUnder(githubRoot);
  assert.ok(files.length > 0, "the .github tree must not be empty");
  for (const file of files) {
    assert.doesNotMatch(
      fs.readFileSync(file, "utf8"),
      movingLabels,
      `${path.relative(githubRoot, file)} uses a moving hosted image label`,
    );
  }
});

test("reusable workflows never recommend broad secret inheritance", () => {
  const workflowsRoot = path.join(repositoryRoot, ".github", "workflows");
  const files = yamlFilesUnder(workflowsRoot);
  assert.ok(files.length > 0, "the workflows directory must not be empty");
  for (const file of files) {
    assert.doesNotMatch(
      fs.readFileSync(file, "utf8"),
      /\bsecrets:\s*inherit\b/u,
      `${path.relative(workflowsRoot, file)} recommends broad secret inheritance`,
    );
  }
});

test("root CI runs this repository's own test suite in a gating lane", () => {
  const laneStart = ciJobs.indexOf("\n  test-contracts:");
  const laneEnd = ciJobs.indexOf("\n  pr-run-checks-go:");
  assert.ok(
    laneStart !== -1 && laneEnd > laneStart,
    "_ci.yml must declare the test-execution lane before the Go lane",
  );
  const lane = ciJobs.slice(laneStart, laneEnd);
  assert.match(lane, /uses: \$\/\.github\/workflows\/_pr-test-contracts\.yml/u);
  assert.ok(aggregatedJobs.includes("test-contracts"));
  assert.match(
    ciJobs,
    /^ {12}selector-contract:\n {14}\.github\/\*\*$/mu,
    "the lane's path filter must admit a .github/scripts change",
  );
});
