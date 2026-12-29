import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { type AgentInvocation, SecurityGuardError } from "#shared/kernel/index.ts";

import { makeInvocation } from "./harnesses.fixture.ts";
import { HARNESS_DRIVERS } from "./index.ts";
import { TEST_MODELS } from "./invocation-models.fixture.ts";

const WEB_TOOLS = ["WebFetch", "WebSearch"];

function prepareClaude(overrides: Partial<AgentInvocation>) {
  const prepared = HARNESS_DRIVERS["claude-code"].prepareInvocation({
    invocation: makeInvocation({ allowedTools: [], ...overrides }),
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

test("a research agent loads only read, search and web tools, whatever the caller's permission mode", () => {
  const run = prepareClaude({ toolProfile: "readonly-research", permissionMode: "acceptEdits" });
  assert.deepEqual(run.loaded.toSorted(), ["Glob", "Grep", "Read", ...WEB_TOOLS]);
  for (const tool of ["Bash", "Edit", "MultiEdit", "Write"]) assert.ok(run.denied.includes(tool));
  assert.equal(run.settings.permissions.blockReadsOutsideWorkingDirectories, true);
  assert.equal(run.env.CLAUDE_CODE_DISABLE_ARTIFACT, "1");
});

test("auto mode checks each web request of a research agent", () => {
  const run = prepareClaude({ toolProfile: "readonly-research", permissionMode: "dontAsk" });
  assert.equal(run.settings.permissions.defaultMode, "auto");
  assert.equal(run.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "0", "the scrub turns auto mode off");
  assert.deepEqual(
    run.allowed.filter((tool) => WEB_TOOLS.includes(tool)),
    [],
    "an allowed tool skips the check",
  );
});

test("a research agent opens pages itself, and never on the runner's network", () => {
  const { deny } = prepareClaude({ toolProfile: "readonly-research" }).settings.permissions;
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
    "172.*.*.*",
    "192.168.*.*",
  ];
  assert.deepEqual(
    new Set(deny.filter((rule: string) => /^(?:Agent|WebFetch)\b/u.test(rule))),
    new Set(["Agent(web-fetch)", ...hosts.map((host) => `WebFetch(domain:${host})`)]),
  );
});

test("every other profile keeps the credential scrub and gets no web tool", () => {
  for (const toolProfile of ["readonly-inspect", "readonly-verify"] as const) {
    const run = prepareClaude({ toolProfile, permissionMode: "dontAsk" });
    assert.equal(run.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "1");
    assert.equal(run.settings.permissions.defaultMode, "dontAsk");
    assert.ok(WEB_TOOLS.every((tool) => run.denied.includes(tool) && !run.loaded.includes(tool)));
  }
});

test("claude-code driver refuses web tools outside the research profile, and tool lists inside it", () => {
  for (const overrides of [
    { tools: ["Read", "WebFetch"], allowedTools: ["Read"] },
    { tools: ["web"] },
    { allowedTools: ["WebSearch"] },
    { allowedTools: ["WebFetch(domain:example.com)"] },
    { toolProfile: "readonly-verify" as const, allowedTools: ["WebSearch"] },
  ]) {
    assert.throws(() => prepareClaude(overrides), refusedWith("WEB_TOOLS_NEED_RESEARCH_PROFILE"));
  }
  assert.throws(
    () => prepareClaude({ toolProfile: "readonly-research", tools: ["Read", "Bash"] }),
    refusedWith("RESEARCH_PROFILE_WITH_TOOL_LISTS"),
  );
});

test("drivers without auto mode refuse the research profile", () => {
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
