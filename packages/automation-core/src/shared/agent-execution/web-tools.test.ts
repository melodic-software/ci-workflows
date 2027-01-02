import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { type AgentInvocation, SecurityGuardError, TOOL_PROFILES } from "#shared/kernel/index.ts";

import { isolatedSandbox, makeInvocation } from "./harnesses.fixture.ts";
import { HARNESS_DRIVERS } from "./index.ts";
import { TEST_MODELS } from "./invocation-models.fixture.ts";

const WEB_TOOLS = ["WebFetch", "WebSearch"];

function prepareClaude(overrides: Partial<AgentInvocation>) {
  const prepared = HARNESS_DRIVERS["claude-code"].prepareInvocation({
    invocation: makeInvocation({ allowedTools: [], ...overrides }),
    allowedEffects: overrides.toolProfile === "workspace-edit" ? ["branch-push"] : ["read-only"],
    promptText: "Research.",
  });
  try {
    const args = prepared.args ?? [];
    const listAfter = (flag: string) => (args[args.indexOf(flag) + 1] ?? "").split(",");
    return {
      loaded: listAfter("--tools"),
      allowed: listAfter("--allowedTools"),
      denied: listAfter("--disallowedTools"),
      settings: JSON.parse(fs.readFileSync(args[args.indexOf("--settings") + 1] ?? "", "utf8")),
      env: prepared.env,
    };
  } finally {
    prepared.cleanup();
  }
}

const refusedWith = (code: string) => (error: unknown) =>
  error instanceof SecurityGuardError && error.code === code;

const inSandbox = { sandbox: isolatedSandbox("bwrap") };

test("every profile loads the web tools, and auto mode checks each request", () => {
  for (const toolProfile of TOOL_PROFILES) {
    const run = prepareClaude({ ...inSandbox, toolProfile });
    for (const tool of WEB_TOOLS) {
      assert.ok(run.loaded.includes(tool), `${toolProfile} ${tool}`);
      assert.equal(run.allowed.includes(tool), false, "an allowed tool skips the check");
      assert.equal(run.denied.includes(tool), false);
    }
    assert.equal(run.settings.permissions.defaultMode, "auto");
    assert.equal(run.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "0", "the scrub turns auto mode off");
    assert.equal(run.env.CLAUDE_CODE_DISABLE_ARTIFACT, "1");
  }
});

test("no shell rule reaches the allowed tools while the shell reaches every host", () => {
  const shell = { tools: ["Read", "Bash"], allowedTools: ["Read", "Bash", "Bash(curl *)"] };
  const open = prepareClaude({ ...inSandbox, ...shell, permissionMode: "auto" });
  assert.deepEqual(open.settings.sandbox.network, { allowedDomains: ["*"] });
  assert.deepEqual(open.allowed, ["Read"]);
  const limited = prepareClaude({ ...inSandbox, ...shell, permissionMode: "dontAsk" });
  assert.deepEqual(limited.allowed, shell.allowedTools);
});

test("a research agent loads only read, search and web tools", () => {
  const run = prepareClaude({ toolProfile: "readonly-research" });
  assert.deepEqual(run.loaded.toSorted(), ["Glob", "Grep", "Read", ...WEB_TOOLS]);
  for (const tool of ["Bash", "Edit", "MultiEdit", "Write"]) assert.ok(run.denied.includes(tool));
  assert.equal(run.settings.permissions.blockReadsOutsideWorkingDirectories, true);
});

test("an agent opens pages itself, and the settings deny its fetches local and private hosts", () => {
  const { permissions, sandbox } = prepareClaude({
    ...inSandbox,
    toolProfile: "workspace-edit",
  }).settings;
  const hosts = [
    "localhost",
    "*.localhost",
    "*.internal",
    "*.local",
    "0.*.*.*",
    "10.*.*.*",
    "100.*.*.*",
    "127.*.*.*",
    "168.63.129.16",
    "169.254.*.*",
    "169.254.169.254",
    "172.*.*.*",
    "192.168.*.*",
  ];
  assert.deepEqual(
    new Set(permissions.deny.filter((rule: string) => /^(?:Agent\(web|WebFetch)/u.test(rule))),
    new Set(["Agent(web-fetch)", ...hosts.map((host) => `WebFetch(domain:${host})`)]),
  );
  assert.deepEqual(sandbox.network, { allowedDomains: ["*"] });
});

test("claude-code driver refuses web tools that auto mode would not check, and tool lists for research", () => {
  const web = { ...inSandbox, tools: ["read", "web"], allowedTools: ["read"] };
  prepareClaude(web);
  for (const overrides of [
    { ...web, permissionMode: "dontAsk" },
    { ...web, allowedTools: ["read", "WebSearch"] },
    { ...web, allowedTools: ["WebFetch(domain:example.com)"] },
    { toolProfile: "workspace-edit" as const, sandbox: isolatedSandbox("external") },
    { tools: ["PowerShell", "web"], sandbox: isolatedSandbox("external") },
    { tools: ["Bash(git *)", "web"], sandbox: isolatedSandbox("external") },
  ]) {
    assert.throws(() => prepareClaude(overrides), refusedWith("WEB_TOOLS_NEED_AUTO_MODE"));
  }
  for (const tool of WEB_TOOLS) {
    assert.throws(
      () => prepareClaude({ ...inSandbox, tools: ["Read"], allowedTools: ["Read", tool] }),
      refusedWith("ALLOWED_TOOL_NOT_LOADED"),
    );
  }
  assert.throws(
    () => prepareClaude({ toolProfile: "readonly-research", tools: ["Read", "Bash"] }),
    refusedWith("RESEARCH_PROFILE_WITH_TOOL_LISTS"),
  );
});

test("drivers that cannot show an opened page refuse the research profile", () => {
  for (const [harness, model] of [
    ["codex", TEST_MODELS.codex],
    ["gemini", TEST_MODELS.gemini],
  ] as const) {
    assert.throws(
      () =>
        HARNESS_DRIVERS[harness].prepareInvocation({
          invocation: makeInvocation({ allowedTools: [], model, toolProfile: "readonly-research" }),
          promptText: "Research.",
        }),
      (error: unknown) =>
        refusedWith("HARNESS_CAPABILITY_UNSUPPORTED")(error) &&
        /readonly-research/u.test((error as Error).message),
      harness,
    );
  }
});
