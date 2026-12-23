import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import workflowYaml from "../../scripts/workflow-yaml.cjs";
import { findContentRejection } from "./content-scan.mjs";
import { createVerifiedCommit, formatCommitSummary } from "./run.mjs";

const actionPath = (relative) =>
  fileURLToPath(new URL(relative, import.meta.url));

const toolsDir = fs.mkdtempSync(path.join(os.tmpdir(), "automation-vc-tools-"));
after(() => fs.rmSync(toolsDir, { recursive: true, force: true }));

const toolEnv = {
  ...process.env,
  RUNNER_TEMP: toolsDir,
  RUNNER_OS: "Linux",
  RUNNER_ARCH: process.arch === "arm64" ? "ARM64" : "X64",
  GITHUB_PATH: path.join(toolsDir, "github-path"),
  GITHUB_STEP_SUMMARY: "",
};
const standardsDir = execFileSync(
  "bash",
  [actionPath("../download-standards/checkout.sh")],
  { env: toolEnv, encoding: "utf8" },
).trim();
execFileSync(process.execPath, [actionPath("install-gitleaks.mjs")], {
  env: toolEnv,
  stdio: "ignore",
});
const gitleaksBin = path.join(toolsDir, "ci-workflows/bin");
process.env.PATH = `${gitleaksBin}${path.delimiter}${process.env.PATH}`;

function createGitRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "automation-vc-test-"));
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env: gitEnv });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  execFileSync("git", ["add", "."], { cwd: dir, env: gitEnv });
  execFileSync("git", ["commit", "-q", "-m", "base"], {
    cwd: dir,
    env: gitEnv,
  });
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: dir,
    env: gitEnv,
    encoding: "utf8",
  }).trim();
  return { dir, gitEnv, headSha };
}

