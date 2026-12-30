import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";
import { MODEL_BY_LEVEL } from "./commands/shared.ts";
import { makeTemporaryDirectory } from "./test-helpers.ts";

function modelReader(stage: string) {
  const dir = makeTemporaryDirectory("review-level-floor-");
  return async (config: object) => {
    writeFileSync(
      path.join(dir, "automation.json"),
      JSON.stringify({ schemaVersion: 1, ...config }),
    );
    const { outputs } = await executeCommandAsync({
      command: "resolve-config",
      workspaceDir: dir,
      stage,
    });
    return outputs.model;
  };
}

function atLevel(stage: string, capabilityTier: string) {
  return {
    execution: { stages: { [stage]: { profile: { capabilityTier } } } },
  };
}

for (const stage of ["code-review", "security-review", "spec-verify"]) {
  test(`${stage} keeps its default model in a repository that sets a lower level`, async () => {
    const modelOf = modelReader(stage);
    assert.equal(await modelOf({}), MODEL_BY_LEVEL.frontier);
    for (const level of ["fast", "balanced", "strong"]) {
      assert.equal(await modelOf(atLevel(stage, level)), MODEL_BY_LEVEL.frontier);
    }
  });
}

test("a stage runs on the model that levels.json names for its level", async () => {
  const modelOf = modelReader("pull-request-unblocking");
  for (const level of ["balanced", "strong", "frontier"] as const) {
    assert.equal(await modelOf(atLevel("pull-request-unblocking", level)), MODEL_BY_LEVEL[level]);
  }
});

test("no level names a model version", () => {
  for (const level of ["fast", "balanced", "strong", "frontier"] as const) {
    assert.match(MODEL_BY_LEVEL[level], /^[a-z]+$/u, level);
  }
});

test("a stage runs on the model that the repository names", async () => {
  const modelOf = modelReader("code-review");
  assert.equal(
    await modelOf({
      execution: { stages: { "code-review": { model: "named" } } },
    }),
    "named",
  );
});
