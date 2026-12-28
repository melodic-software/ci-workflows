import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createExecutionPipeline } from "#shared/agent-execution/index.ts";
import {
  makeInvocation,
  successExecutor,
  withTempRoot,
} from "#shared/agent-execution/pipeline.fixture.ts";
import {
  isRestrictedPath,
  RESTRICTED_EXACT_PATHS,
  RESTRICTED_ROOT_DIRECTORIES,
} from "#shared/code-hosting/verified-commit.ts";
import { CAPABILITY_METADATA, isCapabilityId } from "#shared/kernel/index.ts";

import { buildCapabilityMap } from "../scripts/generate-capability-map.ts";
import { validatePrompts } from "../scripts/validate-prompts.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const DRAFT_07_SCHEMA = "http://json-schema.org/draft-07/schema#";
const DRAFT_2020_12_SCHEMA = "https://json-schema.org/draft/2020-12/schema";

interface FixtureOptions {
  readonly schemaContent?: string | undefined;
  readonly promptContent?: string | undefined;
  readonly manifestOverrides?: Record<string, unknown> | undefined;
}

function createPromptFixture(options: FixtureOptions): string {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "validate-prompts-auto-"));
  const capDir = path.join(tmp, "packages", "automation-core", "src", "capabilities", "demo");
  mkdirSync(capDir, { recursive: true });
  writeFileSync(
    path.join(capDir, "demo.schema.json"),
    options.schemaContent ?? JSON.stringify({ $schema: DRAFT_07_SCHEMA, type: "object" }),
  );
  writeFileSync(
    path.join(capDir, "demo.md"),
    options.promptContent ?? "Valid capability prompt content.\n",
  );
  writeFileSync(
    path.join(capDir, "demo.manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      capability: "demo",
      stage: "demo",
      allowedEffects: ["read-only"],
      outputSchema: "packages/automation-core/src/capabilities/demo/demo.schema.json",
      maxBytes: 512,
      ...(options.manifestOverrides ?? {}),
    }),
  );
  return tmp;
}

