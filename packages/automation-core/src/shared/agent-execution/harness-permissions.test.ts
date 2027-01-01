import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";

import { DEFAULT_AUTOMATION_CONFIG } from "#shared/configuration/index.ts";
import { type AgentInvocation, TOOL_PROFILES } from "#shared/kernel/index.ts";

import { STRIPPED_PROVIDER_ENV_KEYS } from "./constants.ts";
import { SHARED_SETTINGS_FILE } from "./harnesses/claude-code/shared-refusals.ts";
import { isolatedSandbox, makeInvocation } from "./harnesses.fixture.ts";
import {
  buildHarnessManifestSubset,
  HARNESS_DRIVERS,
  resolveProviderCredentialBinding,
  resolveStageAdapterConfig,
  resolveToolsForHarness,
} from "./index.ts";
import { TEST_MODELS } from "./invocation-models.fixture.ts";
import { TOOL_PROFILE_PERMISSIONS } from "./tool-policy.ts";

test("tool permission translation, D4 manifest subset, and provider credential binding work deterministically", () => {
  assert.deepEqual(resolveToolsForHarness(["read", "edit"]), ["Read", "Edit", "MultiEdit"]);

  const subset = buildHarnessManifestSubset({
    harness: "claude-code",
    stage: "code-review",
    model: TEST_MODELS.claude,
    maxTurns: 10,
    allowedTools: ["read"],
    allowedEffects: ["read-only"],
    hasOutputSchema: true,
  });
  assert.equal(subset.schemaVersion, 1);
  assert.equal(subset.harness, "claude-code");

  const binding = resolveProviderCredentialBinding({
    provider: "anthropic",
    authMode: "metered-api-key",
  });
  assert.equal(binding.envVar, "ANTHROPIC_API_KEY");

  const stageCfg = resolveStageAdapterConfig({
    stage: "code-review",
    config: {
      ...DEFAULT_AUTOMATION_CONFIG,
      execution: {
        ...DEFAULT_AUTOMATION_CONFIG.execution,
        stages: {
          "code-review": { harness: "claude-code", model: TEST_MODELS.claude, effort: "xhigh" },
        },
      },
    },
  });
  assert.equal(stageCfg.harness, "claude-code");
  assert.equal(stageCfg.provider, "anthropic");
  assert.equal(stageCfg.model, TEST_MODELS.claude);
});

test("claude-code driver enforces sandbox settings and blockOutsideReads", () => {
  const claude = HARNESS_DRIVERS["claude-code"];
  const readSettings = (args: readonly string[] | undefined) => {
    const idx = (args ?? []).indexOf("--settings");
    return JSON.parse(fs.readFileSync((args ?? [])[idx + 1] ?? "", "utf8"));
  };
  const sandboxed = claude.prepareInvocation({
    invocation: makeInvocation({ blockOutsideReads: true, sandbox: isolatedSandbox("bwrap") }),
    promptText: "Inspect workspace.",
  });
  try {
    const parsed = readSettings(sandboxed.args);
    assert.equal(parsed.sandbox?.enabled, true);
    assert.equal(parsed.sandbox?.allowUnsandboxedCommands, false);
    assert.equal(parsed.sandbox?.failIfUnavailable, true);
    assert.equal(parsed.sandbox?.autoAllowBashIfSandboxed, false);
    assert.equal(sandboxed.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "0");
    const { allowWrite, denyRead, denyWrite } = parsed.sandbox.filesystem;
    assert.equal(allowWrite.includes("/"), false);
    assert.ok(denyRead.length > 0);
    assert.deepEqual(denyWrite.slice(0, denyRead.length), denyRead);
    assert.deepEqual(parsed.sandbox?.network?.allowedDomains, ["github.com", "api.github.com"]);
    assert.equal(parsed.permissions?.blockReadsOutsideWorkingDirectories, true);
  } finally {
    sandboxed.cleanup();
  }

  const external = claude.prepareInvocation({
    invocation: makeInvocation({ tools: ["read", "shell"], sandbox: isolatedSandbox("external") }),
    promptText: "Inspect workspace externally.",
  });
  try {
    const parsed = readSettings(external.args);
    assert.equal(parsed.sandbox, undefined);
    assert.equal(external.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "1");
    assert.equal(parsed.permissions?.blockReadsOutsideWorkingDirectories, undefined);
  } finally {
    external.cleanup();
  }

  const withoutShell = claude.prepareInvocation({
    invocation: makeInvocation({ sandbox: isolatedSandbox("bwrap") }),
    promptText: "Review.",
  });
  try {
    const parsed = readSettings(withoutShell.args);
    assert.equal(parsed.permissions?.blockReadsOutsideWorkingDirectories, true);
    assert.equal(parsed.permissions?.disableBypassPermissionsMode, "disable");
  } finally {
    withoutShell.cleanup();
  }
});

