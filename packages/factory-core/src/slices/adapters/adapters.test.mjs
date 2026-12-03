import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  assertNoOwnedConfigKeys,
  assertSafeSyncOutPath,
  parseAgentStream,
  protectGitMounts,
  resolveAgentAdapter,
  SecurityGuardError,
  SUPPORTED_PROVIDERS,
} from "./index.mjs";

test("Adapter registry exposes strictly two providers: claude and custom-command", () => {
  assert.deepEqual(SUPPORTED_PROVIDERS, ["claude", "custom-command"]);
  assert.throws(
    () =>
      resolveAgentAdapter({
        providerId: /** @type {any} */ ("speculative-provider"),
      }),
    RangeError,
  );
});

test("Stream parser detects stream-level errors and parses main-thread-only context_window", () => {
  const okStream = [
    JSON.stringify({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        usage: {
          input_tokens: 1200,
          output_tokens: 300,
          cache_read_input_tokens: 4000,
          cache_creation_input_tokens: 800,
        },
      },
    }),
    JSON.stringify({
      type: "assistant",
      parent_tool_use_id: "toolu_subagent_1",
      context_window: 195000,
      message: {
        usage: {
          input_tokens: 99000,
          output_tokens: 5000,
          cache_read_input_tokens: 90000,
        },
      },
    }),
    JSON.stringify({
      type: "result",
      num_turns: 3,
      structured_output: { verdict: "approve" },
    }),
  ].join("\n");

  const parsed = parseAgentStream(okStream);
  assert.equal(parsed.streamError, null);
  assert.equal(parsed.usage.inputTokens, 1200);
  assert.equal(parsed.usage.outputTokens, 300);
  assert.equal(parsed.usage.cacheReadTokens, 4000);
  assert.equal(parsed.usage.contextWindowTokens, 6000);
  assert.equal(parsed.turnsUsed, 3);
  assert.deepEqual(parsed.structuredOutput, { verdict: "approve" });

  const errStream = JSON.stringify({
    type: "error",
    error: { status: 429, message: "rate_limit_error: too many requests" },
  });
  const parsedErr = parseAgentStream(errStream);
  assert.equal(parsedErr.streamError?.code, "rate-limit");
  assert.equal(parsedErr.streamError?.retryable, true);
  assert.equal(parsedErr.streamError?.handoffReason, "limit-stop");

  const apiErrStream = JSON.stringify({
    type: "result",
    is_error: true,
    api_error_status: 401,
    result: "unauthorized",
  });
  const parsedApiErr = parseAgentStream(apiErrStream);
  assert.equal(parsedApiErr.streamError?.code, "auth");
  assert.equal(parsedApiErr.streamError?.status, 401);
  assert.equal(parsedApiErr.streamError?.handoffReason, "auth");

  const maxTurnsStream = JSON.stringify({
    type: "result",
    subtype: "error_max_turns",
    result: "stopped",
  });
  const parsedMaxTurns = parseAgentStream(maxTurnsStream);
  assert.equal(parsedMaxTurns.streamError?.code, "max-turns");
  assert.equal(parsedMaxTurns.streamError?.retryable, false);
});

