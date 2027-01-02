import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import actionsExpression from "../../scripts/actions-expression.cjs";
import gitFixtures from "../../scripts/git-fixtures.cjs";
import tempDirs from "../../scripts/temporary-directories.cjs";
import workflowYaml from "../../scripts/workflow-yaml.cjs";
import { findContentRejection } from "./content-scan.mjs";
import { createVerifiedCommit, formatCommitSummary, reportCommit } from "./run.mjs";
import { prepareStagedChanges } from "./staging.mjs";

const { evaluate } = actionsExpression;
const { makeTemporaryDirectory } = tempDirs;
const actionPath = (relative) => fileURLToPath(new URL(relative, import.meta.url));

const toolsDir = makeTemporaryDirectory("automation-vc-tools-");

const toolEnv = {
  ...process.env,
  RUNNER_TEMP: toolsDir,
  RUNNER_OS: "Linux",
  RUNNER_ARCH: process.arch === "arm64" ? "ARM64" : "X64",
  GITHUB_PATH: path.join(toolsDir, "github-path"),
  GITHUB_STEP_SUMMARY: "",
};
const standardsDir = execFileSync("bash", [actionPath("../download-standards/checkout.sh")], {
  env: toolEnv,
  encoding: "utf8",
}).trim();
execFileSync(process.execPath, [actionPath("install-gitleaks.mjs")], {
  env: toolEnv,
  stdio: "ignore",
});
const gitleaksBin = path.join(toolsDir, "ci-workflows/bin");
process.env.PATH = `${gitleaksBin}${path.delimiter}${process.env.PATH}`;

