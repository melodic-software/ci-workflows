"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  SYNC_BRANCH,
  assertQuiet,
  callNames,
  fakeGithub,
  octokitShapedErrorCarryingTargetContent,
  runPublish,
  syncJob,
  withPrepared,
} = require("./standards-sync-fixtures.cjs");

const workflowLines = syncJob.split(/\r?\n/u);

function stepIndex(name) {
  return workflowLines.findIndex((line) => line.includes(`- name: ${name}`));
}

const stepBlock = (index) => workflowLines.slice(index, index + 14).join("\n");

test("nothing touches the sync branch between the prepared tree and the PR step", () => {
  const prepared = stepIndex("Compute the prepared sync tree");
  const pr = stepIndex("Open or update reviewed sync PR");
  assert.ok(stepIndex("Apply managed components") < prepared && prepared < pr);
  const between = workflowLines
    .slice(prepared + 1, pr)
    .filter((line) => /^ {6}- name: /u.test(line));
  assert.deepEqual(between, []);
});

const preparedTreeScriptPath = path.join(
  __dirname,
  "..",
  "actions",
  "build-sync-prepared-tree",
  "build.ts",
);

test("the prepared tree is staged in a throwaway index outside the target checkout", () => {
  const block = stepBlock(stepIndex("Compute the prepared sync tree"));
  assert.match(block, /uses: \$\/\.github\/actions\/build-sync-prepared-tree/u);
  assert.match(block, /working-directory: \.target/u);
  assert.match(
    block,
    /GIT_INDEX_FILE: \$\{\{ runner\.temp \}\}\/standards-sync-prepared\.index/u,
  );
});