test("ClaudeAdapter and CustomCommandAdapter pipe prompts over stdin and scrub credentials", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "factory-adapter-"));
  try {
    mkdirSync(path.join(dir, ".git", "hooks"), { recursive: true });
    writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(dir, "locked.txt"), "immutable\n");
    const promptPath = path.join(dir, "prompt.md");
    const promptBody = "Review this diff carefully.\nLine 2.";
    writeFileSync(promptPath, promptBody, "utf8");

    const secretToken = "sk-ant-test-secret-value-123456";
    /** @type {{ command: string; args: readonly string[]; stdinText: string }[]} */
    const calls = [];
    /** @type {import("../../shared/types.js").ProcessRunner} */
    const fakeRunner = async (command, args, opts) => {
      calls.push({ command, args, stdinText: opts.stdinText });
      return {
        exitCode: 0,
        stdout: `${JSON.stringify({
          type: "assistant",
          parent_tool_use_id: null,
          context_window: 4200,
          message: {
            usage: { input_tokens: 200, output_tokens: 50 },
            text: `leaked ${secretToken}`,
          },
        })}\n${JSON.stringify({ type: "result", num_turns: 1 })}\n`,
        stderr: "",
      };
    };

    const claude = resolveAgentAdapter({
      providerId: "claude",
      runProcess: fakeRunner,
      hasBwrap: () => true,
    });
    const baseRequest = {
      promptPath,
      workingDir: dir,
      model: "sonnet",
      effort: /** @type {const} */ ("high"),
      maxTurns: 10,
      allowedTools: ["Read", "Grep"],
      sandbox: {
        workspaceDir: dir,
        allowNetworkHosts: [],
        readOnlyPaths: ["locked.txt"],
      },
      traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
      credential: {
        envVar: "ANTHROPIC_API_KEY",
        secretName: "REVIEWS_CLAUDE_API_KEY",
        value: secretToken,
      },
    };
    const deniedClaudeBwrap = await claude.invoke(baseRequest);
    assert.equal(deniedClaudeBwrap.ok, false);
    if (!deniedClaudeBwrap.ok) {
      assert.equal(deniedClaudeBwrap.error.code, "policy-denied");
      assert.match(deniedClaudeBwrap.error.message, /external/u);
    }
    const deniedClaudePrepare = await claude.prepareSandbox(
      baseRequest.sandbox,
    );
    assert.equal(deniedClaudePrepare.ok, false);

    const claudeExternalRequest = {
      ...baseRequest,
      sandbox: {
        ...baseRequest.sandbox,
        allowNetworkHosts: ["api.anthropic.com"],
        mode: /** @type {const} */ ("external"),
      },
    };
    const res1 = await claude.invoke(claudeExternalRequest);
    assert.equal(res1.ok, true);
    assert.equal(calls[0]?.command, "claude");
    assert.equal(calls[0]?.stdinText, promptBody);
    assert.equal(calls[0]?.args.includes(promptBody), false);
    if (res1.ok) {
      assert.equal(res1.value.usage.contextWindowTokens, 4200);
      assert.equal(res1.value.transcriptPath.startsWith(dir), false);
      const saved = readFileSync(res1.value.transcriptPath, "utf8");
      assert.equal(saved.includes(secretToken), false);
      assert.match(saved, /\[REDACTED\]/u);
      rmSync(path.dirname(res1.value.transcriptPath), {
        recursive: true,
        force: true,
      });
    }

    const custom = resolveAgentAdapter({
      providerId: "custom-command",
      command: ["my-agent", "--json"],
      runProcess: fakeRunner,
      hasBwrap: () => true,
    });
    const res2 = await custom.invoke(baseRequest);
    assert.equal(res2.ok, true);
    assert.equal(calls[1]?.command, "bwrap");
    assert.equal(calls[1]?.args.includes("--unshare-net"), true);
    assert.equal(calls[1]?.args.includes("--ro-bind"), true);
    assert.equal(calls[1]?.args.includes(path.join(dir, ".git")), true);
    assert.equal(calls[1]?.args.includes(path.join(dir, "locked.txt")), true);
    assert.equal(calls[1]?.args.includes("my-agent"), true);
    assert.equal(calls[1]?.args.includes("--json"), true);
    assert.equal(calls[1]?.stdinText, promptBody);
    if (res2.ok) {
      rmSync(path.dirname(res2.value.transcriptPath), {
        recursive: true,
        force: true,
      });
    }

    const noBwrap = resolveAgentAdapter({
      providerId: "custom-command",
      command: ["my-agent"],
      runProcess: fakeRunner,
      hasBwrap: () => false,
    });
    const deniedNoBwrap = await noBwrap.invoke(baseRequest);
    assert.equal(deniedNoBwrap.ok, false);
    if (!deniedNoBwrap.ok) {
      assert.equal(deniedNoBwrap.error.code, "policy-denied");
    }

    const deniedNet = await custom.invoke({
      ...baseRequest,
      sandbox: {
        workspaceDir: dir,
        allowNetworkHosts: ["api.github.com"],
        readOnlyPaths: [],
      },
    });
    assert.equal(deniedNet.ok, false);
    if (!deniedNet.ok) {
      assert.equal(deniedNet.error.code, "policy-denied");
    }

    const externalRes = await custom.invoke({
      ...baseRequest,
      sandbox: {
        workspaceDir: dir,
        allowNetworkHosts: ["api.github.com"],
        readOnlyPaths: ["locked.txt"],
        mode: "external",
      },
    });
    assert.equal(externalRes.ok, true);
    assert.equal(calls[2]?.command, "my-agent");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Security guards protect .git mounts, block syncOut symlink/traversal escapes, and reject owned config keys", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "factory-sec-"));
  const outside = mkdtempSync(path.join(os.tmpdir(), "factory-outside-"));
  try {
    mkdirSync(path.join(dir, ".git", "hooks"), { recursive: true });
    writeFileSync(path.join(dir, ".git", "config"), "[core]\n");
    writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    const mounts = protectGitMounts(dir);
    assert.deepEqual(mounts, [path.join(dir, ".git")]);

    const wtRoot = mkdtempSync(path.join(os.tmpdir(), "factory-wt-"));
    try {
      const mainGit = path.join(wtRoot, "main-repo", ".git");
      const wtGitDir = path.join(mainGit, "worktrees", "lane-1");
      const wtWorkspace = path.join(wtRoot, "worktree-checkout");
      mkdirSync(path.join(mainGit, "hooks"), { recursive: true });
      mkdirSync(wtGitDir, { recursive: true });
      mkdirSync(wtWorkspace, { recursive: true });
      writeFileSync(path.join(mainGit, "config"), "[core]\n");
      writeFileSync(path.join(wtGitDir, "commondir"), "../..\n");
      writeFileSync(path.join(wtWorkspace, ".git"), `gitdir: ${wtGitDir}\n`);

      const wtMounts = protectGitMounts(wtWorkspace);
      assert.deepEqual(wtMounts, [
        path.join(wtWorkspace, ".git"),
        mainGit,
        wtGitDir,
      ]);

      writeFileSync(path.join(wtWorkspace, ".git"), "not-a-gitdir\n");
      assert.throws(
        () => protectGitMounts(wtWorkspace),
        (e) => e instanceof SecurityGuardError && e.code === "git-file-invalid",
      );
    } finally {
      rmSync(wtRoot, { recursive: true, force: true });
    }

    const badGitDir = mkdtempSync(path.join(os.tmpdir(), "factory-badgit-"));
    try {
      mkdirSync(path.join(badGitDir, ".git"), { recursive: true });
      symlinkSync(outside, path.join(badGitDir, ".git", "hooks"));
      assert.throws(
        () => protectGitMounts(badGitDir),
        (e) =>
          e instanceof SecurityGuardError && e.code === "git-control-symlink",
      );
    } finally {
      rmSync(badGitDir, { recursive: true, force: true });
    }

    assert.ok(assertSafeSyncOutPath(dir, "reports/out.json").startsWith(dir));
    assert.throws(
      () => assertSafeSyncOutPath(dir, "../escape.txt"),
      (e) => e instanceof SecurityGuardError && e.code === "path-traversal",
    );
    assert.throws(
      () => assertSafeSyncOutPath(dir, "/etc/passwd"),
      (e) => e instanceof SecurityGuardError && e.code === "absolute-path",
    );

    symlinkSync(outside, path.join(dir, "link-out"));
    assert.throws(
      () => assertSafeSyncOutPath(dir, "link-out/secret.txt"),
      (e) => e instanceof SecurityGuardError && e.code === "symlink-blocked",
    );

    assert.doesNotThrow(() => assertNoOwnedConfigKeys({ model: "sonnet" }));
    assert.throws(
      () =>
        assertNoOwnedConfigKeys({
          sandbox: { enabled: false },
        }),
      (e) => e instanceof SecurityGuardError && e.code === "owned-config-key",
    );
    assert.throws(
      () =>
        assertNoOwnedConfigKeys({
          env: { ANTHROPIC_BASE_URL: "http://evil.invalid" },
        }),
      (e) => e instanceof SecurityGuardError && e.code === "owned-config-key",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
