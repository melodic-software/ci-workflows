import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { loadConfig } from "#automation-core/config";

import { chooseCredential, limitToAllowed } from "./prepare.ts";

const SHA = "a".repeat(40);
const STAGE = {
  enabled: true,
  harness: "claude-code",
  model: "opus",
  effort: "high",
  maxTurns: 40,
  timeoutMinutes: 20,
};
const settings = (json: object) =>
  loadConfig({
    jsonText: JSON.stringify({ schemaVersion: 1, ...json }),
    sourcePath: "automation.json",
  });

function prepare(env: Record<string, string>, config: object = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "build-investigation-input-"));
  try {
    const file = (name: string) => path.join(directory, name);
    writeFileSync(file("output"), "");
    writeFileSync(
      file("context.json"),
      JSON.stringify({ title: "T", body: "It fails.", labels: ["bug"], issue_type: "" }),
    );
    const { status, stderr } = spawnSync(
      process.execPath,
      [path.join(import.meta.dirname, "prepare.ts")],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          TRIGGER_REASON: "ok",
          GITHUB_REPOSITORY: "owner/caller",
          GITHUB_SHA: SHA,
          STAGE_JSON: JSON.stringify(STAGE),
          IS_PUBLIC: "true",
          CONFIG_JSON: JSON.stringify(settings(config)),
          CONTEXT_FILE: file("context.json"),
          INPUT_DIR: file("input"),
          GITHUB_OUTPUT: file("output"),
          ...env,
        },
      },
    );
    assert.equal(status, 0, stderr);
    const read = (name: string) => JSON.parse(readFileSync(path.join(file("input"), name), "utf8"));
    const isWritten = existsSync(file("input"));
    return {
      output: readFileSync(file("output"), "utf8"),
      input: isWritten ? read("input.json") : undefined,
      schema: isWritten ? read("result.schema.json") : undefined,
      activities: isWritten ? readdirSync(path.join(file("input"), "activities")) : [],
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the agent gets the allowed activities, sources and limits, and has to answer each question", () => {
  const { output, input, schema, activities } = prepare(
    {},
    { investigation: { activities: ["codebase-exploration", "diagnosis"], sources: [] } },
  );
  assert.match(output, /^start=true$/mu);
  assert.deepEqual(activities, ["codebase-exploration.md", "diagnosis.md"]);
  assert.deepEqual(input.sources, []);
  assert.deepEqual(input.limits, { turns: 40, minutes: 20 });
  assert.equal(input.commit, SHA);
  assert.deepEqual(schema.required, Object.keys(input.questions));
});

const REFUSED: readonly [string, Record<string, string>, object, RegExp][] = [
  ["an untrusted person", { TRIGGER_REASON: "untrusted-actor" }, {}, /untrusted-actor/u],
  [
    "the switched-off stage",
    { STAGE_JSON: JSON.stringify({ ...STAGE, enabled: false }) },
    {},
    /switch investigations off/u,
  ],
  [
    "the settings with investigations off",
    {},
    { investigation: { enabled: false } },
    /switch investigations off/u,
  ],
  [
    "a harness without an adapter",
    { STAGE_JSON: JSON.stringify({ ...STAGE, harness: "codex" }) },
    {},
    /harness `codex`/u,
  ],
  ["no allowed activity", {}, { investigation: { activities: [] } }, /switch investigations off/u],
  ["a branch instead of a commit", { OTHER_COMMIT: "main" }, {}, /full SHA/u],
  ["another repository without a commit", { OTHER_REPOSITORY: "owner/other" }, {}, /full SHA/u],
];
for (const [name, env, config, reason] of REFUSED) {
  test(`${name} does not start the agent, and the reason is given`, () => {
    const { output, input } = prepare(env, config);
    assert.match(output, /^start=false$/mu);
    assert.match(output, reason);
    assert.equal(input, undefined);
  });
}

test("the web is open only for research in a public repository", () => {
  const both = { activities: ["research", "diagnosis"], sources: ["web"] } as const;
  const closed = { activities: ["diagnosis"], sources: [] };
  const limit = (other: object, isPublic: boolean) =>
    limitToAllowed(settings({ investigation: { ...both, ...other } }).investigation, isPublic);
  assert.deepEqual(limit({}, true), both);
  assert.deepEqual(limit({}, false), closed);
  assert.deepEqual(limit({ sources: [] }, true), closed);
  assert.deepEqual(limit({ activities: ["diagnosis"] }, true), closed);
});

test("the paid key needs the setting of the repository and the switch of the organization", () => {
  const paid = settings({ secrets: { credentialModes: { anthropic: "metered-api-key" } } });
  assert.equal(chooseCredential(settings({}), true), "subscription");
  assert.equal(chooseCredential(paid, false), "subscription");
  assert.equal(chooseCredential(paid, true), "api-key");
});
