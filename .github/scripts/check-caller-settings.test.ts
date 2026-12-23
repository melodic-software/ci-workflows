import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { settingsFindings } from "./check-caller-settings.ts";

const MAIN = "https://raw.githubusercontent.com/melodic-software/ci-workflows/main";
const READER = "standards/.github/capabilities/ci-tools/validate-automation-schema.ts";

const readerOf = (urls: readonly string[]) => `
export async function validateRepoAutomationSchema({ fetchImpl }) {
  const errors = [];
  for (const url of ${JSON.stringify(urls)}) {
    const response = await fetchImpl(url);
    if (!response.ok) throw new Error(url + ": HTTP " + response.status);
    errors.push(await response.text());
  }
  return { ok: false, errors };
}`;

function check(context: TestContext, files: Readonly<Record<string, string>>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "caller-settings-test-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries({ [READER]: readerOf([]), ...files })) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return settingsFindings({
    callers: ["app", "bare"].map((name) => ({ name, directory: path.join(root, name) })),
    root: path.join(root, "change"),
    standards: path.join(root, "standards"),
  });
}

test("the reader of standards gets the schema files of the change, not those on main", async (t) => {
  const { findings } = await check(t, {
    [READER]: readerOf([`${MAIN}/schemas/v1/a.json`, `${MAIN}/schemas/v1/b.json`]),
    "change/schemas/v1/a.json": "changed a",
    "change/schemas/v1/b.json": "changed b",
    "app/automation.json": '{"schemaVersion":1}',
  });
  assert.deepEqual(findings, ["app automation.json: changed a", "app automation.json: changed b"]);
});

test("a schema file that the change does not have, or that lies elsewhere, stops the check", async (t) => {
  for (const url of [`${MAIN}/schemas/v1/gone.json`, "https://example.com/schemas/v1/a.json"]) {
    await assert.rejects(
      check(t, { [READER]: readerOf([url]), "app/automation.json": '{"schemaVersion":1}' }),
      { message: `${url}: HTTP 404` },
    );
  }
});

test("a setting that the loader of the change refuses is reported with its caller", async (t) => {
  const { checked, findings } = await check(t, {
    "app/automation.json": '{"schemaVersion":1}',
    "app/.github/automation.json": '{"schemaVersion":1,"unheardOf":true}',
  });
  assert.deepEqual(checked, ["app automation.json", "app .github/automation.json"]);
  assert.equal(findings.length, 1);
  assert.match(findings[0] ?? "", /^app \.github\/automation\.json: .*unheardOf/u);
});

test("a caller file that is not JSON is reported by name, and the next caller is still read", async (t) => {
  const { checked, findings } = await check(t, {
    [READER]: `
import { readFileSync } from "node:fs";
export async function validateRepoAutomationSchema({ automationPath }) {
  JSON.parse(readFileSync(automationPath, "utf8"));
  return { ok: true, errors: [] };
}`,
    "app/automation.json": '{"schemaVersion":1,}',
    "bare/automation.json": '{"schemaVersion":1,"unheardOf":true}',
  });
  assert.deepEqual(checked, ["app automation.json", "bare automation.json"]);
  assert.match(findings[0] ?? "", /^app automation\.json: /u);
  assert.match(findings.at(-1) ?? "", /^bare automation\.json: .*unheardOf/u);
});
