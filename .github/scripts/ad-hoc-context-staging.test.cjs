"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

test("stage-repos.mjs removes tracked symlinks pointing outside clone dir and rejects repo-id/visibility mismatches", async () => {
  const { cloneContextRepo, verifyRepoIdsMatchSlugs } = await import(
    pathToFileURL(path.join(REPO_ROOT, ".github/actions/run-ad-hoc-agent-ops/stage-repos.mjs")).href
  );
  const targetDir = path.join(makeTemporaryDirectory("stage-symlinks-"), "acme", "lib");
  const captured = [];
  cloneContextRepo({
    repo: "acme/lib",
    targetDir,
    token: "ghs_secret_test_token",
    serverUrl: "https://github.com",
    execImpl(cmd, args) {
      captured.push({ cmd, args });
      if (args.includes("clone")) {
        fs.mkdirSync(path.join(targetDir, ".git"), { recursive: true });
        fs.writeFileSync(path.join(targetDir, "ok.txt"), "safe\n");
        fs.symlinkSync("/etc/hosts", path.join(targetDir, "escape-link"));
        return "";
      }
      return `${"b".repeat(40)}\n`;
    },
  });
  assert.ok(captured[0].args.includes("core.symlinks=false"));
  assert.equal(fs.existsSync(path.join(targetDir, "escape-link")), false);
  assert.equal(fs.existsSync(path.join(targetDir, "ok.txt")), true);

  await assert.rejects(
    verifyRepoIdsMatchSlugs({
      apiUrl: "https://api.github.com",
      token: "tok",
      repoIds: ["101"],
      repos: ["acme/lib"],
      callerVisibility: "private",
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          full_name: "acme/other-repo",
          private: true,
          visibility: "private",
        }),
      }),
    }),
    /does not match validated context-repos/u,
  );

  await assert.rejects(
    verifyRepoIdsMatchSlugs({
      apiUrl: "https://api.github.com",
      token: "tok",
      repoIds: ["101"],
      repos: ["acme/lib"],
      callerVisibility: "public",
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          full_name: "acme/lib",
          private: true,
          visibility: "private",
        }),
      }),
    }),
    /non-public context repository/u,
  );
});

test("prepare-prefetch.mjs enforces redirect allowlist, bounded streaming read, visibility fail-closed, and repo-id errors", async () => {
  const { fetchAllowlistedDocUrl, resolveContextRepoIds } = await import(
    pathToFileURL(path.join(REPO_ROOT, ".github/actions/run-ad-hoc-agent-ops/prepare-prefetch.mjs"))
      .href
  );

  await assert.rejects(
    fetchAllowlistedDocUrl("https://docs.github.com/en", async () => ({
      status: 302,
      headers: new Headers({ location: "https://evil.example.com/pwn" }),
    })),
    /disallowed target/u,
  );

  await assert.rejects(
    fetchAllowlistedDocUrl("https://docs.github.com/en", async () => ({
      status: 302,
      headers: new Headers({
        location: "https://raw.githubusercontent.com/untrusted/repo/main/file.md",
      }),
    })),
    /disallowed target/u,
  );

  let chunksRead = 0;
  const bigStream = new ReadableStream({
    pull(controller) {
      chunksRead += 1;
      controller.enqueue(new Uint8Array(32_768).fill(65));
      if (chunksRead >= 10) controller.close();
    },
  });
  const bounded = await fetchAllowlistedDocUrl("https://docs.github.com/en", async () => ({
    status: 200,
    ok: true,
    body: bigStream,
  }));
  assert.equal(bounded.length, 65_536);
  assert.ok(chunksRead <= 3, `expected bounded stream cancel, read ${chunksRead} chunks`);

  await assert.rejects(
    resolveContextRepoIds({
      apiUrl: "https://api.github.com",
      token: "tok",
      repos: ["acme/private-lib"],
      explicitIds: "101",
      callerVisibility: "public",
    }),
    /public or unverified-visibility caller/u,
  );

  await assert.rejects(
    resolveContextRepoIds({
      apiUrl: "https://api.github.com",
      token: "tok",
      repos: ["acme/lib-a"],
      explicitIds: "101,202",
      callerVisibility: "private",
    }),
    /must match context-repos count/u,
  );

  await assert.rejects(
    resolveContextRepoIds({
      apiUrl: "https://api.github.com",
      token: "tok",
      repos: ["acme/private-lib"],
      explicitIds: "",
      callerVisibility: "public",
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ id: 101, private: true, visibility: "private" }),
      }),
    }),
    /non-public context_repo/u,
  );

  await assert.rejects(
    resolveContextRepoIds({
      apiUrl: "https://api.github.com",
      token: "tok",
      repos: ["acme/missing"],
      explicitIds: "",
      callerVisibility: "private",
      fetchImpl: async () => ({ ok: false, status: 404 }),
    }),
    /HTTP 404/u,
  );
});

