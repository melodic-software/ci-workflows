"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { before, test } = require("node:test");
const { setTimeout: sleep } = require("node:timers/promises");
const { pathToFileURL } = require("node:url");

const { commitFiles, git } = require("./git-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { zipOf } = require("./zip-fixtures.cjs");

const load = (file) => import(pathToFileURL(path.join(__dirname, file)).href);
const REPOSITORY = "melodic-software/demo";
const CALLER = ".github/workflows/on-pull-request-review.yml";
const SHARED = "melodic-software/ci-workflows/.github/workflows/review-pull-request.yml@main";
const RESOLVE_CHECK = "Review Pull Request / Resolve PR Context / Resolve";
const DIGEST = "d".repeat(64);
const PASS = { verdict: "pass", provenance: "", findings_count: 0, partitions: [] };

const byName = (a, b) => a.localeCompare(b);

let history;
before(() => {
  const root = makeTemporaryDirectory("read-order-");
  const origin = path.join(root, "origin.git");
  const cwd = path.join(root, "work");
  fs.mkdirSync(origin);
  fs.mkdirSync(cwd);
  git(origin, "init", "--bare", "--quiet");
  git(cwd, "init", "--quiet", "--initial-branch=main");
  git(cwd, "remote", "add", "origin", origin);
  const base = commitFiles(cwd, { [CALLER]: `jobs:\n  review:\n    uses: ${SHARED}\n` });
  git(cwd, "push", "--quiet", "origin", "main");
  const reviewed = commitFiles(cwd, { "a.ts": "1\n" });
  const untrusted = commitFiles(cwd, { [CALLER]: "on: push\n" });
  const head = commitFiles(cwd, { [CALLER]: `jobs:\n  review:\n    uses: ${SHARED}\n` });
  history = { cwd, base, reviewed, untrusted, head };
});

function makeShallowCheckout({ failedFetch = 0 } = {}) {
  const root = makeTemporaryDirectory("read-order-shallow-");
  const origin = path.join(root, "origin");
  const cwd = path.join(root, "work");
  fs.mkdirSync(origin);
  fs.mkdirSync(cwd);
  git(origin, "init", "--quiet", "--initial-branch=main");
  for (const setting of ["allowFilter", "allowAnySHA1InWant"]) {
    git(origin, "config", `uploadpack.${setting}`, "true");
  }
  const runBase = commitFiles(origin, { [CALLER]: `jobs:\n  review:\n    uses: ${SHARED}\n` });
  const mergeBase = commitFiles(origin, { "main.ts": "1\n" });
  const base = commitFiles(origin, { "main.ts": "2\n" });
  git(origin, "checkout", "--quiet", "-b", "feat/demo", mergeBase);
  const reviewed = commitFiles(origin, { "a.ts": "1\n" });
  const head = commitFiles(origin, { "a.ts": "2\n" });
  git(cwd, "init", "--quiet");
  git(cwd, "remote", "add", "origin", `file://${origin}`);
  git(cwd, "fetch", "--quiet", "--depth=1", "origin", base);
  git(cwd, "fetch", "--quiet", "--depth=1", "--filter=blob:none", "origin", head, mergeBase);
  const log = path.join(root, "requests");
  const upload = path.join(root, "upload-pack.sh");
  fs.writeFileSync(log, "");
  fs.writeFileSync(
    upload,
    `#!/bin/sh\necho >>"${log}"\n[ "$(wc -l <"${log}")" -ne ${failedFetch} ] || exit 1\nexec git-upload-pack "$@"\n`,
    { mode: 0o755 },
  );
  git(cwd, "config", "remote.origin.uploadpack", upload);
  const countRequests = () => fs.readFileSync(log, "utf8").length;
  return { commits: { cwd, base, mergeBase, runBase, reviewed, head }, countRequests };
}

function runOf({
  id,
  event = "workflow_run",
  trusted = true,
  conclusion = "success",
  ofBase,
  reviewed = history.reviewed,
}) {
  const repository = { full_name: REPOSITORY };
  const isOfBase = event === "workflow_run";
  return {
    id,
    run_attempt: 1,
    path: CALLER,
    event,
    status: "completed",
    conclusion,
    head_branch: isOfBase ? "main" : "feat/demo",
    head_sha:
      (isOfBase && trusted && (ofBase ?? history.base)) ||
      history[trusted ? "reviewed" : "untrusted"],
    display_title: `PR review ${reviewed}`,
    repository,
    head_repository: repository,
    referenced_workflows: [{ path: SHARED }],
  };
}

const stateOf = (id, changes) => ({
  schema_version: 2,
  repository: REPOSITORY,
  pr_number: 7,
  run_id: id,
  run_attempt: 1,
  round: 1,
  base_ref: "main",
  base_sha: history.base,
  merge_base: history.base,
  head_sha: history.reviewed,
  origin_security_reviewed_sha: history.reviewed,
  merge_risk_tier: "low",
  policy_digest: DIGEST,
  code_review: PASS,
  security_review: PASS,
  ...changes,
});

async function loadFrom(
  runs,
  {
    delays = {},
    faults = {},
    headRef = "feat/demo",
    stagedHeadRef,
    baseTag,
    commits = { ...history, mergeBase: history.base },
  } = {},
) {
  const { loadStateOfAncestorReview } = await load("automation-pr-review-runs.mjs");
  const numbered = runs.map((run, index) => ({ id: 9 - index, ...run }));
  const calls = [];
  const open = new Set();
  const together = {};
  const byId = (id) => numbered.find((run) => run.id === id);
  const answer = async (kind, id, data) => {
    const name = `${kind} ${id}`;
    calls.push(name);
    open.add(name);
    together[name] = [...open];
    await sleep(delays[name] ?? 1);
    open.delete(name);
    if (faults[name]) throw Object.assign(new Error(name), { status: faults[name] });
    return { data };
  };
  const searches = [];
  const search = (name, data) => {
    searches.push(name);
    if (faults[name]) throw Object.assign(new Error(name), { status: faults[name] });
    return data;
  };
  let asked = 0;
  const actions = {
    listWorkflowRunsForRepo: async ({ branch }) =>
      search("runs of head", {
        data: {
          workflow_runs: numbered
            .map(runOf)
            .filter((run) => run.head_branch === branch && run.event !== "workflow_run"),
        },
      }),
    listWorkflowRuns: async ({ event }) =>
      search(`runs of ${event}`, {
        data: { workflow_runs: numbered.map(runOf).filter((run) => run.event === event) },
      }),
    listWorkflowRunArtifacts: ({ run_id: id }) => {
      const { artifact = "state" } = byId(id);
      const artifacts = artifact ? [{ id, name: `automation-review-${artifact}-7-${id}-1` }] : [];
      return answer("list", id, { artifacts });
    },
    listJobsForWorkflowRunAttempt: ({ run_id: id }) =>
      answer("jobs", id, { jobs: [{ id: 1, run_id: id, run_attempt: 1, conclusion: "success" }] }),
    downloadArtifact: ({ artifact_id: id }) =>
      answer(
        "download",
        id,
        zipOf("review-state.json", JSON.stringify(stateOf(id, byId(id).state))),
      ),
  };
  const listForRef = ({ ref, check_name: name }) => {
    asked += 1;
    const check = (run) => ({
      name: RESOLVE_CHECK,
      status: "completed",
      conclusion: "success",
      head_sha: ref,
      app: { slug: "github-actions" },
      details_url: `https://github.com/${REPOSITORY}/actions/runs/${run.id}/job/1`,
    });
    return answer(name ? "resolve-check" : "checks", asked, { check_runs: numbered.map(check) });
  };
  const entry = { baseRefName: "main", baseChanges: { nodes: [] } };
  const { cwd, base, mergeBase, head } = commits;
  const temporary = makeTemporaryDirectory("read-order-temp-");
  if (stagedHeadRef !== undefined) {
    fs.writeFileSync(
      path.join(temporary, "pr-meta.json"),
      JSON.stringify({ headRef: stagedHeadRef }),
    );
  }
  const pulls = { pageInfo: {}, nodes: [{ ...entry, number: 7 }] };
  const otherPulls = { pageInfo: {}, nodes: [{ ...entry, baseRefName: "release", number: 8 }] };
  const notes = [];
  const result = await loadStateOfAncestorReview({
    github: {
      graphql: async (query, { number, head: name }) =>
        search(["history", number && "pull", name].filter(Boolean).join(" "), {
          repository: {
            ...(query.includes("baseTag") && { baseTag }),
            ...(number && { pullRequest: { ...entry, headRefName: "feat/demo" } }),
            ...(name && { pullRequests: name === "feat/demo" ? pulls : otherPulls }),
          },
        }),
      rest: { actions, checks: { listForRef } },
    },
    context: { repo: { owner: "melodic-software", repo: "demo" } },
    core: { info: (note) => notes.push(note), warning: (note) => notes.push(note) },
    env: { GITHUB_HEAD_REF: headRef, GITHUB_RUN_ID: "99", RUNNER_TEMP: temporary },
    inputs: {
      repository: REPOSITORY,
      eventName: "workflow_run",
      prNumber: 7,
      headSha: head,
      baseSha: base,
      baseRef: "main",
      mergeBase,
      policyDigest: DIGEST,
    },
    cwd,
    gitEnv: process.env,
  });
  await sleep(5);
  return {
    used: result.state?.run_id ?? null,
    releasable: result.releasable,
    calls: calls.toSorted(byName),
    searches,
    together,
    notes: notes.join("\n"),
  };
}

const USABLE = {};
const NO_ARTIFACT = { artifact: "" };
const SLOW_FIRST = { "list 9": 40, "jobs 9": 40, "resolve-check 1": 40, "download 9": 40 };

test("the list, checks and jobs of the newest run start together, and the lists of the next two follow", async () => {
  const { used, calls, together } = await loadFrom([NO_ARTIFACT, NO_ARTIFACT, USABLE, USABLE], {
    delays: { "jobs 9": 20, "resolve-check 1": 20, "list 8": 20, "list 7": 20 },
  });
  assert.equal(used, 7);
  assert.deepEqual(together["jobs 9"].toSorted(byName), ["jobs 9", "list 9", "resolve-check 1"]);
  assert.ok(together["list 7"].includes("jobs 9") && together["list 7"].includes("list 8"));
  assert.deepEqual(calls, [
    "download 7",
    "jobs 7",
    "jobs 8",
    "jobs 9",
    "list 7",
    "list 8",
    "list 9",
    "resolve-check 1",
    "resolve-check 2",
    "resolve-check 3",
  ]);
});

test("the newest usable run wins, also when its answers arrive last", async () => {
  const { used, calls } = await loadFrom([USABLE, USABLE, USABLE, USABLE], { delays: SLOW_FIRST });
  assert.equal(used, 9);
  assert.deepEqual(calls, [
    "download 9",
    "jobs 9",
    "list 7",
    "list 8",
    "list 9",
    "resolve-check 1",
  ]);
});

test("an earlier run with another policy ends the search, also when its answers arrive last", async () => {
  const otherPolicy = { state: { policy_digest: "e".repeat(64) } };
  const { used, calls } = await loadFrom([otherPolicy, USABLE], { delays: SLOW_FIRST });
  assert.equal(used, null);
  assert.ok(!calls.includes("download 8"));
});

test("a run that fails the check of its workflow is not used, although its list was read early", async () => {
  const untrusted = { trusted: false };
  const first = await loadFrom([untrusted, USABLE]);
  assert.equal(first.used, 8);
  assert.ok(!first.calls.some((call) => call.endsWith(" 9")));
  const second = await loadFrom([NO_ARTIFACT, untrusted, USABLE]);
  assert.equal(second.used, 7);
  assert.ok(!second.calls.includes("jobs 8") && !second.calls.includes("download 8"));
});

for (const late of [{}, SLOW_FIRST]) {
  const when = late === SLOW_FIRST ? "late" : "at once";
  test(`a read of the newest run that fails ${when} ends in a full review, never in an older state`, async () => {
    for (const read of ["list 9", "jobs 9", "resolve-check 1", "download 9"]) {
      const broken = await loadFrom([USABLE, USABLE], { delays: late, faults: { [read]: 502 } });
      assert.equal(broken.used, null, read);
      assert.equal(broken.releasable, true, read);
      assert.match(broken.notes, new RegExp(`full review: ${read}`, "u"));
      const refused = await loadFrom([USABLE, USABLE], { delays: late, faults: { [read]: 403 } });
      assert.deepEqual([refused.used, refused.releasable], [null, false], read);
    }
  });
}

test("the failed list of a later run counts only when that run is judged", async () => {
  for (const status of [403, 502]) {
    const faults = { "list 8": status };
    const unread = await loadFrom([USABLE, USABLE], { faults });
    assert.deepEqual([unread.used, unread.releasable, unread.notes], [9, true, ""]);
    const judged = await loadFrom([NO_ARTIFACT, USABLE, USABLE], { faults });
    assert.deepEqual([judged.used, judged.releasable], [null, status !== 403]);
  }
});

test("a failed list hides the failures of the reads that started with it", async () => {
  const faults = { "list 9": 502, "jobs 9": 403, "resolve-check 1": 403 };
  const { used, releasable, notes } = await loadFrom([USABLE], {
    faults,
    delays: { "list 9": 20 },
  });
  assert.deepEqual([used, releasable], [null, true]);
  assert.match(notes, /full review: list 9/u);
});

test("when the list asks for other checks than expected, they are read again and no list is read early", async () => {
  const held = { event: "pull_request", artifact: "nonpass-state" };
  const { used, calls } = await loadFrom([held, USABLE, USABLE]);
  assert.equal(used, 9);
  assert.deepEqual(calls, ["checks 1", "download 9", "jobs 9", "list 9", "resolve-check 2"]);
});

const RUN_LISTS = ["runs of head", "runs of workflow_dispatch", "runs of workflow_run"];

test("a staged branch name saves a question only when it is the live name", async () => {
  const ask = (stagedHeadRef, faults) =>
    loadFrom([USABLE], { headRef: "", stagedHeadRef, baseTag: null, faults });
  const same = await ask("feat/demo");
  assert.deepEqual([same.used, same.searches], [9, ["history pull feat/demo", ...RUN_LISTS]]);
  for (const [staged, first] of [
    ["feat/old", "history pull feat/old"],
    ["", "history pull"],
    [undefined, "history pull"],
  ]) {
    const renamed = await ask(staged);
    assert.deepEqual(renamed.searches, [first, "history feat/demo", ...RUN_LISTS]);
    assert.equal(renamed.used, 9);
    const broken = await ask(staged, { "history feat/demo": 502 });
    assert.deepEqual([broken.used, broken.releasable], [null, false]);
    assert.deepEqual(broken.searches, [first, "history feat/demo"]);
  }
});

test("each failed read of the search ends in a full review", async () => {
  for (const status of [403, 502]) {
    for (const read of ["history pull feat/demo", ...RUN_LISTS]) {
      const { used, releasable, calls, searches, notes } = await loadFrom([USABLE], {
        faults: { [read]: status },
        headRef: "",
        stagedHeadRef: "feat/demo",
        baseTag: null,
      });
      const isHistory = read.startsWith("history");
      assert.deepEqual([used, releasable], [null, !isHistory && status !== 403], read);
      assert.deepEqual(calls, [], read);
      assert.equal(searches.length, isHistory ? 1 : 4, read);
      assert.match(notes, new RegExp(read, "u"));
    }
  }
});

test("a tag with the name of the base stops the reuse, and without an answer git asks for it", async () => {
  const tagged = await loadFrom([USABLE], { baseTag: { id: "REF" } });
  assert.deepEqual([tagged.used, tagged.calls], [null, []]);
  const ask = async (baseTag, failedFetch) => {
    const { commits, countRequests } = makeShallowCheckout({ failedFetch });
    const run = { ofBase: commits.base, reviewed: commits.reviewed };
    const state = { base_sha: commits.base, merge_base: commits.mergeBase };
    const reviewed = { head_sha: commits.reviewed, origin_security_reviewed_sha: commits.reviewed };
    const { used } = await loadFrom([{ ...run, state: { ...state, ...reviewed } }], {
      baseTag,
      commits,
    });
    return [used, countRequests()];
  };
  assert.deepEqual(await ask(null), [9, 1]);
  assert.deepEqual(await ask(undefined), [9, 2]);
  assert.deepEqual(await ask(undefined, 2), [null, 2]);
});

test("the history of the base brings the commit of the run, and each failed fetch stops the reuse", async () => {
  const load = async (failedFetch, pickRun = ({ runBase }) => runBase) => {
    const { commits, countRequests } = makeShallowCheckout({ failedFetch });
    const { base, mergeBase, reviewed } = commits;
    const state = {
      base_sha: base,
      merge_base: mergeBase,
      head_sha: reviewed,
      origin_security_reviewed_sha: reviewed,
    };
    const run = { ofBase: pickRun(commits), reviewed, state };
    const { used, calls } = await loadFrom([run], { baseTag: null, commits });
    return { used, calls: calls.length, requests: countRequests() };
  };
  assert.deepEqual(await load(0), { used: 9, calls: 4, requests: 2 });
  assert.deepEqual(await load(1), { used: null, calls: 0, requests: 1 });
  assert.deepEqual(await load(2), { used: null, calls: 0, requests: 2 });
  const elsewhere = await load(0, ({ reviewed }) => reviewed);
  assert.deepEqual([elsewhere.used, elsewhere.calls], [null, 0]);
  const unknown = await load(0, () => "f".repeat(40));
  assert.deepEqual([unknown.used, unknown.calls], [null, 0]);
});