async function startMockGitHub(handler) {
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
  const addr = /** @type {import("node:net").AddressInfo} */ (server.address());
  const baseUrl = `http://127.0.0.1:${String(addr.port)}`;
  return {
    baseUrl,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("createVerifiedCommit pushes verified GraphQL createCommitOnBranch with base64 additions and deletions", async () => {
  const { dir, gitEnv, headSha } = createGitRepo({
    "src/keep.mjs": "export const a = 1;\n",
    "src/remove.mjs": "export const old = 0;\n",
  });
  const newSha = "b".repeat(40);
  const mock = await startMockGitHub((method, url) => {
    if (method === "GET" && url === "/repos/o/r/git/ref/heads/feat/unblock") {
      return { status: 200, body: { object: { sha: headSha } } };
    }
    if (method === "POST" && url === "/graphql") {
      return {
        status: 200,
        body: {
          data: {
            createCommitOnBranch: {
              commit: { oid: newSha, signature: { isValid: true } },
            },
          },
        },
      };
    }
    return { status: 404, body: { message: "not found" } };
  });

  try {
    fs.writeFileSync(path.join(dir, "src/keep.mjs"), "export const a = 2;\n");
    fs.unlinkSync(path.join(dir, "src/remove.mjs"));
    execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv });

    const res = await createVerifiedCommit({
      cwd: dir,
      standardsDir,
      token: "ghs_test",
      repository: "o/r",
      apiUrl: mock.baseUrl,
      graphqlUrl: `${mock.baseUrl}/graphql`,
      branch: "feat/unblock",
      expectedHeadOid: headSha,
      headline: "fix(unblock): remediate PR #10 failures",
    });

    assert.equal(res.pushed, true);
    assert.equal(res.headSha, newSha);
    const gqlReq = mock.requests.find((r) => r.url === "/graphql");
    assert.ok(gqlReq);
    assert.equal(
      gqlReq.body.variables.input.branch.repositoryNameWithOwner,
      "o/r",
    );
    assert.equal(gqlReq.body.variables.input.expectedHeadOid, headSha);
    assert.deepEqual(gqlReq.body.variables.input.additions, undefined);
    assert.deepEqual(gqlReq.body.variables.input.fileChanges.additions, [
      {
        path: "src/keep.mjs",
        contents: Buffer.from("export const a = 2;\n").toString("base64"),
      },
    ]);
    assert.deepEqual(gqlReq.body.variables.input.fileChanges.deletions, [
      { path: "src/remove.mjs" },
    ]);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createVerifiedCommit exits pushed=false without clobbering when remote PR head moved", async () => {
  const { dir, gitEnv, headSha } = createGitRepo({
    "src/app.mjs": "export const x = 1;\n",
  });
  const movedSha = "c".repeat(40);
  const mock = await startMockGitHub((method, url) => {
    if (method === "GET" && url === "/repos/o/r/git/ref/heads/feat/pr") {
      return { status: 200, body: { object: { sha: movedSha } } };
    }
    return { status: 500, body: { message: "unexpected call" } };
  });

  try {
    fs.writeFileSync(path.join(dir, "src/app.mjs"), "export const x = 2;\n");
    execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv });

    const res = await createVerifiedCommit({
      cwd: dir,
      standardsDir,
      token: "ghs_test",
      repository: "o/r",
      apiUrl: mock.baseUrl,
      graphqlUrl: `${mock.baseUrl}/graphql`,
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
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createVerifiedCommit creates missing branch at baseSha and retries optimistic mismatch for dossier", async () => {
  const { dir, headSha } = createGitRepo({
    "README.md": "# demo\n",
  });
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "automation-stage-"));
  fs.writeFileSync(path.join(stageDir, "explore.md"), "# Explore\n", "utf8");
  let refExists = false;
  let currentRemote = headSha;
  const racedSha = "d".repeat(40);
  const finalSha = "e".repeat(40);
  let gqlCount = 0;

  const mock = await startMockGitHub((method, url, body) => {
    if (
      method === "GET" &&
      url === "/repos/o/r/git/ref/heads/dossier/issue-5"
    ) {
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
              {
                message: `Expected branch to point to "${headSha}" but it was "${racedSha}"`,
              },
            ],
          },
        };
      }
      return {
        status: 200,
        body: {
          data: {
            createCommitOnBranch: {
              commit: { oid: finalSha, signature: { isValid: true } },
            },
          },
        },
      };
    }
    return { status: 404, body: { message: "not found" } };
  });

  try {
    const res = await createVerifiedCommit({
      cwd: dir,
      standardsDir,
      token: "ghs_test",
      repository: "o/r",
      apiUrl: mock.baseUrl,
      graphqlUrl: `${mock.baseUrl}/graphql`,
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
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
});

test("createVerifiedCommit rejects restricted paths without calling GitHub API", async () => {
  const { dir, gitEnv, headSha } = createGitRepo({
    "automation.json": "{}\n",
  });
  const mock = await startMockGitHub(() => ({
    status: 500,
    body: { message: "should never be called" },
  }));

  try {
    fs.writeFileSync(path.join(dir, "automation.json"), '{"bad":true}\n');
    execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv });

    const res = await createVerifiedCommit({
      cwd: dir,
      standardsDir,
      token: "ghs_test",
      repository: "o/r",
      apiUrl: mock.baseUrl,
      graphqlUrl: `${mock.baseUrl}/graphql`,
      branch: "feat/pr",
      expectedHeadOid: headSha,
      headline: "fix(unblock): blocked",
    });

    assert.equal(res.pushed, false);
    assert.match(res.rejectedReason, /restricted/u);
    assert.equal(mock.requests.length, 0);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createVerifiedCommit preserves 100755 executable mode via verified REST Git Data API omitting author/committer", async () => {
  const { dir, gitEnv, headSha } = createGitRepo({
    "README.md": "# demo\n",
  });
  const newSha = "f".repeat(40);
  const mock = await startMockGitHub((method, url) => {
    if (
      method === "GET" &&
      url === "/repos/o/r/git/ref/heads/automation/issue-9"
    ) {
      return { status: 404, body: { message: "Not Found" } };
    }
    if (method === "POST" && url === "/repos/o/r/git/refs") {
      return { status: 201, body: { object: { sha: headSha } } };
    }
    if (method === "GET" && url === `/repos/o/r/git/commits/${headSha}`) {
      return { status: 200, body: { tree: { sha: "1".repeat(40) } } };
    }
    if (method === "POST" && url === "/repos/o/r/git/blobs") {
      return { status: 201, body: { sha: "2".repeat(40) } };
    }
    if (method === "POST" && url === "/repos/o/r/git/trees") {
      return { status: 201, body: { sha: "3".repeat(40) } };
    }
    if (method === "POST" && url === "/repos/o/r/git/commits") {
      return { status: 201, body: { sha: newSha } };
    }
    if (
      method === "PATCH" &&
      url === "/repos/o/r/git/refs/heads/automation/issue-9"
    ) {
      return { status: 200, body: { object: { sha: newSha } } };
    }
    return { status: 404, body: { message: `unhandled ${method} ${url}` } };
  });

  try {
    fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "scripts/new.sh"),
      "#!/usr/bin/env bash\necho ok\n",
      { mode: 0o755 },
    );
    execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv });

    const res = await createVerifiedCommit({
      cwd: dir,
      standardsDir,
      token: "ghs_test",
      repository: "o/r",
      apiUrl: mock.baseUrl,
      graphqlUrl: `${mock.baseUrl}/graphql`,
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
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createVerifiedCommit with resetToBase builds verified replacement commit before one atomic ref PATCH", async () => {
  const { dir, gitEnv, headSha } = createGitRepo({
    "src/app.mjs": "export const v = 1;\n",
  });
  const oldBranchSha = "9".repeat(40);
  const newSha = "a".repeat(40);
  const mock = await startMockGitHub((method, url) => {
    if (
      method === "GET" &&
      url === "/repos/o/r/git/ref/heads/automation/issue-42"
    ) {
      return { status: 200, body: { object: { sha: oldBranchSha } } };
    }
    if (method === "GET" && url === `/repos/o/r/git/commits/${headSha}`) {
      return { status: 200, body: { tree: { sha: "1".repeat(40) } } };
    }
    if (method === "POST" && url === "/repos/o/r/git/blobs") {
      return { status: 201, body: { sha: "2".repeat(40) } };
    }
    if (method === "POST" && url === "/repos/o/r/git/trees") {
      return { status: 201, body: { sha: "3".repeat(40) } };
    }
    if (method === "POST" && url === "/repos/o/r/git/commits") {
      return { status: 201, body: { sha: newSha } };
    }
    if (
      method === "PATCH" &&
      url === "/repos/o/r/git/refs/heads/automation/issue-42"
    ) {
      return { status: 200, body: { object: { sha: newSha } } };
    }
    return { status: 404, body: { message: `unhandled ${method} ${url}` } };
  });

  try {
    fs.writeFileSync(path.join(dir, "src/app.mjs"), "export const v = 2;\n");
    execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv });

    const res = await createVerifiedCommit({
      cwd: dir,
      standardsDir,
      token: "ghs_test",
      repository: "o/r",
      apiUrl: mock.baseUrl,
      graphqlUrl: `${mock.baseUrl}/graphql`,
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
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createVerifiedCommit with resetToBase never mutates live branch ref when commit creation fails", async () => {
  const { dir, gitEnv, headSha } = createGitRepo({
    "src/app.mjs": "export const v = 1;\n",
  });
  const oldBranchSha = "8".repeat(40);
  const mock = await startMockGitHub((method, url) => {
    if (
      method === "GET" &&
      url === "/repos/o/r/git/ref/heads/automation/issue-43"
    ) {
      return { status: 200, body: { object: { sha: oldBranchSha } } };
    }
    if (method === "GET" && url === `/repos/o/r/git/commits/${headSha}`) {
      return { status: 200, body: { tree: { sha: "1".repeat(40) } } };
    }
    if (method === "POST" && url === "/repos/o/r/git/blobs") {
      return { status: 201, body: { sha: "2".repeat(40) } };
    }
    if (method === "POST" && url === "/repos/o/r/git/trees") {
      return { status: 201, body: { sha: "3".repeat(40) } };
    }
    if (method === "POST" && url === "/repos/o/r/git/commits") {
      return { status: 500, body: { message: "transient GitHub error" } };
    }
    return { status: 404, body: { message: `unhandled ${method} ${url}` } };
  });

  try {
    fs.writeFileSync(path.join(dir, "src/app.mjs"), "export const v = 2;\n");
    execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv });

    await assert.rejects(
      () =>
        createVerifiedCommit({
          cwd: dir,
          standardsDir,
          token: "ghs_test",
          repository: "o/r",
          apiUrl: mock.baseUrl,
          graphqlUrl: `${mock.baseUrl}/graphql`,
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
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createVerifiedCommit with createBranch checks expectedHeadOid only when it resets the branch", async () => {
  const { dir, gitEnv, headSha } = createGitRepo({
    "src/app.mjs": "export const v = 1;\n",
  });
  const remoteSha = "7".repeat(40);
  const newSha = "a".repeat(40);
  const mock = await startMockGitHub((method) =>
    method === "GET"
      ? { status: 200, body: { object: { sha: remoteSha } } }
      : {
          status: 200,
          body: {
            data: { createCommitOnBranch: { commit: { oid: newSha } } },
          },
        },
  );

  try {
    fs.writeFileSync(path.join(dir, "src/app.mjs"), "export const v = 2;\n");
    execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv });
    const commit = (resetToBase) =>
      createVerifiedCommit({
        cwd: dir,
        standardsDir,
        token: "ghs_test",
        repository: "o/r",
        apiUrl: mock.baseUrl,
        graphqlUrl: `${mock.baseUrl}/graphql`,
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
    assert.equal(
      mock.requests.at(-1).body.variables.input.expectedHeadOid,
      remoteSha,
    );
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createVerifiedCommit returns explicit rejectedReason when structured output has verification_passed=false or patch fails check", async () => {
  const { dir, headSha } = createGitRepo({
    "docs/guide.md": "# Guide\n",
  });
  const mock = await startMockGitHub(() => ({
    status: 500,
    body: { message: "must not call GitHub API when staging rejects" },
  }));

  try {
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

    const unverifiedRes = await createVerifiedCommit({
      cwd: dir,
      standardsDir,
      token: "ghs_test",
      repository: "o/r",
      apiUrl: mock.baseUrl,
      graphqlUrl: `${mock.baseUrl}/graphql`,
      branch: "feat/unblock",
      expectedHeadOid: headSha,
      headline: "fix(unblock): test",
      structuredOutputFile: structuredPath,
      patchFile: patchPath,
    });
    assert.equal(unverifiedRes.pushed, false);
    assert.match(unverifiedRes.rejectedReason, /verification_passed=false/u);
    assert.equal(mock.requests.length, 0);

    const missingStructuredRes = await createVerifiedCommit({
      cwd: dir,
      standardsDir,
      token: "ghs_test",
      repository: "o/r",
      apiUrl: mock.baseUrl,
      graphqlUrl: `${mock.baseUrl}/graphql`,
      branch: "feat/unblock",
      expectedHeadOid: headSha,
      headline: "fix(unblock): test",
      structuredOutputFile: path.join(dir, "does-not-exist.json"),
      patchFile: patchPath,
    });
    assert.equal(missingStructuredRes.pushed, false);
    assert.match(
      missingStructuredRes.rejectedReason,
      /missing structured output file/u,
    );

    fs.writeFileSync(
      structuredPath,
      JSON.stringify({ status: "fixed", verification_passed: true }),
      "utf8",
    );
    fs.writeFileSync(patchPath, "not a valid git patch\n", "utf8");
    const badSummaryRes = await createVerifiedCommit({
      cwd: dir,
      standardsDir,
      token: "ghs_test",
      repository: "o/r",
      apiUrl: mock.baseUrl,
      graphqlUrl: `${mock.baseUrl}/graphql`,
      branch: "feat/unblock",
      expectedHeadOid: headSha,
      headline: "fix(unblock): test",
      structuredOutputFile: structuredPath,
      patchFile: patchPath,
    });
    assert.equal(badSummaryRes.pushed, false);
    assert.match(
      badSummaryRes.rejectedReason,
      /patch failed git apply --summary/u,
    );

    fs.writeFileSync(
      patchPath,
      "diff --git a/docs/guide.md b/docs/guide.md\n--- a/docs/guide.md\n+++ b/docs/guide.md\n@@ -1 +1 @@\n-# Other\n+# Updated Guide\n",
      "utf8",
    );
    const badCheckRes = await createVerifiedCommit({
      cwd: dir,
      standardsDir,
      token: "ghs_test",
      repository: "o/r",
      apiUrl: mock.baseUrl,
      graphqlUrl: `${mock.baseUrl}/graphql`,
      branch: "feat/unblock",
      expectedHeadOid: headSha,
      headline: "fix(unblock): test",
      structuredOutputFile: structuredPath,
      patchFile: patchPath,
    });
    assert.equal(badCheckRes.pushed, false);
    assert.match(badCheckRes.rejectedReason, /patch failed git apply --check/u);
    assert.equal(mock.requests.length, 0);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
    rejectedReason: "restricted path | automation.json",
  });
  assert.match(rejected, /\| Status \| `skipped` \|/u);
  assert.match(rejected, /\| Reason \| restricted path automation\.json \|/u);
});

const plantedToken = ["gh", "p_", "a1B2c3".repeat(6)].join("");
const plantedHomePath = ["", "home", "planted-person", "notes"].join("/");

function publishStagedFiles(files, overrides = {}) {
  const { dir } = createGitRepo({ "README.md": "# demo\n" });
  const outputDir = fs.mkdtempSync(path.join(toolsDir, "outputs-"));
  const outputFile = path.join(outputDir, "github-output");
  const summaryFile = path.join(outputDir, "summary.md");
  try {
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
      everythingPrinted: [
        run.stdout,
        run.stderr,
        outputs,
        fs.readFileSync(summaryFile, "utf8"),
      ].join("\n"),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

for (const { name, planted, location, rule } of [
  {
    name: "token",
    planted: plantedToken,
    location: "config.txt:2",
    rule: "GitHub PAT",
  },
  {
    name: "home path",
    planted: plantedHomePath,
    location: "config.txt:2",
    rule: "Linux user path",
  },
]) {
  test(`a staged ${name} is rejected by location and rule without printing it`, () => {
    const { outputs, pendingChanges, everythingPrinted } = publishStagedFiles({
      "config.txt": `first line\nvalue=${planted}\n`,
    });
    assert.match(outputs, /^pushed=false$/mu);
    assert.match(
      outputs,
      new RegExp(`^rejected-reason=.*${location}: .*${rule}`, "mu"),
    );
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
  assert.match(
    outputs,
    /^rejected-reason=.*tests\/fixtures\/config\.txt:1: .*GitHub PAT/mu,
  );
  assert.ok(!everythingPrinted.includes(plantedToken));
});

test("many findings are shortened without losing the fix", () => {
  const { outputs } = publishStagedFiles(
    Object.fromEntries(
      Array.from({ length: 9 }, (_, i) => [
        `note-${String(i)}.txt`,
        `see ${plantedHomePath}\n`,
      ]),
    ),
  );
  assert.match(outputs, /note-4\.txt:1: .*; 4 more; .*placeholder/u);
  assert.doesNotMatch(outputs, /note-5/u);
});

test("a file the scan refuses to read is rejected", () => {
  const { outputs } = publishStagedFiles({
    "large.txt": "plain text\n".repeat(100_000),
  });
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
    Object.fromEntries(
      Array.from({ length: 1100 }, (_, i) => [`old-${i}.txt`, `old ${i}\n`]),
    ),
  );
  try {
    for (let i = 0; i < 1100; i += 1) {
      fs.rmSync(path.join(dir, `old-${i}.txt`));
      fs.writeFileSync(path.join(dir, `new-${i}.md`), `replacement ${i}\n`);
    }
    execFileSync("git", ["add", "-A"], { cwd: dir });
    assert.equal(findContentRejection({ cwd: dir, standardsDir }), "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a clean patch is rejected when the scanner or its rules are missing", () => {
  const cleanFiles = { "notes.txt": "clean\n" };
  const binWithoutGitleaks = fs.mkdtempSync(path.join(toolsDir, "bin-"));
  for (const tool of ["bash", "git"]) {
    const [resolved] = execFileSync("which", [tool], { encoding: "utf8" })
      .trim()
      .split("\n");
    fs.symlinkSync(resolved, path.join(binWithoutGitleaks, tool));
  }
  const incompleteRules = fs.mkdtempSync(path.join(toolsDir, "rules-"));
  fs.cpSync(
    path.join(standardsDir, "components"),
    path.join(incompleteRules, "components"),
    { recursive: true },
  );
  fs.rmSync(
    path.join(
      incompleteRules,
      "components/lefthook/guardrails/gitleaks-content.toml",
    ),
  );

  for (const [overrides, reason] of [
    [{ PATH: binWithoutGitleaks }, /gitleaks does not run/u],
    [{ STANDARDS_DIR: "" }, /standards rules .* are missing/u],
    [{ STANDARDS_DIR: toolsDir }, /standards rules .* are missing/u],
    [{ STANDARDS_DIR: incompleteRules }, /config missing/u],
  ]) {
    const { outputs, pendingChanges } = publishStagedFiles(
      cleanFiles,
      overrides,
    );
    assert.match(outputs, /^pushed=false$/mu);
    assert.match(outputs, reason);
    assert.match(outputs, /Not a fix: /u);
    assert.equal(pendingChanges, "");
  }
});

for (const [file, jobId] of [
  ["implement-work-item.yml", "push-work"],
  ["simplify-code.yml", "push-simplification"],
  ["tidy-code.yml", "push-tidying"],
]) {
  test(`${file} reports a rejected patch and fails its push job`, () => {
    const { jobs } = workflowYaml.parseWorkflow(
      fs.readFileSync(actionPath(`../../workflows/${file}`), "utf8"),
    );
    const { steps } = jobs[jobId];
    const stop = steps[steps.findIndex(({ id }) => id === "push") + 1];
    assert.equal(stop.if, `\${{ steps.push.outputs.rejected-reason != '' }}`);
    assert.equal(
      stop.env.REJECTED_REASON,
      `\${{ steps.push.outputs.rejected-reason }}`,
    );
    const run = spawnSync("bash", ["-c", stop.run], {
      encoding: "utf8",
      env: { ...process.env, REJECTED_REASON: "a.txt:1: rule" },
    });
    assert.equal(run.status, 1);
    assert.match(run.stdout, /^::error::.*a\.txt:1: rule$/mu);
  });
}
