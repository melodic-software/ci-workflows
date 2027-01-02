import assert from "node:assert/strict";
import test from "node:test";

import {
  messagesFor,
  rejectedPaths,
  VERSION_1,
  validate,
} from "#shared/runtime/schema-agreement.fixture.ts";

import { loadConfig } from "./index.ts";

const withSettings = (harnessSettings: unknown) => ({
  ...VERSION_1,
  execution: { harnessSettings },
});

const SETTINGS_PATH = "execution.harnessSettings.claude-code";
const SUBAGENTS = "CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS";
const WORKFLOW_AGENTS = "CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS";

test("subagents are on until a repository turns them off, and its values are kept as written", () => {
  assert.deepEqual(loadConfig(VERSION_1).execution.harnessSettings, { "claude-code": {} });
  const off = withSettings({});
  assert.equal(validate(off), true);
  assert.deepEqual(loadConfig(off).execution.harnessSettings, {});
  for (const settings of [
    {},
    { env: {} },
    { env: { [SUBAGENTS]: "1", [WORKFLOW_AGENTS]: "1" }, workflowSizeGuideline: "small" },
    { env: { [SUBAGENTS]: "1000", [WORKFLOW_AGENTS]: "256" }, workflowSizeGuideline: "medium" },
    { workflowSizeGuideline: "large" },
    { workflowSizeGuideline: "unrestricted" },
  ]) {
    const config = withSettings({ "claude-code": settings });
    assert.equal(validate(config), true, JSON.stringify(settings));
    assert.deepEqual(loadConfig(config).execution.harnessSettings, { "claude-code": settings });
  }
});

test("the schema and the loader both reject a value that Claude Code would ignore", () => {
  const wrong = ["0", "", "012", "1.5", "+5", "5 ", "1e2", 5, true, null];
  for (const [settings, key] of [
    ...wrong.map((value) => [{ env: { [SUBAGENTS]: value } }, `env.${SUBAGENTS}`] as const),
    ...[...wrong, "257", "1000"].map(
      (value) => [{ env: { [WORKFLOW_AGENTS]: value } }, `env.${WORKFLOW_AGENTS}`] as const,
    ),
    ...["Small", "", 5, null].map(
      (value) => [{ workflowSizeGuideline: value }, "workflowSizeGuideline"] as const,
    ),
    [{ env: "12" }, "env"] as const,
  ]) {
    const config = withSettings({ "claude-code": settings });
    assert.equal(validate(config), false, JSON.stringify(settings));
    assert.deepEqual(rejectedPaths(config), [`${SETTINGS_PATH}.${key}`]);
  }
});

test("the schema and the loader both refuse every other key of Claude Code's settings", () => {
  for (const [settings, key, name] of [
    [{ permissions: { defaultMode: "auto" } }, "permissions", "permissions"],
    [{ sandbox: { enabled: false } }, "sandbox", "sandbox"],
    [{ hooks: {} }, "hooks", "hooks"],
    [{ ultracode: true }, "ultracode", "ultracode"],
    [{ env: { ANTHROPIC_BASE_URL: "https://x" } }, "env.ANTHROPIC_BASE_URL", "ANTHROPIC_BASE_URL"],
    [{ env: { PATH: "/x" } }, "env.PATH", "PATH"],
  ] as const) {
    const config = withSettings({ "claude-code": settings });
    assert.equal(validate(config), false, key);
    assert.deepEqual(rejectedPaths(config), [`${SETTINGS_PATH}.${key}`]);
    assert.match(
      messagesFor(config).join(),
      new RegExp(
        `^The Claude Code setting "${name}" is refused, because a repository may set only workflowSizeGuideline and, in env, ${SUBAGENTS} and ${WORKFLOW_AGENTS}\\. Fix: delete it`,
        "u",
      ),
    );
  }
});

test("the schema and the loader both reject the setting for a harness without subagents", () => {
  for (const harness of ["codex", "gemini"]) {
    const config = withSettings({ [harness]: {} });
    assert.equal(validate(config), false, harness);
    assert.deepEqual(rejectedPaths(config), [`execution.harnessSettings.${harness}`]);
    assert.match(
      messagesFor(config).join(),
      new RegExp(`^The harness "${harness}" has no settings, because only claude-code`, "u"),
    );
  }
  assert.match(messagesFor(withSettings({ claude: {} })).join(), /^Unknown harness "claude"/u);
});
