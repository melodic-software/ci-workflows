import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { compareCodeUnits } from "#shared/kernel/index.ts";
import {
  compileAutomationSchema,
  findRepoRoot,
} from "#shared/runtime/automation-schema.fixture.ts";

import { DEFAULT_STAGE_ROUTING, parseAutomationConfig } from "./index.ts";
import { ACCEPTED_STAGE_NAMES } from "./stage-normalization.ts";

const validate = compileAutomationSchema();

const STAGE_MAPS = [
  {
    at: "stages",
    withStages: (stages: object) => ({ schemaVersion: 1, stages }),
  },
  ...["stages", "stageOverrides"].map((key) => ({
    at: `execution.${key}`,
    withStages: (stages: object) => ({
      schemaVersion: 1,
      execution: { [key]: stages },
    }),
  })),
];

const STAGES_IN_USE = [
  "ad-hoc",
  "architecture-scanning",
  "checks",
  "code-review",
  "code-simplification",
  "code-tidying",
  "exploration",
  "merge",
  "merge-risk",
  "mutation-testing",
  "pull-request-merging",
  "pull-request-unblocking",
  "research",
  "security-review",
  "spec-verify",
  "telemetry-analysis",
  "work-admission",
  "work-implementation",
  "work-triage",
];

const enabled = (names: readonly string[]) =>
  Object.fromEntries(names.map((name) => [name, { enabled: true }]));

for (const { at, withStages } of STAGE_MAPS) {
  test(`${at} rejects an unknown stage and names the closest one`, () => {
    const outcome = parseAutomationConfig(
      withStages({ "code-reviews": { enabled: false, mode: "x" } }),
    );
    assert.ok(!outcome.ok);
    assert.deepEqual(outcome.rejections, [
      {
        path: `${at}.code-reviews`,
        message:
          'Unknown stage "code-reviews" (closest accepted name: "code-review"). Fix: spell it as schemas/v1/automation.schema.json in melodic-software/ci-workflows does, or delete it. Not a fix: moving it elsewhere in the file',
        code: "unknown-property",
      },
    ]);
  });

  test(`${at} accepts every stage in use and every name the code reads`, () => {
    const names = [...STAGES_IN_USE, ...Object.keys(DEFAULT_STAGE_ROUTING)];
    const outcome = parseAutomationConfig(withStages(enabled(names)));
    assert.deepEqual(outcome.ok ? [] : outcome.rejections, []);
  });

  test(`the schema marks an unknown stage under ${at}`, () => {
    assert.equal(
      validate(withStages(enabled(STAGES_IN_USE))),
      true,
      JSON.stringify(validate.errors),
    );
    assert.equal(validate(withStages(enabled(["code-reviews"]))), false);
  });
}

const hintFor = (name: string) => {
  const outcome = parseAutomationConfig({
    schemaVersion: 1,
    stages: enabled([name]),
  });
  assert.ok(!outcome.ok);
  const [rejection] = outcome.rejections;
  return /^Unknown stage "[^"]+" \((.+)\)\. Fix: /u.exec(rejection?.message ?? "")?.[1];
};

for (const [name, closest] of [
  ["merge_risk", "merge-risk"],
  ["mergeRisks", "merge-risk"],
  ["pull-request-unblock", "pull-request-unblocking"],
]) {
  test(`the unknown stage ${name} is close to ${closest}`, () => {
    assert.equal(hintFor(String(name)), `closest accepted name: "${closest}"`);
  });
}

for (const name of ["unblock", "work", "review", "simplify", "security"]) {
  test(`the unknown stage ${name} is close to no accepted name, so all are listed`, () => {
    const listed = /^accepted names: (.+)$/u.exec(hintFor(name) ?? "")?.[1];
    assert.deepEqual(
      listed?.split(", "),
      [...ACCEPTED_STAGE_NAMES].filter((key) => !/[A-Z]/u.test(key)).sort(compareCodeUnits),
    );
  });
}

test("the schema and the loader accept the same stage names", () => {
  const schema = JSON.parse(
    readFileSync(path.join(findRepoRoot(), "schemas/v1/automation.schema.json"), "utf8"),
  );
  assert.deepEqual(schema.$defs.stageName.enum, [...ACCEPTED_STAGE_NAMES].sort(compareCodeUnits));
});