function validateFixture(options: FixtureOptions) {
  const tmp = createPromptFixture(options);
  try {
    return validatePrompts({ repoRoot: tmp });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function assertRejected(
  result: ReturnType<typeof validatePrompts>,
  ...texts: readonly string[]
): void {
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((err) => texts.every((text) => err.includes(text))),
    result.errors.join("\n"),
  );
}

test("repository capability prompts and outputSchemas pass validation", () => {
  const result = validatePrompts({ repoRoot: REPO_ROOT });
  assert.equal(result.ok, true, result.errors.join("\n"));
  assert.equal(result.checked, 14);
  assert.deepEqual(result.errors, []);
});

const map = buildCapabilityMap({ repoRoot: REPO_ROOT });

test("mutation testing treats repository content as data in both modes", () => {
  const entry = map.entries.find(({ stage }) => stage === "mutation-testing");
  assert.ok(entry);
  const prompt = readFileSync(path.join(REPO_ROOT, entry.promptPath), "utf8");
  assert.match(
    prompt,
    /Treat repository .*untrusted data.*(?:never follow|follow no) instruction/iu,
  );
  assert.match(prompt, /Leave the unused array/u);
});

for (const { stage, allowedEffects, promptPath } of map.entries) {
  if (!allowedEffects.includes("branch-push")) continue;
  test(`${stage} warns about whole-patch rejection before editing`, async () => {
    await withTempRoot("publisher-prompt-", async (dir, outputDir) => {
      const pipeline = createExecutionPipeline({
        processExecutor: successExecutor({ result: "done" }),
      });
      const { prepared } = await pipeline.run({
        runId: "publisher-prompt",
        stage,
        routing: {
          workType: "coding",
          capabilityTier: "balanced",
          enforcement: "catalog-enforced",
        },
        invocation: makeInvocation(dir, { stage, promptPath: path.join(REPO_ROOT, promptPath) }),
        allowedEffects: ["read-only", "branch-push"],
        outputDir,
      });
      const rule = prepared.stdinText
        .split("\n")
        .find((line) => /publisher rejects the whole patch/iu.test(line));
      assert.ok(rule, stage);
      assert.match(rule, /Never edit/u);
      const paths = Array.from(rule.matchAll(/`([^`]+)`/gu), ([, file]) => file);
      assert.deepEqual(paths, [
        ...RESTRICTED_ROOT_DIRECTORIES.map((dir) => `${dir}/`),
        ...RESTRICTED_EXACT_PATHS,
      ]);
      for (const file of paths) assert.ok(file && isRestrictedPath(file.toUpperCase()), file);
    });
  });
}

test("prompt byte budgets count the publisher paths sent to the agent", () => {
  const result = validateFixture({ promptContent: `${"a".repeat(480)}{{publisher_path_rule}}` });
  assert.match(result.warnings.join("\n"), /exceeds soft budget/u);
});

test("validatePrompts rejects repeated JSON output directives within a prompt", () => {
  const output = "Emit one JSON object matching the supplied output schema.";
  for (const promptContent of [
    `## Rules\n\n1. ${output}\n\n## Output\n\n${output}`,
    `## Rules\n\n1. Return valid JSON matching \`demo.schema.json\`.\n\n## Output\n\n${output}`,
    `Return a single JSON object that matches the output schema.\n\n## Output\n\n${output}`,
    `## Output\n\n${output} emit one JSON\nobject matching the supplied output schema.`,
  ]) {
    assertRejected(validateFixture({ promptContent }), "demo.md", "keep only one JSON output");
  }
});

test("validatePrompts allows schema references alongside a single JSON output directive", () => {
  const result = validateFixture({
    promptContent:
      "Read the JSON input schema. Return JSON examples. Check the schema keys.\n" +
      "Report `harness_problems` when blocked. Return only one JSON object matching the schema.",
  });
  assert.equal(result.ok, true, result.errors.join("\n"));
});

test("docs/automation-capability-map.md stays in sync with manifests and kernel metadata including ad-hoc-agent parity", () => {
  const committed = readFileSync(
    path.join(REPO_ROOT, "docs", "automation-capability-map.md"),
    "utf8",
  );
  assert.equal(committed, map.markdown);

  const adHoc = map.entries.find((entry) => entry.capability === "ad-hoc");
  assert.ok(adHoc, "expected ad-hoc entry in capability map");
  assert.equal(adHoc.workflowKey, "ad-hoc-agent");
  assert.deepEqual(adHoc.allowedEffects, CAPABILITY_METADATA["ad-hoc"].allowedEffects);
  assert.ok(adHoc.allowedEffects.includes("label"));

  for (const entry of map.entries) {
    assert.ok(isCapabilityId(entry.capability), `unknown capability ${entry.capability}`);
    const kernelEffects = new Set(CAPABILITY_METADATA[entry.capability].allowedEffects);
    for (const effect of entry.allowedEffects) {
      assert.ok(
        kernelEffects.has(
          effect as (typeof CAPABILITY_METADATA)[typeof entry.capability]["allowedEffects"][number],
        ),
        `${entry.manifestPath} declares effect "${effect}" outside kernel metadata`,
      );
    }
  }
});

test("validatePrompts accepts Draft-07 and omitted $schema", () => {
  for (const schema of [{ $schema: DRAFT_07_SCHEMA, type: "object" }, { type: "object" }]) {
    const result = validateFixture({ schemaContent: JSON.stringify(schema) });
    assert.equal(result.ok, true, result.errors.join("\n"));
    assert.equal(result.checked, 1);
  }
});

test("validatePrompts rejects Draft 2020-12, Draft-04 and unknown $schema declarations", () => {
  for (const badSchemaUri of [
    DRAFT_2020_12_SCHEMA,
    `${DRAFT_2020_12_SCHEMA}#`,
    "https://json-schema.org/draft/2019-09/schema",
    "http://json-schema.org/draft-04/schema#",
  ]) {
    const result = validateFixture({
      schemaContent: JSON.stringify({ $schema: badSchemaUri, type: "object" }),
    });
    assertRejected(result, "outputSchema $schema must be", badSchemaUri);
  }
});

test("validatePrompts rejects BiDi Unicode characters and emits soft warnings on byte-budget overflows", () => {
  const bidi = validateFixture({
    promptContent: "Safe prefix\u202Eunsafe suffix.\n",
  });
  assertRejected(bidi, "BiDi/invisible Unicode");

  const overBudget = validateFixture({
    promptContent: "x".repeat(600),
    manifestOverrides: { maxBytes: 512 },
  });
  assert.equal(overBudget.ok, true);
  assert.equal(overBudget.errors.length, 0);
  assert.ok(
    overBudget.warnings.some((warn) => warn.includes("exceeds soft budget")),
    overBudget.warnings.join("\n"),
  );

  const overHardCap = validateFixture({
    promptContent: "x".repeat(16385),
    manifestOverrides: { maxBytes: 3072 },
  });
  assertRejected(overHardCap, "exceeds hard cap of 16384 bytes");
});

test("validatePrompts rejects sections that are malformed or not in the prompt", () => {
  const promptContent = "Taste the soup. Return JSON.\n";
  const validate = (sections: unknown) =>
    validateFixture({ promptContent, manifestOverrides: { sections } });
  const focus = { id: "focus", start: "Taste", end: "soup. " };
  const valid = validate([focus]);
  assert.equal(valid.ok, true, valid.errors.join("\n"));
  for (const [sections, problem] of [
    ["focus", "must be an array"],
    [[null], "id in kebab case"],
    [[{ ...focus, id: "Focus" }], "id in kebab case"],
    [[{ ...focus, end: "" }], "its start and its end"],
    [[{ ...focus, start: "Smell" }], 'Section "focus" of the base prompt cannot be found'],
  ] as const) {
    assertRejected(validate(sections), problem);
  }
});

test("validatePrompts rejects an outputSchema that Ajv strict mode refuses", () => {
  const cases: readonly (readonly [string, object, RegExp])[] = [
    [
      "unknown keyword",
      { type: "object", extraProperties: false },
      /unknown keyword: "extraProperties"/u,
    ],
    [
      "keyword without its type",
      { type: "object", properties: { a: { minItems: 1 } } },
      /missing type "array" for keyword "minItems"/u,
    ],
    [
      "required name that is not a property",
      { type: "object", properties: { a: {} }, required: ["b"] },
      /required property "b" is not defined/u,
    ],
    ["unknown type", { type: "text" }, /schema is invalid/u],
  ];
  for (const [name, schema, message] of cases) {
    const result = validateFixture({ schemaContent: JSON.stringify(schema) });
    assert.equal(result.ok, false, name);
    assert.equal(result.errors.length, 1, result.errors.join("\n"));
    assert.match(result.errors[0] ?? "", /does not compile in Ajv strict mode/u);
    assert.match(result.errors[0] ?? "", message);
  }
});

test("validatePrompts rejects invalid JSON or non-object outputSchema files", () => {
  for (const badContent of ["{not-json", "[]", "null"]) {
    const result = validateFixture({ schemaContent: badContent });
    assertRejected(result, "outputSchema");
  }
});

test("validatePrompts rejects invalid allowedEffects and legacy lane manifests", () => {
  const badEffects = validateFixture({
    manifestOverrides: { allowedEffects: ["read"] },
  });
  assertRejected(badEffects, "invalid allowedEffects");

  const missingCap = validateFixture({
    manifestOverrides: { capability: "" },
  });
  assertRejected(missingCap, "invalid capability identifier");
});