test("a sandboxed Claude run hides the model credential from shell commands and MCP servers", () => {
  const base = makeInvocation({ sandbox: isolatedSandbox("bwrap") });
  const prepared = HARNESS_DRIVERS["claude-code"].prepareInvocation({
    invocation: {
      ...base,
      credential: {
        ...base.credential,
        envVar: "MODEL_LOGIN",
        value: "s",
        extraEnv: { AUX_SECRET: "a" },
      },
    },
    promptText: "Review.",
    mcpServers: [
      {
        name: "github",
        transport: "stdio",
        command: "node",
        args: ["mcp.js"],
        envSecretRefs: ["GH_TOKEN"],
      },
    ],
    mcpSecrets: { GH_TOKEN: "own-secret" },
  });
  try {
    const readArg = (flag: string) => {
      const args = prepared.args ?? [];
      return JSON.parse(fs.readFileSync(args[args.indexOf(flag) + 1] ?? "", "utf8"));
    };
    assert.equal(prepared.env.MODEL_LOGIN, "s", "Claude Code itself needs the credential");
    const denied = readArg("--settings").sandbox.credentials.envVars;
    const { env } = readArg("--mcp-config").mcpServers.github;
    assert.equal(env.npm_config_yes, "true");
    for (const name of ["MODEL_LOGIN", "AUX_SECRET", ...STRIPPED_PROVIDER_ENV_KEYS]) {
      assert.ok(
        denied.some((entry: unknown) => isDeepStrictEqual(entry, { name, mode: "deny" })),
        name,
      );
      assert.equal(env[name], "", name);
    }
    assert.equal(env.GH_TOKEN, "own-secret");
  } finally {
    prepared.cleanup();
  }
});

test("Claude appends one cd warning only for a shell with outside reads blocked", () => {
  const flag = "--append-system-prompt";
  for (const [toolProfile, blockOutsideReads, expected] of [
    ["readonly-inspect", true, 0],
    ["workspace-edit", false, 0],
    ["workspace-edit", true, 1],
  ] as const) {
    const prepared = HARNESS_DRIVERS["claude-code"].prepareInvocation({
      invocation: makeInvocation({
        toolProfile,
        allowedTools: [],
        blockOutsideReads,
        sandbox: isolatedSandbox("bwrap"),
      }),
      allowedEffects: ["branch-push"],
      promptText: "Inspect the repository.",
    });
    try {
      const args = prepared.args ?? [];
      assert.equal(args.filter((arg) => arg === flag).length, expected);
      assert.doesNotMatch(prepared.stdinText, /\bcd\b/u);
      if (expected) {
        const hint = args[args.indexOf(flag) + 1] ?? "";
        assert.match(hint, /already in the repository root/iu);
        assert.match(hint, /\bcd\b.*refused/iu);
        assert.match(hint, /pass paths as arguments/iu);
      }
    } finally {
      prepared.cleanup();
    }
  }
});

