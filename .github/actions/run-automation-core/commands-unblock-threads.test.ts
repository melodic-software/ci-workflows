import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";
import { normalizeReviewThreads } from "./commands/unblock-validate.ts";

const THREADS = [
  { id: "bot-1", authorLogin: "chatgpt-codex-connector", authorIsBot: true, autoResolvable: true },
  { id: "other-bot", authorLogin: "github-actions", authorIsBot: true, autoResolvable: false },
  { id: "human-1", authorLogin: "owner", authorIsBot: false, autoResolvable: false },
];

async function validate(
  output: Readonly<Record<string, unknown>>,
  hasPatch = false,
): Promise<Readonly<Record<string, unknown>>> {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "automation-threads-"));
  try {
    const outputFile = path.join(tmp, "output.json");
    const contextFile = path.join(tmp, "context.json");
    writeFileSync(outputFile, JSON.stringify({ verification_passed: true, ...output }), "utf8");
    writeFileSync(contextFile, JSON.stringify({ unresolvedThreads: THREADS }), "utf8");
    const { outputs } = await executeCommandAsync({
      command: "validate-resolved-threads",
      workspaceDir: tmp,
      payload: { outputFile, contextFile, hasPatch },
    });
    return {
      accepted: JSON.parse(outputs["validated-threads-json"] ?? ""),
      rejected: outputs["rejected-thread-count"],
      skipped: outputs["skipped-reason"],
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const listed = [{ id: "bot-1", reply: "Fixed in src/a.ts" }];

for (const status of ["fixed", "no-changes"]) {
  test(`validate-resolved-threads accepts a reviewer bot's thread when the agent reports ${status}`, async () => {
    assert.deepEqual(await validate({ status, resolved_threads: listed }), {
      accepted: listed,
      rejected: "0",
      skipped: "",
    });
  });
}

for (const [name, output, hasPatch, skipped] of [
  [
    "verification did not pass on a patch-bearing unblock",
    { status: "fixed", verification_passed: false },
    true,
    "verification-not-passed",
  ],
  [
    "verification was left out on a patch-bearing unblock",
    { status: "fixed", verification_passed: undefined },
    true,
    "verification-not-passed",
  ],
  [
    "a thread-only unblock reports that verification failed",
    { status: "no-changes", verification_passed: false },
    false,
    "verification-not-passed",
  ],
  ["the agent asks for a person", { status: "needs-human" }, false, "needs-human"],
  [
    "the agent asks for an interactive session",
    { status: "needs-session" },
    false,
    "needs-session",
  ],
] as const) {
  test(`validate-resolved-threads accepts nothing when ${name}`, async () => {
    assert.deepEqual(await validate({ ...output, resolved_threads: listed }, hasPatch), {
      accepted: [],
      rejected: "0",
      skipped,
    });
  });
}

for (const [name, verification_passed] of [
  ["null", null],
  ["omitted", undefined],
] as const) {
  test(`validate-resolved-threads accepts a thread-only unblock with verification_passed ${name} and normalizes em-dashes`, async () => {
    const result = await validate({
      status: "no-changes",
      verification_passed,
      resolved_threads: [{ id: "bot-1", reply: "Already handled \u2014 see src/a.ts" }],
    });
    assert.deepEqual(result, {
      accepted: [{ id: "bot-1", reply: "Already handled - see src/a.ts" }],
      rejected: "0",
      skipped: "",
    });
  });
}

for (const [hasPatch, accepted, skipped] of [
  [true, listed, ""],
  [false, [], "changes-without-patch"],
] as const) {
  test(`validate-resolved-threads with changed files and ${hasPatch ? "a" : "no"} patch accepts ${accepted.length}`, async () => {
    const result = await validate(
      { status: "fixed", changed_files: ["src/a.ts"], resolved_threads: listed },
      hasPatch,
    );
    assert.deepEqual(result, { accepted, rejected: "0", skipped });
  });
}

test("validate-resolved-threads rejects threads the context does not let the lane close", async () => {
  const result = await validate({
    status: "fixed",
    resolved_threads: ["other-bot", "human-1", "unknown"].map((id) => ({ id, reply: "Fixed" })),
  });
  assert.deepEqual(result, { accepted: [], rejected: "3", skipped: "" });
});

test("validate-resolved-threads accepts a thread once when the agent lists it twice", async () => {
  const result = await validate({
    status: "fixed",
    resolved_threads: [...listed, { id: "bot-1", reply: "Fixed again" }],
  });
  assert.deepEqual(result.accepted, listed);
});

test("normalizeReviewThreads reads GitHub's isResolved and isOutdated names and skips malformed entries", () => {
  const threads = normalizeReviewThreads([
    null,
    "t0",
    [],
    { id: "t1", isOutdated: true, authorLogin: "github-actions[bot]" },
    { id: "t2", isResolved: true, authorLogin: "maintainer" },
    { id: "t3", path: "a.ts", authorLogin: "maintainer" },
  ]);
  const open = { resolved: false, outdated: false, autoResolvable: false };
  assert.deepEqual(threads, [
    { ...open, id: "t1", outdated: true, authorLogin: "github-actions[bot]" },
    { ...open, id: "t2", resolved: true, authorLogin: "maintainer" },
    { ...open, id: "t3", path: "a.ts", authorLogin: "maintainer" },
  ]);
});
