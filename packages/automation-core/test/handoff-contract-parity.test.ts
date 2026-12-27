import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { findRepoRoot } from "#shared/runtime/automation-schema.fixture.ts";

const require = createRequire(import.meta.url);
const repoRoot = findRepoRoot();
const modernContract = require(
  path.join(repoRoot, ".github", "actions", "run-automation-core", "handoff-contract.cjs"),
);
const legacyContract = require(
  path.join(repoRoot, ".github", "actions", "run-claude-cli", "contract.cjs"),
);

test("run-automation-core/handoff-contract.cjs has 100% API and behavioral parity with legacy contract.cjs", () => {
  assert.deepEqual(
    Object.keys(modernContract).sort((a, b) => a.localeCompare(b)),
    Object.keys(legacyContract).sort((a, b) => a.localeCompare(b)),
  );
  assert.deepEqual(modernContract.HANDOFF_REASONS, legacyContract.HANDOFF_REASONS);

  const legs = [{ leg: "api-key" }, { leg: "subscription" }, { leg: "fallback" }] as const;
  const classes = ["", "credit-stop", "auth", "rate-limit", "overloaded", "max-turns", "timeout"];
  const statuses = [null, 400, 401, 402, 403, 429, 529];
  const flagSets = [
    { fallbackReady: false, limitStop: false, creditStop: false },
    { fallbackReady: true, limitStop: false, creditStop: false },
    { fallbackReady: true, limitStop: true, creditStop: false },
    { fallbackReady: true, limitStop: false, creditStop: true },
  ];

  for (const leg of legs) {
    for (const failureClass of classes) {
      for (const status of statuses) {
        for (const flags of flagSets) {
          assert.equal(
            modernContract.handoffReason(leg, failureClass, status, flags),
            legacyContract.handoffReason(leg, failureClass, status, flags),
            JSON.stringify({ leg, failureClass, status, flags }),
          );
        }
      }
    }
  }

  const sampleJsonl = [
    JSON.stringify({ type: "system", subtype: "init" }),
    "non-json-noise",
    JSON.stringify({ type: "assistant", error: "billing_error", message: { content: [] } }),
    JSON.stringify({
      type: "result",
      is_error: true,
      api_error_status: 400,
      usage: { output_tokens: 0 },
      result: "You have reached your specified workspace API usage limits",
    }),
  ].join("\n");

  const modernMessages = modernContract.linesToMessages(sampleJsonl);
  const legacyMessages = legacyContract.linesToMessages(sampleJsonl);
  assert.deepEqual(modernMessages, legacyMessages);
  assert.equal(
    modernContract.isCreditStop(modernMessages, { exitCode: 1 }),
    legacyContract.isCreditStop(legacyMessages, { exitCode: 1 }),
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "contract-parity-"));
  try {
    const execFile = path.join(tmp, "exec.json");
    fs.writeFileSync(execFile, JSON.stringify(modernMessages), "utf8");
    for (const leg of legs) {
      for (const timedOut of [false, true]) {
        assert.deepEqual(
          modernContract.judgeLeg({ leg, executionFile: execFile, exitCode: 1, timedOut }),
          legacyContract.judgeLeg({ leg, executionFile: execFile, exitCode: 1, timedOut }),
          JSON.stringify({ leg, timedOut }),
        );
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
