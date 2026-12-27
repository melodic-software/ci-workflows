"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

test("stage-repos.mjs removes tracked symlinks pointing outside clone dir and rejects repo-id/visibility mismatches", async () => {
  const { runStageRepos } = await import(
    pathToFileURL(path.join(REPO_ROOT, ".github/actions/run-ad-hoc-agent-ops/stage-repos.mjs")).href
  );
  const contextDir = makeTemporaryDirectory("stage-symlinks-");
  const capabilityInstructionsPath = path.join(contextDir, "capability-instructions.md");
  const capabilityInstructionsOriginal = "# Capability Instructions: `simplify-code`\nPinned.\n";
  fs.writeFileSync(capabilityInstructionsPath, capabilityInstructionsOriginal, "utf8");
  const targetDir = path.join(contextDir, "repos", "acme", "lib");
  const captured = [];
  await runStageRepos({
    env: {
      GITHUB_REPOSITORY: "acme/app",
      CONTEXT_DIR: contextDir,
      CONTEXT_REPOS: "acme/lib",
      CONTEXT_REPO_IDS: "101",
      CALLER_REPO_VISIBILITY: "private",
      GH_TOKEN: "ghs_secret_test_token",
      GITHUB_SERVER_URL: "https://github.com",
      TARGET_ARTIFACT_NAME: "art",
    },
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        full_name: "acme/lib",
        private: true,
        visibility: "private",
      }),
    }),
    execImpl(cmd, args) {
      captured.push({ cmd, args });
      if (args.includes("clone")) {
        fs.mkdirSync(path.join(targetDir, ".git"), { recursive: true });
        fs.mkdirSync(path.join(targetDir, "sub", ".claude"), { recursive: true });
        fs.writeFileSync(path.join(targetDir, "ok.txt"), "safe\n");
        fs.writeFileSync(path.join(targetDir, "sub", "CLAUDE.md"), "injected\n");
        fs.writeFileSync(path.join(targetDir, "CLAUDE.local.md"), "local\n");
        fs.writeFileSync(path.join(targetDir, "sub", ".claude", "settings.json"), "{}\n");
        fs.symlinkSync("/etc/hosts", path.join(targetDir, "escape-link"));
        return "";
      }
      return `${"b".repeat(40)}\n`;
    },
  });
  assert.ok(captured[0].args.includes("core.symlinks=false"));
  assert.equal(fs.existsSync(path.join(targetDir, "escape-link")), false);
  assert.equal(fs.existsSync(path.join(targetDir, "sub", "CLAUDE.md")), false);
  assert.equal(fs.existsSync(path.join(targetDir, "CLAUDE.local.md")), false);
  assert.equal(fs.existsSync(path.join(targetDir, "sub", ".claude")), false);
  assert.equal(fs.existsSync(path.join(targetDir, "ok.txt")), true);
  assert.equal(
    fs.readFileSync(capabilityInstructionsPath, "utf8"),
    capabilityInstructionsOriginal,
    "stage-repos.mjs must preserve pre-staged trusted capability-instructions.md unmodified",
  );

  await assert.rejects(
    runStageRepos({
      env: {
        GITHUB_REPOSITORY: "acme/app",
        CONTEXT_DIR: makeTemporaryDirectory("stage-mismatch-"),
        CONTEXT_REPOS: "acme/lib",
        CONTEXT_REPO_IDS: "101",
        CALLER_REPO_VISIBILITY: "private",
        GH_TOKEN: "tok",
      },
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
    runStageRepos({
      env: {
        GITHUB_REPOSITORY: "acme/app",
        CONTEXT_DIR: makeTemporaryDirectory("stage-internal-"),
        CONTEXT_REPOS: "acme/lib",
        CONTEXT_REPO_IDS: "101",
        CALLER_REPO_VISIBILITY: "internal",
        GH_TOKEN: "tok",
      },
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          full_name: "acme/lib",
          private: true,
          visibility: "private",
        }),
      }),
    }),
    /caller visibility "internal"/u,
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
    /caller visibility "public"/u,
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

test("prepare-prefetch.mjs supports repo-configured allowedPrefetchHosts, redirect validation, and content-type enforcement", async () => {
  const { fetchAllowlistedDocUrl } = await import(
    pathToFileURL(path.join(REPO_ROOT, ".github/actions/run-ad-hoc-agent-ops/prepare-prefetch.mjs"))
      .href
  );

  const fetched = [];
  const doc = await fetchAllowlistedDocUrl(
    "https://threejs.org/docs/index.html",
    async (url) => {
      fetched.push(url);
      if (url === "https://threejs.org/docs/index.html") {
        return {
          status: 302,
          headers: new Headers({ location: "https://pixijs.com/guides/basics" }),
        };
      }
      return {
        status: 200,
        ok: true,
        headers: new Headers({ "content-type": "text/markdown; charset=utf-8" }),
        text: async () => "# PixiJS Guide",
      };
    },
    { allowedPrefetchHosts: ["threejs.org", "pixijs.com"] },
  );
  assert.equal(doc, "# PixiJS Guide");
  assert.deepEqual(fetched, [
    "https://threejs.org/docs/index.html",
    "https://pixijs.com/guides/basics",
  ]);

  await assert.rejects(
    fetchAllowlistedDocUrl("https://threejs.org/docs/index.html", async () => ({
      status: 200,
      ok: true,
      text: async () => "should not fetch",
    })),
    /disallowed host/u,
  );

  await assert.rejects(
    fetchAllowlistedDocUrl(
      "https://threejs.org/docs/index.html",
      async () => ({
        status: 302,
        headers: new Headers({ location: "https://evil.example.com/ssrf" }),
      }),
      { allowedPrefetchHosts: ["threejs.org"] },
    ),
    /disallowed target/u,
  );

  await assert.rejects(
    fetchAllowlistedDocUrl(
      "https://threejs.org/docs/index.html",
      async () => ({
        status: 302,
        headers: new Headers({ location: "http://threejs.org/downgrade" }),
      }),
      { allowedPrefetchHosts: ["threejs.org"] },
    ),
    /disallowed target/u,
  );

  await assert.rejects(
    fetchAllowlistedDocUrl(
      "https://threejs.org/docs/index.html",
      async () => ({
        status: 302,
        headers: new Headers({}),
      }),
      { allowedPrefetchHosts: ["threejs.org"] },
    ),
    /without a Location header/u,
  );

  await assert.rejects(
    fetchAllowlistedDocUrl(
      "https://threejs.org/docs/binary.bin",
      async () => ({
        status: 200,
        ok: true,
        headers: new Headers({ "content-type": "application/octet-stream" }),
        text: async () => "binary",
      }),
      { allowedPrefetchHosts: ["threejs.org"] },
    ),
    /disallowed Content-Type/u,
  );

  await assert.rejects(
    fetchAllowlistedDocUrl(
      "https://threejs.org/docs/index.html",
      async (url) => {
        if (url === "https://threejs.org/docs/index.html") {
          return {
            status: 302,
            headers: new Headers({ location: "https://pixijs.com/manual.pdf" }),
          };
        }
        return {
          status: 200,
          ok: true,
          headers: new Headers({ "content-type": "application/pdf" }),
          text: async () => "%PDF",
        };
      },
      { allowedPrefetchHosts: ["threejs.org", "pixijs.com"] },
    ),
    /disallowed Content-Type/u,
  );

  await assert.rejects(
    fetchAllowlistedDocUrl("https://docs.github.com/en", async () => ({ status: 200, ok: true }), {
      allowedPrefetchHosts: ["169.254.169.254"],
    }),
    /Invalid allowedPrefetchHosts/u,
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