test("claude-code driver exposes sandbox readOnlyPaths via allowRead, denyWrite, and --add-dir while refusing secret root overlaps", () => {
  const claude = HARNESS_DRIVERS["claude-code"];
  const toolsDir = fs.mkdtempSync(path.join(os.tmpdir(), "check-tools-ro-"));
  const fakeRunnerRoot = fs.mkdtempSync(path.join(os.tmpdir(), "runner-root-ro-"));
  try {
    const prepared = claude.prepareInvocation({
      invocation: makeInvocation({
        blockOutsideReads: true,
        sandbox: { ...isolatedSandbox("bwrap"), readOnlyPaths: [toolsDir] },
      }),
      promptText: "Run check tool.",
      runnerInstallRoot: fakeRunnerRoot,
    });
    try {
      const args = prepared.args ?? [];
      const settingsIdx = args.indexOf("--settings");
      const settings = JSON.parse(fs.readFileSync(args[settingsIdx + 1] ?? "", "utf8"));
      const realToolsDir = fs.realpathSync(toolsDir);
      assert.deepEqual(settings.sandbox?.filesystem?.allowRead, [realToolsDir]);
      assert.ok(settings.sandbox?.filesystem?.denyWrite.includes(realToolsDir));
      assert.ok(settings.permissions?.deny?.includes(`Edit(/${realToolsDir}/**)`));
      assert.ok(settings.permissions?.deny?.includes(`Write(/${realToolsDir}/**)`));
      assert.equal(settings.permissions?.blockReadsOutsideWorkingDirectories, true);
      const addDirIdx = args.indexOf("--add-dir");
      assert.ok(addDirIdx >= 0);
      assert.equal(args[addDirIdx + 1], realToolsDir);
    } finally {
      prepared.cleanup();
    }

    for (const forbiddenPath of [fakeRunnerRoot, "/"]) {
      assert.throws(
        () =>
          claude.prepareInvocation({
            invocation: makeInvocation({
              blockOutsideReads: true,
              sandbox: { ...isolatedSandbox("bwrap"), readOnlyPaths: [forbiddenPath] },
            }),
            promptText: "Attempt overlap.",
            runnerInstallRoot: fakeRunnerRoot,
          }),
        /READ_ONLY_PATH_OVERLAPS_SECRET_ROOT|refuses readOnlyPath/u,
      );
    }

    const runnerWorkToolsDir = path.join(fakeRunnerRoot, "_work", "_temp", "ci-workflows");
    fs.mkdirSync(runnerWorkToolsDir, { recursive: true });
    const underRunnerWork = claude.prepareInvocation({
      invocation: makeInvocation({
        blockOutsideReads: true,
        sandbox: { ...isolatedSandbox("bwrap"), readOnlyPaths: [runnerWorkToolsDir] },
      }),
      promptText: "Verify self-hosted runner _work/_temp tools dir is allowed.",
      runnerInstallRoot: fakeRunnerRoot,
    });
    try {
      const args = underRunnerWork.args ?? [];
      const settingsIdx = args.indexOf("--settings");
      const settings = JSON.parse(fs.readFileSync(args[settingsIdx + 1] ?? "", "utf8"));
      const realWorkTools = fs.realpathSync(runnerWorkToolsDir);
      assert.deepEqual(settings.sandbox?.filesystem?.allowRead, [realWorkTools]);
      assert.ok(settings.sandbox?.filesystem?.denyWrite.includes(realWorkTools));
    } finally {
      underRunnerWork.cleanup();
    }
  } finally {
    fs.rmSync(toolsDir, { recursive: true, force: true });
    fs.rmSync(fakeRunnerRoot, { recursive: true, force: true });
  }
});

test("claude-code gives only an agent with a sandboxed shell the standards checkout, to read and not to write", () => {
  const standardsDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "standards-ro-")));
  const shared = path.join(standardsDir, SHARED_SETTINGS_FILE);
  fs.mkdirSync(path.dirname(shared), { recursive: true });
  fs.writeFileSync(shared, JSON.stringify({ permissions: { deny: ["Agent(web-fetch)"] } }));
  const prepare = (overrides: Partial<AgentInvocation>) => {
    const prepared = HARNESS_DRIVERS["claude-code"].prepareInvocation({
      invocation: makeInvocation({ sandbox: isolatedSandbox("bwrap"), ...overrides }),
      promptText: "Run the checks.",
    });
    try {
      const args = prepared.args ?? [];
      const text = fs.readFileSync(args[args.indexOf("--settings") + 1] ?? "", "utf8");
      const harnessRoot = path.dirname(prepared.isolatedHomeDir);
      return {
        settings: JSON.parse(text.replaceAll(harnessRoot, "/harness")),
        addedDirs: args.filter((_, at) => args[at - 1] === "--add-dir"),
        environment: prepared.env,
      };
    } finally {
      prepared.cleanup();
    }
  };
  const shell = { tools: ["read", "shell"], allowedTools: ["read", "shell"] };
  try {
    for (const blockOutsideReads of [true, false]) {
      const before = prepare({ ...shell, blockOutsideReads });
      const after = prepare({ ...shell, blockOutsideReads, standardsDir });
      assert.equal(before.environment.STANDARDS_DIR, undefined);
      assert.equal(after.environment.STANDARDS_DIR, standardsDir);
      assert.equal(
        after.environment.GH_PREFLIGHT_PROVIDERS,
        path.join(standardsDir, "components/preflight-providers/manifest.json"),
      );
      assert.deepEqual(after.addedDirs, blockOutsideReads ? [standardsDir] : []);
      const { filesystem } = before.settings.sandbox;
      assert.deepEqual(after.settings, {
        ...before.settings,
        sandbox: {
          ...before.settings.sandbox,
          filesystem: {
            ...filesystem,
            denyWrite: [...filesystem.denyWrite, standardsDir],
            allowRead: [standardsDir],
          },
        },
        permissions: {
          ...before.settings.permissions,
          deny: [
            ...before.settings.permissions.deny,
            `Edit(/${standardsDir}/**)`,
            `Write(/${standardsDir}/**)`,
          ],
        },
      });
    }
    for (const withoutSandboxedShell of [
      { blockOutsideReads: true },
      { ...shell, sandbox: isolatedSandbox("external") },
    ]) {
      const before = prepare(withoutSandboxedShell);
      const after = prepare({ ...withoutSandboxedShell, standardsDir });
      assert.equal(after.environment.STANDARDS_DIR, undefined);
      assert.deepEqual(after.addedDirs, []);
      assert.deepEqual(after.settings, before.settings);
    }
  } finally {
    fs.rmSync(standardsDir, { recursive: true, force: true });
  }
});

