import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createVerifiedCommit, formatCommitSummary } from "./run.mjs";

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