function createGitRepo(files) {
  const dir = makeTemporaryDirectory("automation-vc-test-");
  const gitEnv = {
    ...process.env,
    ...gitFixtures.NO_GIT_CONFIG,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (...args) =>
    execFileSync("git", args, { cwd: dir, env: gitEnv, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  git("add", ".");
  git("commit", "-q", "-m", "base");
  const headSha = git("rev-parse", "HEAD");
  return { dir, headSha, stageAll: () => git("add", "-A") };
}

async function startMockGitHub(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      requests.push({ method: req.method, url: req.url, body });
      const reply = handler(req.method, req.url, body, requests.length);
      res.writeHead(reply.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${String(addr.port)}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { baseUrl, requests };
}

const commitTo = (mock, dir, options) =>
  createVerifiedCommit({
    cwd: dir,
    standardsDir,
    token: "ghs_test",
    repository: "o/r",
    apiUrl: mock.baseUrl,
    graphqlUrl: `${mock.baseUrl}/graphql`,
    ...options,
  });

function gitDataHandler(headSha, routes) {
  const replies = {
    [`GET /repos/o/r/git/commits/${headSha}`]: {
      status: 200,
      body: { tree: { sha: "1".repeat(40) } },
    },
    "POST /repos/o/r/git/blobs": { status: 201, body: { sha: "2".repeat(40) } },
    "POST /repos/o/r/git/trees": { status: 201, body: { sha: "3".repeat(40) } },
    ...routes,
  };
  return (method, url) =>
    replies[`${method} ${url}`] ?? { status: 404, body: { message: `unhandled ${method} ${url}` } };
}

test("createVerifiedCommit pushes verified GraphQL createCommitOnBranch with base64 additions and deletions", async (t) => {
  const { dir, headSha, stageAll } = createGitRepo({
    "src/keep.mjs": "export const a = 1;\n",
    "src/remove.mjs": "export const old = 0;\n",
  });
  const newSha = "b".repeat(40);
  const mock = await startMockGitHub(t, (method, url) => {
    if (method === "GET" && url === "/repos/o/r/git/ref/heads/feat/unblock") {
      return { status: 200, body: { object: { sha: headSha } } };
    }
    if (method === "POST" && url === "/graphql") {
      return {
        status: 200,
        body: {
          data: { createCommitOnBranch: { commit: { oid: newSha, signature: { isValid: true } } } },
        },
      };
    }
    return { status: 404, body: { message: "not found" } };
  });

  fs.writeFileSync(path.join(dir, "src/keep.mjs"), "export const a = 2;\n");
  fs.unlinkSync(path.join(dir, "src/remove.mjs"));
  stageAll();

  const res = await commitTo(mock, dir, {
    branch: "feat/unblock",
    expectedHeadOid: headSha,
    headline: "fix(unblock): remediate PR #10 failures",
  });

  assert.equal(res.pushed, true);
  assert.equal(res.headSha, newSha);
  const gqlReq = mock.requests.find((r) => r.url === "/graphql");
  assert.ok(gqlReq);
  assert.equal(gqlReq.body.variables.input.branch.repositoryNameWithOwner, "o/r");
  assert.equal(gqlReq.body.variables.input.expectedHeadOid, headSha);
  assert.deepEqual(gqlReq.body.variables.input.additions, undefined);
  assert.deepEqual(gqlReq.body.variables.input.fileChanges.additions, [
    { path: "src/keep.mjs", contents: Buffer.from("export const a = 2;\n").toString("base64") },
  ]);
  assert.deepEqual(gqlReq.body.variables.input.fileChanges.deletions, [{ path: "src/remove.mjs" }]);
});

test("createVerifiedCommit exits pushed=false without clobbering when remote PR head moved", async (t) => {
  const { dir, headSha, stageAll } = createGitRepo({ "src/app.mjs": "export const x = 1;\n" });
  const movedSha = "c".repeat(40);
  const mock = await startMockGitHub(t, (method, url) => {
    if (method === "GET" && url === "/repos/o/r/git/ref/heads/feat/pr") {
      return { status: 200, body: { object: { sha: movedSha } } };
    }
    return { status: 500, body: { message: "unexpected call" } };
  });

  fs.writeFileSync(path.join(dir, "src/app.mjs"), "export const x = 2;\n");
  stageAll();

  const res = await commitTo(mock, dir, {
    branch: "feat/pr",
    expectedHeadOid: headSha,
    headline: "fix(unblock): remediate PR #10 failures",
  });

  assert.equal(res.pushed, false);
  assert.equal(res.headSha, movedSha);
  assert.equal(
    mock.requests.some((r) => r.url === "/graphql"),
    false,
  );
});

test("createVerifiedCommit creates missing branch at baseSha and retries optimistic mismatch for dossier", async (t) => {
  const { dir, headSha } = createGitRepo({ "README.md": "# demo\n" });
  const stageDir = makeTemporaryDirectory("automation-stage-");
  fs.writeFileSync(path.join(stageDir, "explore.md"), "# Explore\n", "utf8");
  let refExists = false;
  let currentRemote = headSha;
  const racedSha = "d".repeat(40);
  const finalSha = "e".repeat(40);
  let gqlCount = 0;

  const mock = await startMockGitHub(t, (method, url, body) => {
    if (method === "GET" && url === "/repos/o/r/git/ref/heads/dossier/issue-5") {
      if (!refExists) return { status: 404, body: { message: "Not Found" } };
      return { status: 200, body: { object: { sha: currentRemote } } };
    }
    if (method === "POST" && url === "/repos/o/r/git/refs") {
      refExists = true;
      currentRemote = body.sha;
      return { status: 201, body: { object: { sha: body.sha } } };
    }
    if (method === "POST" && url === "/graphql") {
      gqlCount += 1;
      if (gqlCount === 1) {
        currentRemote = racedSha;
        return {
          status: 200,
          body: {
            errors: [
              { message: `Expected branch to point to "${headSha}" but it was "${racedSha}"` },
            ],
          },
        };
      }
      return {
        status: 200,
        body: {
          data: {
            createCommitOnBranch: { commit: { oid: finalSha, signature: { isValid: true } } },
          },
        },
      };
    }
    return { status: 404, body: { message: "not found" } };
  });

  const res = await commitTo(mock, dir, {
    branch: "dossier/issue-5",
    baseSha: headSha,
    createBranch: true,
    maxAttempts: 3,
    stageDir,
    stageSubdir: "dossier",
    headline: "docs(dossier): update issue #5 dossier",
  });

  assert.equal(res.pushed, true);
  assert.equal(res.headSha, finalSha);
  assert.equal(gqlCount, 2);
});

for (const [name, moved, expected] of [
  ["the moved head", "d".repeat(40), "d".repeat(40)],
  ["the expected head when the branch is gone", null, null],
]) {
  test(`a lost race on an existing branch reports ${name}`, async (t) => {
    const { dir, headSha, stageAll } = createGitRepo({ "src/app.mjs": "export const x = 1;\n" });
    let remote = headSha;
    const mock = await startMockGitHub(t, (method, url) => {
      if (url === "/graphql") {
        remote = moved;
        const message = `Expected branch to point to "${headSha}" but it was "${moved}"`;
        return { status: 200, body: { errors: [{ message }] } };
      }
      return remote
        ? { status: 200, body: { object: { sha: remote } } }
        : { status: 404, body: { message: `${method} not found` } };
    });
    fs.writeFileSync(path.join(dir, "src/app.mjs"), "export const x = 2;\n");
    stageAll();
    const result = await commitTo(mock, dir, {
      branch: "feat/pr",
      expectedHeadOid: headSha,
      headline: "fix: x",
    });
    assert.deepEqual(result, {
      pushed: false,
      branch: "feat/pr",
      headSha: expected ?? headSha,
      rejectedReason: "",
    });
  });
}

test("a lost race on a branch it may create is an error, as is any other refusal", async (t) => {
  const { dir, headSha, stageAll } = createGitRepo({ "src/app.mjs": "export const x = 1;\n" });
  let message = `Expected branch to point to "${headSha}" but it was "x"`;
  const mock = await startMockGitHub(t, (_method, url) =>
    url === "/graphql"
      ? { status: 200, body: { errors: [{ message }] } }
      : { status: 200, body: { object: { sha: headSha } } },
  );
  fs.writeFileSync(path.join(dir, "src/app.mjs"), "export const x = 2;\n");
  stageAll();
  const options = { branch: "b", headline: "fix: x", maxAttempts: 2 };
  await assert.rejects(commitTo(mock, dir, { ...options, createBranch: true }), /Expected branch/u);
  assert.equal(mock.requests.filter((r) => r.url === "/graphql").length, 2);
  message = "no access";
  await assert.rejects(commitTo(mock, dir, options), /no access/u);
  assert.equal(mock.requests.filter((r) => r.url === "/graphql").length, 3);
});

test("createVerifiedCommit needs a repository and a token", async () => {
  for (const repository of [undefined, "o", "/r"]) {
    await assert.rejects(createVerifiedCommit({ repository, token: "t" }), /Invalid repository/u);
  }
  await assert.rejects(createVerifiedCommit({ repository: "o/r" }), /GH_TOKEN is required/u);
});

test("createVerifiedCommit preserves 100755 executable mode via verified REST Git Data API omitting author/committer", async (t) => {
  const { dir, headSha, stageAll } = createGitRepo({ "README.md": "# demo\n" });
  const newSha = "f".repeat(40);
  const mock = await startMockGitHub(
    t,
    gitDataHandler(headSha, {
      "GET /repos/o/r/git/ref/heads/automation/issue-9": {
        status: 404,
        body: { message: "Not Found" },
      },
      "POST /repos/o/r/git/refs": { status: 201, body: { object: { sha: headSha } } },
      "POST /repos/o/r/git/commits": { status: 201, body: { sha: newSha } },
      "PATCH /repos/o/r/git/refs/heads/automation/issue-9": {
        status: 200,
        body: { object: { sha: newSha } },
      },
    }),
  );

  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(dir, "scripts/new.sh"), "#!/usr/bin/env bash\necho ok\n", {
    mode: 0o755,
  });
  stageAll();

  const res = await commitTo(mock, dir, {
    branch: "automation/issue-9",
    baseSha: headSha,
    createBranch: true,
    headline: "feat(automation): resolve issue #9",
  });

  assert.equal(res.pushed, true);
  assert.equal(res.headSha, newSha);
  const treeReq = mock.requests.find((r) => r.url === "/repos/o/r/git/trees");
  assert.equal(treeReq.body.tree[0].mode, "100755");
  const commitReq = mock.requests.find(
    (r) => r.method === "POST" && r.url === "/repos/o/r/git/commits",
  );
  assert.equal("author" in commitReq.body, false);
  assert.equal("committer" in commitReq.body, false);
});

test("createVerifiedCommit with resetToBase builds verified replacement commit before one atomic ref PATCH", async (t) => {
  const { dir, headSha, stageAll } = createGitRepo({ "src/app.mjs": "export const v = 1;\n" });
  const oldBranchSha = "9".repeat(40);
  const newSha = "a".repeat(40);
  const mock = await startMockGitHub(
    t,
    gitDataHandler(headSha, {
      "GET /repos/o/r/git/ref/heads/automation/issue-42": {
        status: 200,
        body: { object: { sha: oldBranchSha } },
      },
      "POST /repos/o/r/git/commits": { status: 201, body: { sha: newSha } },
      "PATCH /repos/o/r/git/refs/heads/automation/issue-42": {
        status: 200,
        body: { object: { sha: newSha } },
      },
    }),
  );

  fs.writeFileSync(path.join(dir, "src/app.mjs"), "export const v = 2;\n");
  stageAll();

  const res = await commitTo(mock, dir, {
    branch: "automation/issue-42",
    baseSha: headSha,
    createBranch: true,
    resetToBase: true,
    headline: "feat(automation): resolve issue #42",
  });

  assert.equal(res.pushed, true);
  assert.equal(res.headSha, newSha);
  const patches = mock.requests.filter((r) => r.method === "PATCH");
  assert.equal(patches.length, 1);
  assert.deepEqual(patches[0].body, { sha: newSha, force: true });
  const commitIdx = mock.requests.findIndex(
    (r) => r.method === "POST" && r.url === "/repos/o/r/git/commits",
  );
  const patchIdx = mock.requests.findIndex((r) => r.method === "PATCH");
  assert.ok(commitIdx > 0 && patchIdx > commitIdx);
  const commitReq = mock.requests[commitIdx];
  assert.deepEqual(commitReq.body.parents, [headSha]);
  assert.equal("author" in commitReq.body, false);
  assert.equal("committer" in commitReq.body, false);
});

test("createVerifiedCommit with resetToBase never mutates live branch ref when commit creation fails", async (t) => {
  const { dir, headSha, stageAll } = createGitRepo({ "src/app.mjs": "export const v = 1;\n" });
  const oldBranchSha = "8".repeat(40);
  const mock = await startMockGitHub(
    t,
    gitDataHandler(headSha, {
      "GET /repos/o/r/git/ref/heads/automation/issue-43": {
        status: 200,
        body: { object: { sha: oldBranchSha } },
      },
      "POST /repos/o/r/git/commits": { status: 500, body: { message: "transient GitHub error" } },
    }),
  );

  fs.writeFileSync(path.join(dir, "src/app.mjs"), "export const v = 2;\n");
  stageAll();

  await assert.rejects(
    () =>
      commitTo(mock, dir, {
        branch: "automation/issue-43",
        baseSha: headSha,
        createBranch: true,
        resetToBase: true,
        headline: "feat(automation): resolve issue #43",
      }),
    /Failed to create commit/u,
  );

  assert.equal(
    mock.requests.some((r) => r.method === "PATCH"),
    false,
  );
});

test("createVerifiedCommit with createBranch checks expectedHeadOid only when it resets the branch", async (t) => {
  const { dir, headSha, stageAll } = createGitRepo({ "src/app.mjs": "export const v = 1;\n" });
  const remoteSha = "7".repeat(40);
  const newSha = "a".repeat(40);
  const mock = await startMockGitHub(t, (method) =>
    method === "GET"
      ? { status: 200, body: { object: { sha: remoteSha } } }
      : { status: 200, body: { data: { createCommitOnBranch: { commit: { oid: newSha } } } } },
  );

  fs.writeFileSync(path.join(dir, "src/app.mjs"), "export const v = 2;\n");
  stageAll();
  const commit = (resetToBase) =>
    commitTo(mock, dir, {
      branch: "automation/issue-44",
      baseSha: headSha,
      createBranch: true,
      resetToBase,
      expectedHeadOid: headSha,
      headline: "feat(automation): resolve issue #44",
    });

  const reset = await commit(true);
  assert.equal(reset.pushed, false);
  assert.equal(reset.headSha, remoteSha);
  assert.equal(mock.requests.length, 1);

  const appended = await commit(false);
  assert.equal(appended.pushed, true);
  assert.equal(appended.headSha, newSha);
  assert.equal(mock.requests.at(-1).body.variables.input.expectedHeadOid, remoteSha);
});

test("a draft-only commit is refused before any write when the open pull request is ready for review", async (t) => {
  const { dir, headSha, stageAll } = createGitRepo({ "src/app.mjs": "export const v = 1;\n" });
  fs.writeFileSync(path.join(dir, "src/app.mjs"), "export const v = 2;\n");
  stageAll();
  const newSha = "a".repeat(40);
  const pullsUrl = "/repos/o/r/pulls?state=open&head=o%3Aautomation%2Fad-hoc-9";
  const commit = async (pulls, draftOnly) => {
    const mock = await startMockGitHub(t, (method, url) => {
      if (url === pullsUrl) return pulls;
      return method === "GET"
        ? { status: 200, body: { object: { sha: headSha } } }
        : { status: 200, body: { data: { createCommitOnBranch: { commit: { oid: newSha } } } } };
    });
    const options = { branch: "automation/ad-hoc-9", baseSha: headSha, createBranch: true };
    const result = commitTo(mock, dir, { ...options, resetToBase: true, draftOnly, headline: "x" });
    return { mock, result };
  };
  const ready = { status: 200, body: [{ number: 9, draft: false }] };

  const refused = await commit(ready, true);
  const { pushed, rejectedReason } = await refused.result;
  assert.equal(pushed, false);
  assert.match(rejectedReason, /^pull request #9 is ready for review/u);
  assert.deepEqual(
    refused.mock.requests.map(({ method, url }) => [method, url]),
    [["GET", pullsUrl]],
  );

  for (const [pulls, draftOnly] of [
    [{ status: 200, body: [] }, true],
    [{ status: 200, body: [{ number: 9, draft: true }] }, true],
    [ready, false],
  ]) {
    assert.equal((await (await commit(pulls, draftOnly)).result).pushed, true);
  }

  const unreadable = await commit({ status: 403, body: { message: "no access" } }, true);
  await assert.rejects(unreadable.result, /Failed to list the pull requests .*403.*no access/u);
  assert.equal(unreadable.mock.requests.length, 1);
});

test("createVerifiedCommit returns explicit rejectedReason when structured output has verification_passed=false or patch fails check", async (t) => {
  const { dir, headSha } = createGitRepo({ "docs/guide.md": "# Guide\n" });
  const mock = await startMockGitHub(t, () => ({
    status: 500,
    body: { message: "must not call GitHub API when staging rejects" },
  }));

  const structuredPath = path.join(dir, "structured.json");
  const patchPath = path.join(dir, "fix.patch");
  fs.writeFileSync(
    structuredPath,
    JSON.stringify({
      status: "fixed",
      verification_passed: false,
      escalation_reason: "sandbox blocked registry",
    }),
    "utf8",
  );
  fs.writeFileSync(
    patchPath,
    "diff --git a/docs/guide.md b/docs/guide.md\n--- a/docs/guide.md\n+++ b/docs/guide.md\n@@ -1 +1 @@\n-# Guide\n+# Updated Guide\n",
    "utf8",
  );

  const attempt = (overrides) =>
    commitTo(mock, dir, {
      branch: "feat/unblock",
      expectedHeadOid: headSha,
      headline: "fix(unblock): test",
      structuredOutputFile: structuredPath,
      patchFile: patchPath,
      ...overrides,
    });

  const unverifiedRes = await attempt();
  assert.equal(unverifiedRes.pushed, false);
  assert.match(unverifiedRes.rejectedReason, /verification_passed=false/u);
  assert.equal(mock.requests.length, 0);

  const missingStructuredRes = await attempt({
    structuredOutputFile: path.join(dir, "does-not-exist.json"),
  });
  assert.equal(missingStructuredRes.pushed, false);
  assert.match(missingStructuredRes.rejectedReason, /missing structured output file/u);

  for (const status of ["escalated", "needs-human"]) {
    fs.writeFileSync(structuredPath, JSON.stringify({ status }), "utf8");
    const unfixedRes = await attempt();
    assert.equal(unfixedRes.pushed, false);
    assert.equal(unfixedRes.rejectedReason, "");
  }
  assert.equal(mock.requests.length, 0);

  fs.writeFileSync(
    structuredPath,
    JSON.stringify({ status: "fixed", verification_passed: true }),
    "utf8",
  );
  fs.writeFileSync(patchPath, "not a valid git patch\n", "utf8");
  const badSummaryRes = await attempt();
  assert.equal(badSummaryRes.pushed, false);
  assert.match(badSummaryRes.rejectedReason, /patch failed git apply --summary/u);

  fs.writeFileSync(
    patchPath,
    "diff --git a/docs/guide.md b/docs/guide.md\n--- a/docs/guide.md\n+++ b/docs/guide.md\n@@ -1 +1 @@\n-# Other\n+# Updated Guide\n",
    "utf8",
  );
  const badCheckRes = await attempt();
  assert.equal(badCheckRes.pushed, false);
  assert.match(badCheckRes.rejectedReason, /patch failed git apply --check/u);
  assert.equal(mock.requests.length, 0);
});

test("createVerifiedCommit refuses a patch that adds a symbolic link", async (t) => {
  const { dir, headSha } = createGitRepo({ "docs/guide.md": "# Guide\n" });
  const mock = await startMockGitHub(t, () => ({ status: 500, body: {} }));
  const patchFile = path.join(makeTemporaryDirectory("automation-vc-patch-"), "link.patch");
  fs.writeFileSync(
    patchFile,
    "diff --git a/link b/link\nnew file mode 120000\n--- /dev/null\n+++ b/link\n@@ -0,0 +1 @@\n+docs/guide.md\n\\ No newline at end of file\n",
    "utf8",
  );
  const result = await commitTo(mock, dir, {
    branch: "feat/unblock",
    expectedHeadOid: headSha,
    headline: "fix(unblock): test",
    patchFile,
  });
  assert.equal(result.pushed, false);
  assert.match(result.rejectedReason, /patch contains symlink mode 120000/u);
  assert.equal(mock.requests.length, 0);
});

test("formatCommitSummary renders domain status, branch, short SHA, and rejection reason", () => {
  const pushed = formatCommitSummary({
    pushed: true,
    branch: "automation/issue-42",
    headSha: "abcdef1234567890abcdef1234567890abcdef12",
    rejectedReason: "",
  });
  assert.match(pushed, /^### Verified Commit$/mu);
  assert.match(pushed, /\| Status \| `pushed` \|/u);
  assert.match(pushed, /\| Branch \| `automation\/issue-42` \|/u);
  assert.match(pushed, /\| Head SHA \| `abcdef1` \|/u);
  assert.doesNotMatch(pushed, /\| Reason \|/u);

  const rejected = formatCommitSummary({
    pushed: false,
    branch: "automation/issue-42",
    headSha: "1234567890abcdef",
    rejectedReason: "bad path | app.txt",
  });
  assert.match(rejected, /\| Status \| `skipped` \|/u);
  assert.match(rejected, /\| Reason \| bad path app\.txt \|/u);
});

test("a pushed commit goes to the log only, and a refused one to the job summary", (t) => {
  const summary = path.join(toolsDir, "commit-summary.md");
  const log = t.mock.method(process.stdout, "write", () => true);
  reportCommit({ pushed: true, sha: "a".repeat(40), branch: "automation/x" }, summary);
  const logged = log.mock.calls.map(({ arguments: [text] }) => text).join("");
  log.mock.restore();
  assert.match(logged, /automation\/x/u);
  assert.equal(fs.existsSync(summary), false);
  reportCommit({ pushed: false, rejectedReason: "bad path", branch: "automation/x" }, summary);
  assert.match(fs.readFileSync(summary, "utf8"), /bad path/u);
});

const plantedToken = ["gh", "p_", "a1B2c3".repeat(6)].join("");
const plantedHomePath = ["", "home", "planted-person", "notes"].join("/");

function publishStagedFiles(files, overrides = {}) {
  const { dir } = createGitRepo({ "README.md": "# demo\n" });
  const outputDir = fs.mkdtempSync(path.join(toolsDir, "outputs-"));
  const outputFile = path.join(outputDir, "github-output");
  const summaryFile = path.join(outputDir, "summary.md");
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  execFileSync("git", ["add", "-A"], { cwd: dir });
  const run = spawnSync(process.execPath, [actionPath("run.mjs")], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GH_TOKEN: "test-token",
      GITHUB_REPOSITORY: "o/r",
      GITHUB_API_URL: "http://127.0.0.1:9",
      GITHUB_GRAPHQL_URL: "http://127.0.0.1:9/graphql",
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
      BRANCH: "automation/issue-1",
      COMMIT_HEADLINE: "feat: change",
      STANDARDS_DIR: standardsDir,
      ...overrides,
    },
  });
  assert.equal(run.status, 0, run.stderr);
  const outputs = fs.readFileSync(outputFile, "utf8");
  const pendingChanges = execFileSync("git", ["status", "--porcelain"], {
    cwd: dir,
    encoding: "utf8",
  });
  return {
    outputs,
    pendingChanges,
    everythingPrinted: [run.stdout, run.stderr, outputs, fs.readFileSync(summaryFile, "utf8")].join(
      "\n",
    ),
  };
}

for (const { name, planted, location, rule } of [
  { name: "token", planted: plantedToken, location: "config.txt:2", rule: "GitHub PAT" },
  {
    name: "home path",
    planted: plantedHomePath,
    location: "config.txt:2",
    rule: "machine-specific path",
  },
]) {
  test(`a staged ${name} is rejected by location and rule without printing it`, () => {
    const { outputs, pendingChanges, everythingPrinted } = publishStagedFiles({
      "config.txt": `first line\nvalue=${planted}\n`,
    });
    assert.match(outputs, /^pushed=false$/mu);
    assert.match(outputs, new RegExp(`^rejected-reason=.*${location}: .*${rule}`, "mu"));
    assert.match(outputs, /placeholder.*Not a fix: /u);
    assert.equal(outputs.split("Not a fix: ").length, 2);
    assert.ok(!everythingPrinted.includes(planted));
    assert.equal(pendingChanges, "");
  });
}

test("a token under tests/fixtures/ is rejected", () => {
  const { outputs, everythingPrinted } = publishStagedFiles({
    "tests/fixtures/config.txt": `value=${plantedToken}\n`,
  });
  assert.match(outputs, /^pushed=false$/mu);
  assert.match(outputs, /^rejected-reason=.*tests\/fixtures\/config\.txt:1: .*GitHub PAT/mu);
  assert.ok(!everythingPrinted.includes(plantedToken));
});

test("many findings are shortened without losing the fix", () => {
  const { outputs } = publishStagedFiles(
    Object.fromEntries(
      Array.from({ length: 9 }, (_, i) => [`note-${String(i)}.txt`, `see ${plantedHomePath}\n`]),
    ),
  );
  assert.match(outputs, /note-4\.txt:1: .*; 4 more; .*placeholder/u);
  assert.doesNotMatch(outputs, /note-5/u);
});

test("a file the scan refuses to read is rejected", () => {
  const { outputs } = publishStagedFiles({ "large.txt": "plain text\n".repeat(100_000) });
  assert.match(outputs, /^pushed=false$/mu);
  assert.match(
    outputs,
    /^rejected-reason=.*large\.txt is over.*Fix: leave the named file out .*Not a fix: checking the file by hand/mu,
  );
});

test("a secret in a file name is not printed", () => {
  const { outputs, everythingPrinted } = publishStagedFiles({
    [`x_${plantedToken}.txt`]: `value=${plantedToken}\n`,
  });
  assert.match(
    outputs,
    /^rejected-reason=.*\[a file whose name contains a secret; rename it\]:1: .*GitHub PAT/mu,
  );
  assert.ok(!everythingPrinted.includes(plantedToken));
});

test("a clean patch that replaces many files is not rejected", () => {
  const { dir } = createGitRepo(
    Object.fromEntries(Array.from({ length: 1100 }, (_, i) => [`old-${i}.txt`, `old ${i}\n`])),
  );
  for (let i = 0; i < 1100; i += 1) {
    fs.rmSync(path.join(dir, `old-${i}.txt`));
    fs.writeFileSync(path.join(dir, `new-${i}.md`), `replacement ${i}\n`);
  }
  execFileSync("git", ["add", "-A"], { cwd: dir });
  assert.equal(findContentRejection({ cwd: dir, standardsDir }), "");
});

test("a clean patch is rejected when the scanner or its rules are missing", () => {
  const cleanFiles = { "notes.txt": "clean\n" };
  const binWithoutGitleaks = fs.mkdtempSync(path.join(toolsDir, "bin-"));
  for (const tool of ["bash", "git"]) {
    const [resolved] = execFileSync("which", [tool], { encoding: "utf8" }).trim().split("\n");
    fs.symlinkSync(resolved, path.join(binWithoutGitleaks, tool));
  }
  const incompleteRules = fs.mkdtempSync(path.join(toolsDir, "rules-"));
  fs.cpSync(path.join(standardsDir, "components"), path.join(incompleteRules, "components"), {
    recursive: true,
  });
  fs.rmSync(path.join(incompleteRules, "components/lefthook/guardrails/gitleaks-content.toml"));

  for (const [overrides, reason] of [
    [{ PATH: binWithoutGitleaks }, /gitleaks does not run/u],
    [{ STANDARDS_DIR: "" }, /standards rules .* are missing/u],
    [{ STANDARDS_DIR: toolsDir }, /standards rules .* are missing/u],
    [{ STANDARDS_DIR: incompleteRules }, /gitleaks-content\.toml is missing/u],
  ]) {
    const { outputs, pendingChanges } = publishStagedFiles(cleanFiles, overrides);
    assert.match(outputs, /^pushed=false$/mu);
    assert.match(outputs, reason);
    assert.match(outputs, /Not a fix: /u);
    assert.equal(pendingChanges, "");
  }
});

test("a file too large for the push is rejected with its name, although the scan reads its added lines", () => {
  const line = `${"x".repeat(99)}\n`;
  const { dir } = createGitRepo({ "data.txt": line.repeat(170_000) });
  fs.appendFileSync(path.join(dir, "data.txt"), "one more line\n");
  execFileSync("git", ["add", "data.txt"], { cwd: dir });
  const staged = prepareStagedChanges({ cwd: dir, standardsDir });
  assert.equal(staged.ready, false);
  assert.match(
    staged.rejectedReason,
    /^data\.txt is over \d+ bytes, so it cannot be pushed\. Fix: /u,
  );
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }), "");
});

