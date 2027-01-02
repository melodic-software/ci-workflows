import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { SecurityGuardError } from "#shared/kernel/index.ts";

import { makeCodexInvocation, readCodexConfig } from "./harnesses/codex/codex.fixture.ts";
import { makeGeminiInvocation } from "./harnesses/gemini/gemini.fixture.ts";
import type { PreparedHarnessInvocation } from "./harnesses/types.ts";
import { isolatedSandbox, makeInvocation } from "./harnesses.fixture.ts";
import { getHarnessDriver, HARNESS_DRIVERS } from "./index.ts";

test("the claude-code driver creates a 0700 isolated $HOME and strips ambient credentials", () => {
  const ambient = {
    PATH: "/usr/bin:/bin",
    HOME: "/tmp/do-not-leak-host-home",
    OPENAI_API_KEY: "ambient-openai-secret",
    ANTHROPIC_API_KEY: "ambient-anthropic-secret",
    GEMINI_API_KEY: "ambient-gemini-secret",
    GITHUB_ACTIONS: "true",
    CI_REPOSITORY_VISIBILITY: "public",
    PLAYWRIGHT_BROWSERS_PATH: "/opt/browsers",
  };
  const prepared = getHarnessDriver("anthropic").prepareInvocation({
    invocation: makeInvocation(),
    promptText: "Review diff cleanly.",
    jsonSchema: {
      type: "object",
      required: ["verdict"],
      properties: { verdict: { type: "string" } },
    },
    mcpServers: [
      {
        name: "docs",
        transport: "stdio",
        command: "npx",
        args: ["docs-mcp"],
        allowedStages: ["code-review"],
      },
      {
        name: "blocked-stage-mcp",
        transport: "stdio",
        command: "npx",
        args: ["other"],
        allowedStages: ["work-implementation"],
      },
    ],
    baseEnv: ambient,
  });

  try {
    assert.notEqual(prepared.env.HOME, ambient.HOME);
    assert.equal(prepared.env.GITHUB_ACTIONS, "true");
    assert.equal(prepared.env.CI_REPOSITORY_VISIBILITY, "public");
    assert.equal(prepared.env.PLAYWRIGHT_BROWSERS_PATH, "/opt/browsers");
    assert.equal(prepared.env.CLAUDE_CODE_OAUTH_TOKEN, "oauth-secret-value-1234");
    for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"]) {
      assert.equal(prepared.env[key], undefined);
    }
    const mode = fs.statSync(path.dirname(prepared.isolatedHomeDir)).mode & 0o777;
    assert.equal(mode, 0o700);
    assert.equal(
      prepared.settingsFiles.some((file) => file.endsWith(".claude-mcp.json")),
      true,
    );
    for (const settingsPath of prepared.settingsFiles) {
      const fileMode = fs.statSync(settingsPath).mode & 0o777;
      assert.equal(fileMode, 0o600);
    }
  } finally {
    prepared.cleanup();
  }
});

