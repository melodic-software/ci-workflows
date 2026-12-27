import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";
import { refusedThenStoppedWarning } from "./commands/zero-turn-log.ts";
import { captureStderr, makeTemporaryDirectory, withEnv } from "./test-helpers.ts";

const REFUSED = [
  {
    type: "assistant",
    message: {
      content: [{ type: "tool_use", id: "doc-1", name: "StructuredOutput", input: {} }],
    },
  },
  {
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "doc-1",
          content: "Output does not match required schema",
          is_error: true,
        },
      ],
    },
  },
];
const LIMIT_REJECTED = {
  type: "rate_limit_event",
  rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: 1767225600 },
};
const LIMIT = {
  type: "result",
  subtype: "success",
  is_error: true,
  api_error_status: 429,
  result: "API Error: 429 Too Many Requests",
};

async function invoke(events: readonly object[], fallbackReady: string) {
  const tmp = makeTemporaryDirectory("automation-refused-log-");
  const promptPath = path.join(tmp, "prompt.md");
  writeFileSync(promptPath, "Review.", "utf8");
  const run = () =>
    executeCommandAsync({
      command: "invoke-agent-adapter",
      workspaceDir: tmp,
      stage: "code-review",
      runProcess: async () => ({
        exitCode: 1,
        stdout: events.map((event) => JSON.stringify(event)).join("\n"),
        stderr: "",
        timedOut: false,
      }),
      payload: {
        providerId: "claude",
        promptPath,
        outputDir: path.join(tmp, "out"),
        workingDir: tmp,
        fallbackReady,
      },
    });
  const { result, log } = await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: "made-up-value" }, () =>
    captureStderr(run),
  );
  return { outputs: result.outputs, log };
}

test("the job log names the stop reason and the next step after refused output", async () => {
  const last = await invoke([...REFUSED, LIMIT_REJECTED, LIMIT], "");
  assert.equal(last.outputs["failure-class"], "schema-invalid");
  assert.equal(last.outputs["handoff-reason"], "limit-stop");
  assert.ok(
    last.log.includes(
      "::warning::the structured output was refused, then the leg stopped (limit-stop); re-run all jobs once usage is available again\n",
    ),
  );

  const first = await invoke([...REFUSED, LIMIT_REJECTED, LIMIT], "next-credential");
  assert.ok(first.log.includes("(limit-stop); the second credential runs next\n"));
});

test("the job log has no such warning without refused output or a stop reason", async () => {
  for (const events of [[LIMIT], REFUSED]) {
    const { log } = await invoke(events, "");
    assert.doesNotMatch(log, /structured output was refused/u);
  }
  assert.equal(refusedThenStoppedWarning("schema-invalid", "", false), "");
});