const PUSH_JOBS = [
  ["implement-work-item.yml", "push-work", "implement-issue"],
  ["simplify-code.yml", "push-simplification", "simplify-code"],
  ["tidy-code.yml", "push-tidying", "tidy-code"],
  ["unblock-pull-request.yml", "push-unblock", "unblock-pr"],
];

const readJobs = (file) =>
  workflowYaml.parseWorkflow(fs.readFileSync(actionPath(`../../workflows/${file}`), "utf8")).jobs;

function assertStops(step, reason) {
  assert.equal(step.if, `\${{ ${reason} != '' }}`);
  assert.equal(step.env.REJECTED_REASON, `\${{ ${reason} }}`);
  const run = spawnSync("bash", ["-c", step.run], {
    encoding: "utf8",
    env: { ...process.env, REJECTED_REASON: "a.txt:1: rule" },
  });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /^::error::Nothing was pushed: a\.txt:1: rule$/mu);
}

function readPushContexts(job, agentJob, reason) {
  const open = { outputs: { "can-publish": "true", "selected-issue": "7", mode: "draft-pr" } };
  const selectors = Object.fromEntries(job.needs.map((name) => [name, open]));
  const outputs = { "patch-artifact": "", "patch-rejected-reason": reason };
  return { needs: { ...selectors, [agentJob]: { outputs } } };
}