test("a shell command of each agent sees CI=true, and no secret or other GitHub variable", () => {
  const jobEnv = {
    PATH: process.env.PATH,
    GITHUB_ACTIONS: "true",
    RUNNER_ENVIRONMENT: "github-hosted",
    GITHUB_TOKEN: "job-secret",
    GH_TOKEN: "job-secret",
    ACTIONS_RUNTIME_TOKEN: "job-secret",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "job-secret",
    ANTHROPIC_API_KEY: "job-secret",
    GITHUB_ENV: "/runner/set_env",
    GITHUB_REPOSITORY: "owner/repository",
    GITHUB_SHA: "0a43aac",
    RUNNER_TEMP: "/runner/_temp",
    CI_JOB_TOKEN: "job-secret",
  };
  const shells = {
    "claude-code": {
      invocation: makeInvocation({ sandbox: isolatedSandbox("bwrap") }),
      readEnv: ({ args = [], env }: PreparedHarnessInvocation) => {
        const settings = JSON.parse(
          fs.readFileSync(args[args.indexOf("--settings") + 1] ?? "", "utf8"),
        );
        const denied = settings.sandbox.credentials.envVars.map(
          ({ name }: { name: string }) => name,
        );
        return Object.entries(env).filter(([name]) => !denied.includes(name));
      },
    },
    codex: {
      invocation: makeCodexInvocation(),
      readEnv: (prepared: PreparedHarnessInvocation) => [
        ["PATH", prepared.env.PATH],
        ...[
          ...(readCodexConfig(prepared).split("[shell_environment_policy.set]")[1] ?? "").matchAll(
            /^(\w+) = (".*")$/gmu,
          ),
        ].map(([, name, value]) => [name, JSON.parse(value ?? "")]),
      ],
    },
    gemini: {
      invocation: makeGeminiInvocation(),
      readEnv: ({ env }: PreparedHarnessInvocation) => {
        const settings = JSON.parse(
          fs.readFileSync(env.GEMINI_CLI_SYSTEM_SETTINGS_PATH ?? "", "utf8"),
        );
        const { blocked } = settings.security.environmentVariableRedaction;
        return Object.entries(env).filter(([name]) => !blocked.includes(name));
      },
    },
  };
  for (const [name, { invocation, readEnv }] of Object.entries(shells)) {
    const prepared = getHarnessDriver(name).prepareInvocation({
      invocation,
      promptText: "Run the tests.",
      baseEnv: jobEnv,
    });
    try {
      const printed = execFileSync("bash", ["--norc", "--noprofile", "-c", "env"], {
        env: Object.fromEntries(readEnv(prepared)),
        encoding: "utf8",
      });
      const lines = printed.trimEnd().split("\n");
      assert.deepEqual(
        lines.filter((line) => /^(?:CI|GITHUB|GH|ACTIONS|RUNNER)(?:_\w+)?=/u.test(line)).sort(),
        ["CI=true", "GITHUB_ACTIONS=true"],
        name,
      );
      for (const secret of ["job-secret", invocation.credential.value]) {
        assert.equal(printed.includes(secret), false, name);
      }
    } finally {
      prepared.cleanup();
    }
  }
});

test("a harness or provider without a driver is refused", () => {
  for (const name of [
    "codex-cli",
    "gemini-cli",
    "opencode",
    "openai-compatible-http",
    "custom-command",
  ]) {
    assert.throws(
      () => getHarnessDriver(name),
      (error: unknown) => error instanceof SecurityGuardError && error.code === "UNKNOWN_PROVIDER",
      name,
    );
  }
});

test("claude-code driver enforces --project-config-root, --strict-mcp-config, --mcp-config, maxTurns notice, and blocks bypassPermissions", () => {
  const driver = HARNESS_DRIVERS["claude-code"];
  assert.throws(
    () =>
      driver.prepareInvocation({
        invocation: makeInvocation({ permissionMode: "bypassPermissions" }),
        promptText: "hi",
      }),
    SecurityGuardError,
  );

  const prepared = driver.prepareInvocation({
    invocation: makeInvocation({ tools: ["read", "shell"] }),
    promptText: "Verify architecture.",
    jsonSchema: { type: "object" },
    mcpServers: [
      {
        name: "github",
        transport: "stdio",
        command: "node",
        args: ["mcp.js"],
        envSecretRefs: ["GH_TOKEN"],
        allowedStages: ["code-review"],
      },
    ],
    mcpSecrets: { GH_TOKEN: "gh-secret-999" },
  });

  try {
    const args = prepared.args ?? [];
    const configRoot = args[args.indexOf("--project-config-root") + 1] ?? "";
    assert.equal(path.dirname(configRoot), fs.realpathSync(path.dirname(prepared.isolatedHomeDir)));
    assert.equal(args[args.indexOf("--permission-prompts") + 1], "none");
    assert.ok(args.includes("--strict-mcp-config"));
    assert.ok(args.includes("--mcp-config"));
    assert.ok(args.includes("--settings"));
    assert.ok(args.includes("--json-schema"));
    assert.equal(prepared.discloseLimits?.maxTurns, true);
    assert.match(prepared.stdinText, /max_turns=12/u);
    assert.equal(prepared.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "1");
    assert.equal(prepared.env.CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK, "1");
  } finally {
    prepared.cleanup();
  }
});

