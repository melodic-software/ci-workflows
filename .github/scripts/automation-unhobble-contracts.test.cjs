"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const REPO_ROOT = path.resolve(__dirname, "../..");

test("workflows uphold Wave 2 harness problem privacy, detect-failed-shell, and escalationEffort contracts", () => {
  const executeAgent = fs.readFileSync(
    path.join(REPO_ROOT, ".github/workflows/_execute-agent.yml"),
    "utf8",
  );
  assert.match(executeAgent, /if:\s*\$\{\{\s*always\(\)\s*&&\s*!cancelled\(\)\s*\}\}/u);
  assert.match(
    executeAgent,
    /run-result-file:\s*\$\{\{\s*steps\.normalize\.outputs\.run-result-file\s*\}\}/u,
  );
  assert.match(executeAgent, /"detect-failed-shell":\{6\}/u);
  assert.match(executeAgent, /contains\(steps\.opts\.outputs\.allowed-tools,\s*'Bash'\)/u);
  assert.match(executeAgent, /"harness-problems":\{21\}/u);
  assert.match(executeAgent, /"harness-problems-json":\{26\}/u);
  assert.match(executeAgent, /steps\.publish-output\.outputs\.harness-problems-json/u);

  const publishOutput = fs.readFileSync(
    path.join(REPO_ROOT, ".github/actions/publish-agent-output/action.yml"),
    "utf8",
  );
  assert.doesNotMatch(publishOutput, /automation-run-result-/u);
  assert.match(
    publishOutput,
    /run: echo "::warning title=Harness problems::\$STAGE reported \$COUNT problem/u,
  );

  const analyzeTelemetry = fs.readFileSync(
    path.join(REPO_ROOT, ".github/workflows/analyze-telemetry.yml"),
    "utf8",
  );
  assert.doesNotMatch(analyzeTelemetry, /report-failure-issue|harness-problems/u);

  const unblockPr = fs.readFileSync(
    path.join(REPO_ROOT, ".github/workflows/unblock-pull-request.yml"),
    "utf8",
  );
  assert.match(unblockPr, /steps\.config\.outputs\.escalation-effort/u);

  const implementWork = fs.readFileSync(
    path.join(REPO_ROOT, ".github/workflows/implement-work-item.yml"),
    "utf8",
  );
  assert.match(implementWork, /deterministic-failure/u);
});

test("capability prompts contain zero retired needs-prototype references and zero ALL-CAPS MUST boosters", () => {
  const capDir = path.join(REPO_ROOT, "packages/automation-core/src/capabilities");
  const promptFiles = [];
  for (const entry of fs.readdirSync(capDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sub = path.join(capDir, entry.name);
    for (const file of fs.readdirSync(sub)) {
      if (file.endsWith(".md") && file !== "README.md") {
        promptFiles.push(path.join(sub, file));
      }
    }
  }
  assert.ok(promptFiles.length >= 12);
  for (const file of promptFiles) {
    const content = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(content, /\bMUST\b/u, file);
    assert.doesNotMatch(content, /\bneeds-prototype\b/u, file);
  }
});
