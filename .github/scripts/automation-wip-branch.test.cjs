"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

test("automation-wip-branch.mjs verifies bot checkpoint commits, restricted paths, and fails closed on API errors", async () => {
  const { resolveVerifiedWipBranch } = await import("./automation-wip-branch.mjs");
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
                  committer: {
                    login: "web-flow",
                    id: 19_864_447,
                    type: "User",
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

  const spoofCore = mkCore();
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
                  committer: {
                    login: "evil-human",
                    id: 999,
                    type: "User",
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
    core: spoofCore,
    env: { SELECTED_ISSUE: "42", BASE_SHA: "a".repeat(40) },
  });
  assert.equal(spoofCore.outputs["head-sha"], "");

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

  const instructionCore = mkCore();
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
                  committer: {
                    login: "web-flow",
                    id: 19_864_447,
                    type: "User",
                  },
                },
              ],
              files: [{ filename: "docs/CLAUDE.md" }],
            },
          }),
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: instructionCore,
    env: { SELECTED_ISSUE: "42", BASE_SHA: "a".repeat(40) },
  });
  assert.equal(instructionCore.outputs["head-sha"], "");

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
