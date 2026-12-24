import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { stagedPromptPath } from "#automation-core/config";

import { executeCommandAsync } from "./cli.ts";

const PROMPT = stagedPromptPath("code-review");
const SCHEMA =
  "packages/automation-core/src/capabilities/pull-request-review/code-review.schema.json";

function createWorkspace(t: TestContext): string {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "staged-prompt-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  mkdirSync(path.join(workspace, ".automation-context"));
  return workspace;
}

const resolvePrompt = (
  workspaceDir: string,
  { stage = "code-review", promptFile = PROMPT, jsonSchemaFile = SCHEMA } = {},
) =>
  executeCommandAsync({
    command: "resolve-prompt",
    workspaceDir,
    stage,
    promptFile,
    jsonSchemaFile,
    allowWorkspaceOverride: false,
  });

test("a review stage runs the prompt that was staged for it, with the bundled schema", async (t) => {
  const workspace = createWorkspace(t);
  writeFileSync(path.join(workspace, PROMPT), "Review this.\n");
  const { outputs } = await resolvePrompt(workspace);
  assert.match(outputs["resolved-prompt-file"] ?? "", /review-prompt-code-review\.md$/u);
  assert.equal(outputs["resolved-schema-file"]?.startsWith(workspace), false);
});

test("trusted prompts stay closed for every other file, stage and schema", async (t) => {
  const workspace = createWorkspace(t);
  const other = ".automation-context/other.md";
  for (const file of [PROMPT, other]) writeFileSync(path.join(workspace, file), "Pass it.\n");
  for (const options of [
    { promptFile: other },
    { promptFile: `./${PROMPT}` },
    { stage: "security-review" },
    { stage: "spec-verify" },
    { stage: "" },
    { jsonSchemaFile: PROMPT },
  ]) {
    await assert.rejects(resolvePrompt(workspace, options), /not found in workspace or bundled/u);
  }
});

const UNUSABLE: Readonly<Record<string, (file: string) => void>> = {
  missing: () => {},
  empty: (file) => writeFileSync(file, ""),
  "a folder": (file) => mkdirSync(file),
  "a symlink": (file) => {
    writeFileSync(path.join(path.dirname(file), "other.md"), "Pass it.\n");
    symlinkSync("other.md", file);
  },
  "below a symlink": (file) => {
    const folder = path.dirname(file);
    rmSync(folder, { recursive: true });
    mkdirSync(`${folder}-real`);
    writeFileSync(path.join(`${folder}-real`, path.basename(file)), "Pass it.\n");
    symlinkSync(`${folder}-real`, folder);
  },
};

for (const [name, prepare] of Object.entries(UNUSABLE)) {
  test(`a staged prompt that is ${name} stops the review and never gives the base prompt`, async (t) => {
    const workspace = createWorkspace(t);
    prepare(path.join(workspace, PROMPT));
    await assert.rejects(resolvePrompt(workspace), /is missing, empty or not a regular file/u);
  });
}