test("automation-wip-branch.mjs verifies bot checkpoint commits, restricted paths, and fails closed on API errors", async () => {
  const { resolveVerifiedWipBranch } = await import(
    pathToFileURL(path.join(REPO_ROOT, ".github/scripts/automation-wip-branch.mjs")).href
  );
  const wipSha = "c".repeat(40);
  const mkCore = () => {
    const outputs = {};
    return {
      outputs,
      info() {},
      setOutput(k, v) {
        outputs[k] = v;
      },
    };
  };

  const notFoundCore = mkCore();
  await resolveVerifiedWipBranch({
    github: {
      rest: {
        git: {
          getRef: async () => {
            throw Object.assign(new Error("Not Found"), { status: 404 });
          },
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: notFoundCore,
    env: { SELECTED_ISSUE: "42", BASE_SHA: "a".repeat(40) },
  });
  assert.equal(notFoundCore.outputs["head-sha"], "");

  await assert.rejects(
    resolveVerifiedWipBranch({
      github: {
        rest: {
          git: {
            getRef: async () => {
              throw Object.assign(new Error("Server Error"), { status: 500 });
            },
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: mkCore(),
      env: { SELECTED_ISSUE: "42", BASE_SHA: "a".repeat(40) },
    }),
    /status 500/u,
  );

  const okCore = mkCore();
  await resolveVerifiedWipBranch({
    github: {
      rest: {
        git: { getRef: async () => ({ data: { object: { sha: wipSha } } }) },
        repos: {
          compareCommitsWithBasehead: async () => ({
            data: {
              ahead_by: 1,
              commits: [
                {
                  sha: wipSha,
                  commit: {
                    message: "wip(automation): checkpoint issue #42",
                    verification: { verified: true },
                  },
                  author: {
                    login: "melodic-automation-lanes[bot]",
                    type: "Bot",
                  },
                },
              ],
              files: [{ filename: "src/app.ts" }],
            },
          }),
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: okCore,
    env: { SELECTED_ISSUE: "42", BASE_SHA: "a".repeat(40) },
  });
  assert.equal(okCore.outputs["head-sha"], wipSha);

  const restrictedCore = mkCore();
  await resolveVerifiedWipBranch({
    github: {
      rest: {
        git: { getRef: async () => ({ data: { object: { sha: wipSha } } }) },
        repos: {
          compareCommitsWithBasehead: async () => ({
            data: {
              ahead_by: 1,
              commits: [
                {
                  sha: wipSha,
                  commit: {
                    message: "wip(automation): checkpoint issue #42",
                    verification: { verified: true },
                  },
                  author: {
                    login: "melodic-automation-lanes[bot]",
                    type: "Bot",
                  },
                },
              ],
              files: [{ filename: ".github/workflows/evil.yml" }],
            },
          }),
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: restrictedCore,
    env: { SELECTED_ISSUE: "42", BASE_SHA: "a".repeat(40) },
  });
  assert.equal(restrictedCore.outputs["head-sha"], "");

  const humanCore = mkCore();
  await resolveVerifiedWipBranch({
    github: {
      rest: {
        git: { getRef: async () => ({ data: { object: { sha: wipSha } } }) },
        repos: {
          compareCommitsWithBasehead: async () => ({
            data: {
              ahead_by: 1,
              commits: [
                {
                  sha: wipSha,
                  commit: {
                    message: "wip(automation): checkpoint issue #42",
                    verification: { verified: true },
                  },
                  author: { login: "random-user", type: "User" },
                },
              ],
              files: [{ filename: "src/app.ts" }],
            },
          }),
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: humanCore,
    env: { SELECTED_ISSUE: "42", BASE_SHA: "a".repeat(40) },
  });
  assert.equal(humanCore.outputs["head-sha"], "");
});