test("claude-code strips unsupported top-level if/then/else keywords from --json-schema while keeping schema body", () => {
  const driver = HARNESS_DRIVERS["claude-code"];
  const specSchemaPath = path.resolve(
    import.meta.dirname,
    "../../capabilities/pull-request-review/spec-verify.schema.json",
  );
  const schema = JSON.parse(fs.readFileSync(specSchemaPath, "utf8")) as Record<string, unknown>;
  assert.equal("if" in schema, true, "fixture schema has top-level if");
  const prepared = driver.prepareInvocation({
    invocation: makeInvocation({ stage: "spec-verify" }),
    promptText: "Verify spec.",
    jsonSchema: schema,
  });
  try {
    const args = prepared.args ?? [];
    const idx = args.indexOf("--json-schema");
    assert.ok(idx >= 0);
    const serialized = JSON.parse(args[idx + 1] ?? "{}") as Record<string, unknown>;
    assert.equal(serialized.type, "object");
    assert.ok(Array.isArray(serialized.required));
    assert.equal("if" in serialized, false);
    assert.equal("then" in serialized, false);
    assert.equal("else" in serialized, false);
    assert.equal("if" in schema, true, "caller schema is never mutated");
  } finally {
    prepared.cleanup();
  }
});

test("readonly-verify profile permits sandboxed shell on read-only capabilities while denying edits and writes", () => {
  assert.ok(TOOL_PROFILES.includes("readonly-verify"));
  assert.deepEqual(TOOL_PROFILE_PERMISSIONS["readonly-verify"].allow, [
    "read",
    "search",
    "web",
    "shell",
  ]);
  assert.deepEqual(TOOL_PROFILE_PERMISSIONS["readonly-verify"].deny, ["edit", "write"]);

  const claude = HARNESS_DRIVERS["claude-code"];
  const prepared = claude.prepareInvocation({
    invocation: makeInvocation({
      allowedTools: [],
      disallowedTools: [],
      toolProfile: "readonly-verify",
      permissionMode: "auto",
      blockOutsideReads: true,
      sandbox: isolatedSandbox("bwrap"),
    }),
    allowedEffects: ["read-only"],
    promptText: "Run verification checks and report.",
  });
  try {
    const args = prepared.args ?? [];
    assert.equal(args[args.indexOf("--tools") + 1], "Read,Grep,Glob,WebFetch,WebSearch,Bash");
    assert.equal(args[args.indexOf("--allowedTools") + 1], "Read,Grep,Glob");
    assert.equal(args[args.indexOf("--disallowedTools") + 1], "Edit,MultiEdit,Write");
    const settings = JSON.parse(
      fs.readFileSync(args[args.indexOf("--settings") + 1] ?? "", "utf8"),
    );
    assert.equal(settings.sandbox?.enabled, true);
    assert.equal(settings.sandbox?.allowUnsandboxedCommands, false);
    assert.equal(settings.permissions?.blockReadsOutsideWorkingDirectories, true);
  } finally {
    prepared.cleanup();
  }

  const codex = HARNESS_DRIVERS.codex;
  const codexPrepared = codex.prepareInvocation({
    invocation: makeInvocation({
      model: TEST_MODELS.codex,
      allowedTools: [],
      disallowedTools: [],
      toolProfile: "readonly-verify",
      permissionMode: "dontAsk",
      sandbox: isolatedSandbox("bwrap"),
    }),
    allowedEffects: ["read-only"],
    promptText: "Run verification checks in read-only sandbox.",
  });
  try {
    const config = fs.readFileSync(path.join(codexPrepared.env.CODEX_HOME ?? "", "config.toml"));
    assert.match(config.toString(), /^extends = ":read-only"$/mu);
  } finally {
    codexPrepared.cleanup();
  }

  const gemini = HARNESS_DRIVERS.gemini;
  assert.throws(
    () =>
      gemini.prepareInvocation({
        invocation: makeInvocation({
          model: TEST_MODELS.gemini,
          allowedTools: [],
          disallowedTools: [],
          toolProfile: "readonly-verify",
          permissionMode: "dontAsk",
          sandbox: isolatedSandbox("bwrap"),
        }),
        allowedEffects: ["read-only"],
        promptText: "Gemini must refuse readonly-verify fail-closed.",
      }),
    /HARNESS_CAPABILITY_UNSUPPORTED|readonly-verify/u,
  );
});