test("ad-hoc-agent.yml starts no push for a change that the export refused, and stops when the push refuses it", () => {
  const job = readJobs("ad-hoc-agent.yml")["push-ad-hoc-draft"];
  const contexts = readPushContexts(job, "run-ad-hoc-agent", "a.txt:1: rule");
  assert.equal(evaluate(job.if, contexts), false);
  const pushAt = job.steps.findIndex(({ id }) => id === "push");
  assertStops(job.steps[pushAt + 1], "steps.push.outputs.rejected-reason");
});

for (const [file, jobId, agentJob] of PUSH_JOBS) {
  test(`${file} gives the same message and pushes nothing when the export or the push refuses the change`, () => {
    const job = readJobs(file)[jobId];
    const exportReason = `needs.${agentJob}.outputs.patch-rejected-reason`;
    const stopAt = job.steps.findIndex(
      ({ name }) => name === "Stop when the change was not stored",
    );
    const mintAt = job.steps.findIndex(({ id }) => id === "mint");
    const pushAt = job.steps.findIndex(({ id }) => id === "push");
    assert.ok(stopAt !== -1 && stopAt < mintAt && mintAt < pushAt);
    assertStops(job.steps[stopAt], exportReason);
    for (const at of [mintAt, pushAt]) {
      assert.doesNotMatch(job.steps[at].if ?? "", /always\(\)|cancelled\(\)|failure\(\)/u);
    }
    if (file !== "unblock-pull-request.yml") {
      assertStops(job.steps[pushAt + 1], "steps.push.outputs.rejected-reason");
    }

    const refused = readPushContexts(job, agentJob, "a.txt:1: rule");
    assert.equal(evaluate(job.if, refused), true, job.if);
    assert.equal(evaluate(job.if, readPushContexts(job, agentJob, "")), false, job.if);
  });
}
