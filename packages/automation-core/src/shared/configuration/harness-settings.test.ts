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

test("subagents are off until a repository sets their limit", () => {
  assert.deepEqual(loadConfig(VERSION_1).execution.harnessSettings, {});
  const config = withSettings({ "claude-code": { maxSubagents: 5 } });
  assert.equal(validate(config), true);
  assert.equal(loadConfig(config).execution.harnessSettings["claude-code"]?.maxSubagents, 5);
});

test("the schema and the loader both reject a limit outside 1 to 256", () => {
  for (const maxSubagents of [0, 257, 1.5, "5", true]) {
    const config = withSettings({ "claude-code": { maxSubagents } });
    assert.equal(validate(config), false, String(maxSubagents));
    assert.deepEqual(rejectedPaths(config), ["execution.harnessSettings.claude-code.maxSubagents"]);
  }
});

test("the schema and the loader both reject the setting for a harness without subagents", () => {
  for (const harness of ["codex", "gemini"]) {
    const config = withSettings({ [harness]: { maxSubagents: 5 } });
    assert.equal(validate(config), false, harness);
    assert.deepEqual(rejectedPaths(config), [`execution.harnessSettings.${harness}`]);
    assert.match(
      messagesFor(config).join(),
      new RegExp(`^The harness "${harness}" has no settings, because only claude-code`, "u"),
    );
  }
  assert.match(messagesFor(withSettings({ claude: {} })).join(), /^Unknown harness "claude"/u);
});