test("the prepared tree equals what the PR step's git add -A commits", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prepared-tree-"));
  try {
    const git = (...args) =>
      execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "test");
    git("config", "core.autocrlf", "false");
    git("config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(dir, "a.txt"), "one\r\ntwo\r\n");
    const past = new Date("2000-01-01T00:00:00Z");
    fs.utimesSync(path.join(dir, "a.txt"), past, past);
    git("add", "a.txt");
    git("commit", "-qm", "crlf");
    fs.writeFileSync(path.join(dir, ".gitattributes"), "*.txt text eol=lf\n");
    git("add", ".gitattributes");
    git("commit", "-qm", "attributes");
    fs.writeFileSync(path.join(dir, "managed.md"), "synced\n");

    const output = path.join(dir, "..", `${path.basename(dir)}.output`);
    execFileSync(process.execPath, [preparedTreeScriptPath], {
      cwd: dir,
      env: {
        ...process.env,
        GIT_INDEX_FILE: path.join(dir, "..", `${path.basename(dir)}.index`),
        GITHUB_OUTPUT: output,
      },
    });
    const outputs = Object.fromEntries(
      fs
        .readFileSync(output, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("=")),
    );
    assert.equal(git("status", "--porcelain"), "?? managed.md");
    git("add", "-A");
    assert.equal(outputs.tree, git("write-tree"));
    assert.equal(outputs["base-tree"], git("rev-parse", "HEAD^{tree}"));
    assert.equal(outputs["base-sha"], git("rev-parse", "HEAD"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    for (const suffix of [".output", ".index"]) {
      fs.rmSync(`${dir}${suffix}`, { force: true });
    }
  }
});

const HEAD = "d".repeat(40);
const NEW_COMMIT = "c".repeat(40);
const ruleRefusal = () =>
  Object.assign(
    new Error(
      "Repository rule violations found\n\nCannot update this protected ref.\n\n",
    ),
    { status: 422 },
  );
const staleHead = () => ({
  branchHead: HEAD,
  headCommit: {
    tree: { sha: "f".repeat(40) },
    parents: [{ sha: "e".repeat(40) }],
  },
});
const syncPull = (number, fullName = "fixture-owner/fixture-repo") => ({
  number,
  head: {
    label: `fixture-owner:${SYNC_BRANCH}`,
    repo: { full_name: fullName },
  },
});
const writes = (calls) =>
  callNames(calls).filter((name) =>
    /^(?:updateRef|deleteRef|createRef|pulls\.(?:create|update))$/u.test(name),
  );

test("a branch the token may update is updated in place and its pull request stays open", () =>
  withPrepared(async (root, prepared) => {
    const run = await runPublish(
      root,
      prepared,
      fakeGithub({ ...staleHead(), prExists: true }),
    );
    assert.deepEqual(writes(run.calls), [
      "updateRef",
      "pulls.create",
      "pulls.update",
    ]);
    assert.equal(
      run.calls.find((call) => call.name === "pulls.update").args.state,
      undefined,
    );
    assert.equal(run.outputs["pull-request-number"], "17");
    assert.equal(run.outputs["pull-request-operation"], "updated");
  }));

test("an update a branch rule refuses replaces the branch and opens a new pull request", () =>
  withPrepared(async (root, prepared) => {
    const run = await runPublish(
      root,
      prepared,
      fakeGithub({ ...staleHead(), updateRefError: ruleRefusal() }),
    );
    assertQuiet(run.logs);
    assert.deepEqual(writes(run.calls), [
      "updateRef",
      "deleteRef",
      "pulls.update",
      "createRef",
      "pulls.create",
    ]);
    assert.deepEqual(run.calls.find((call) => call.name === "deleteRef").args, {
      owner: "fixture-owner",
      repo: "fixture-repo",
      ref: `heads/${SYNC_BRANCH}`,
    });
    assert.deepEqual(
      run.calls.find((call) => call.name === "pulls.update").args,
      {
        owner: "fixture-owner",
        repo: "fixture-repo",
        pull_number: 17,
        state: "closed",
      },
    );
    assert.equal(
      run.calls.find((call) => call.name === "createRef").args.sha,
      NEW_COMMIT,
    );
    assert.match(
      run.logs,
      /summary: Replaced fixture-owner\/fixture-repo:chore\/standards-sync: a branch rule refuses .* closing #17/u,
    );
    assert.equal(run.outputs["pull-request-number"], "41");
    assert.equal(run.outputs["pull-request-operation"], "created");
    assert.equal(run.outputs["pull-request-head-sha"], NEW_COMMIT);
  }));

test("a refused reset with nothing left to sync deletes the branch and opens no pull request", () =>
  withPrepared(async (root, prepared) => {
    prepared.outputs.tree = prepared.outputs["base-tree"];
    const run = await runPublish(
      root,
      prepared,
      fakeGithub({ branchHead: HEAD, updateRefError: ruleRefusal() }),
    );
    assert.deepEqual(writes(run.calls), [
      "updateRef",
      "deleteRef",
      "pulls.update",
    ]);
    assert.match(run.logs, /summary: Closed fixture-owner/u);
    assert.equal(run.outputs["pull-request-operation"], "none");
    assert.equal(run.outputs["pull-request-number"], undefined);
  }));

test("an update refused for any other reason deletes nothing", () =>
  withPrepared(async (root, prepared) => {
    for (const updateRefError of [
      octokitShapedErrorCarryingTargetContent({}),
      Object.assign(new Error("Resource not accessible by integration"), {
        status: 403,
      }),
      Object.assign(new Error("Object does not exist"), { status: 422 }),
      Object.assign(
        new Error(
          "Repository rule violations found\n\nChanges must be made through a pull request.\n\n",
        ),
        { status: 422 },
      ),
    ]) {
      const run = await runPublish(
        root,
        prepared,
        fakeGithub({ ...staleHead(), updateRefError }),
      );
      assert.deepEqual(writes(run.calls), ["updateRef"]);
      assert.match(
        run.logs,
        /failed: Publishing the sync PR stopped: update sync branch failed \(HTTP \d{3}\)\.$/u,
      );
    }
  }));

test("a refused delete closes no pull request and fails the step", () =>
  withPrepared(async (root, prepared) => {
    const run = await runPublish(
      root,
      prepared,
      fakeGithub({
        ...staleHead(),
        updateRefError: ruleRefusal(),
        deleteRefError: Object.assign(
          new Error("Cannot delete this protected ref"),
          { status: 422 },
        ),
      }),
    );
    assert.deepEqual(writes(run.calls), ["updateRef", "deleteRef"]);
    assert.match(run.logs, /failed: .*delete sync branch failed \(HTTP 422\)/u);
  }));

test("only this repository's own sync pull requests are closed", () =>
  withPrepared(async (root, prepared) => {
    const run = await runPublish(
      root,
      prepared,
      fakeGithub({
        ...staleHead(),
        updateRefError: ruleRefusal(),
        openPulls: [
          syncPull(7000, "someone-else/fixture-repo"),
          syncPull(7001, "fixture-owner/another-repo"),
          syncPull(155),
        ],
      }),
    );
    assert.deepEqual(
      run.calls
        .filter((call) => call.name === "pulls.update")
        .map((call) => call.args.pull_number),
      [155],
    );
  }));

test("a failed close after the delete only warns, since the delete closed the pull request", () =>
  withPrepared(async (root, prepared) => {
    const run = await runPublish(
      root,
      prepared,
      fakeGithub({
        ...staleHead(),
        updateRefError: ruleRefusal(),
        closeError: Object.assign(new Error("Validation Failed"), {
          status: 422,
        }),
      }),
    );
    assert.match(run.logs, /warning: Could not confirm #17 closed/u);
    assert.doesNotMatch(run.logs, /failed: /u);
    assert.equal(run.outputs["pull-request-operation"], "created");
  }));