test("claude-code driver writes the main conversation's prompt cache for 5 minutes, whatever the job environment asks for", () => {
  const prepared = HARNESS_DRIVERS["claude-code"].prepareInvocation({
    invocation: makeInvocation(),
    promptText: "Review.",
    baseEnv: { PATH: "/usr/bin:/bin", CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" },
  });
  prepared.cleanup();
  assert.equal(prepared.env.CLAUDE_CODE_PROMPT_CACHE_TTL, "5m");
});

test("claude-code driver refuses an allowed Bash that --tools does not load, and names the tools of every run", () => {
  const driver = HARNESS_DRIVERS["claude-code"];
  for (const allowedTools of [["Read", "Bash"], ["shell"], ["Bash(npm test)"], ["PowerShell"]]) {
    assert.throws(
      () =>
        driver.prepareInvocation({
          invocation: makeInvocation({ stage: "spec-verify", allowedTools }),
          promptText: "Verify spec.",
        }),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "ALLOWED_TOOL_NOT_LOADED",
    );
  }

  const canonical = driver.prepareInvocation({
    invocation: makeInvocation({ tools: ["shell"], allowedTools: ["Bash"] }),
    promptText: "Verify spec.",
  });
  canonical.cleanup();

  const prepared = driver.prepareInvocation({
    invocation: makeInvocation({
      stage: "spec-verify",
      tools: ["Read", "Grep", "Glob", "Bash"],
      allowedTools: ["Read", "Grep", "Glob", "Bash"],
    }),
    promptText: "Verify spec.",
  });
  try {
    const args = prepared.args ?? [];
    assert.equal(args[args.indexOf("--tools") + 1], "Read,Grep,Glob,Bash");
  } finally {
    prepared.cleanup();
  }

  for (const allowedTools of [["read", "search"], []]) {
    const unnamed = driver.prepareInvocation({
      invocation: makeInvocation({ allowedTools }),
      promptText: "Review.",
    });
    unnamed.cleanup();
    const args = unnamed.args ?? [];
    assert.equal(args[args.indexOf("--tools") + 1], "Read,Grep,Glob");
  }
});

test("claude-code driver refuses each tool that changes files in a read-only stage", () => {
  const prepare = (allowedTools: readonly string[]) =>
    HARNESS_DRIVERS["claude-code"].prepareInvocation({
      invocation: makeInvocation({ tools: ["Bash"], allowedTools }),
      promptText: "Review.",
      allowedEffects: ["read-only"],
    });
  for (const tool of ["edit", "Write", "MultiEdit", "NotebookEdit", "Edit(src/**)"]) {
    assert.throws(
      () => prepare(["Read", tool]),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "READ_ONLY_CAPABILITY_VIOLATION",
      tool,
    );
  }
  prepare(["Read", "Grep", "Glob", "Bash", "Bash(git diff *)", "mcp__docs__edit"]).cleanup();
});

test("claude-code driver maps capability toolProfile into native tool flags and blocks workspace-edit on read-only stages", () => {
  const driver = HARNESS_DRIVERS["claude-code"];
  const readonlyPrepared = driver.prepareInvocation({
    invocation: makeInvocation({
      stage: "ad-hoc",
      allowedTools: [],
      toolProfile: "readonly-inspect",
    }),
    allowedEffects: ["read-only"],
    promptText: "Inspect only.",
  });
  try {
    const args = readonlyPrepared.args ?? [];
    assert.equal(args[args.indexOf("--tools") + 1], "Read,Grep,Glob,WebFetch,WebSearch");
    assert.equal(args[args.indexOf("--allowedTools") + 1], "Read,Grep,Glob");
    assert.equal(args[args.indexOf("--disallowedTools") + 1], "Edit,MultiEdit,Write,Bash");
  } finally {
    readonlyPrepared.cleanup();
  }

  const editPrepared = driver.prepareInvocation({
    invocation: makeInvocation({
      stage: "ad-hoc-draft",
      allowedTools: [],
      toolProfile: "workspace-edit",
      sandbox: isolatedSandbox("bwrap"),
    }),
    allowedEffects: ["read-only", "branch-push"],
    promptText: "Edit workspace.",
  });
  try {
    const args = editPrepared.args ?? [];
    assert.equal(
      args[args.indexOf("--tools") + 1],
      "Read,Grep,Glob,WebFetch,WebSearch,Edit,MultiEdit,Write,Bash",
    );
    assert.equal(
      args[args.indexOf("--allowedTools") + 1],
      `Read,Grep,Glob,Edit(/${process.cwd()}/**)`,
    );
    assert.equal(args.includes("--disallowedTools"), false);
  } finally {
    editPrepared.cleanup();
  }

  assert.throws(
    () =>
      driver.prepareInvocation({
        invocation: makeInvocation({
          stage: "ad-hoc",
          allowedTools: [],
          toolProfile: "workspace-edit",
          sandbox: isolatedSandbox("bwrap"),
        }),
        allowedEffects: ["read-only"],
        promptText: "Must fail.",
      }),
    (error: unknown) =>
      error instanceof SecurityGuardError && error.code === "READ_ONLY_CAPABILITY_VIOLATION",
  );
});
