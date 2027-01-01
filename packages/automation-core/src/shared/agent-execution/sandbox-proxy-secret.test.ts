import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { createExecutionPipeline } from "./index.ts";
import { EXPLORATION_REQUEST, makeInvocation, withTempRoot } from "./pipeline.fixture.ts";

const USER = `srt.${"Ab1".repeat(12)}+/=`;
const PASSWORD = `${"c0d1".repeat(7)}+/=`;
const HEADER = Buffer.from(`${USER}:${PASSWORD}`).toString("base64");
const FORMS = [USER, PASSWORD, HEADER].flatMap((form) => [form, encodeURIComponent(form)]);
const proxyUrl = (user: string, password: string) =>
  `http://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:3128`;

async function runAgent(
  toolOutput: string,
  texts: readonly string[],
  { stderr = "", textsFirst = false } = {},
) {
  const seen = { live: "", written: "", outcome: "" };
  await withTempRoot("sandbox-proxy-", async (tempRoot, outputDir) => {
    const shown = {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "t1", content: toolOutput }] },
    };
    const said = texts.map((text) => ({
      type: "assistant",
      message: { content: [{ type: "text", text }] },
    }));
    const stdout = [
      ...(textsFirst ? [...said, shown] : [shown, ...said]),
      { type: "result", subtype: "success", num_turns: 1, result: texts.join(" ") },
    ]
      .map((event) => `${JSON.stringify(event)}\n`)
      .join("");
    const report = await createExecutionPipeline({
      transport: {
        execute: async (request) => {
          for (const line of stdout.split("\n")) request.onStdoutLine?.(line);
          return { exitCode: 0, stdout, stderr, timedOut: false };
        },
      },
    }).run({
      runId: "sandbox-proxy",
      ...EXPLORATION_REQUEST,
      invocation: makeInvocation(tempRoot, { stage: "exploration" }),
      promptText: "Inspect.",
      outputDir,
      tempRootDir: tempRoot,
      liveLog: true,
      liveLogWriter: (text) => {
        seen.live += text;
      },
      writeLogFile: true,
      writeTranscriptJson: true,
    });
    seen.outcome = JSON.stringify([report.outcome, report.runResult]);
    seen.written = fs
      .readdirSync(outputDir, { recursive: true, encoding: "utf8" })
      .map((entry) => path.join(outputDir, entry))
      .filter((file) => fs.statSync(file).isFile())
      .map((file) => fs.readFileSync(file, "utf8"))
      .join("\n");
  });
  return seen;
}

for (const [source, toolOutput, forms] of [
  ["a proxy URL", `https_proxy=${proxyUrl(USER, PASSWORD)}`, FORMS],
  ["an SSH proxy command", `ProxyCommand='socat - PROXY:h,proxyauth=${USER}:${PASSWORD}'`, FORMS],
  ["a request header", `> Proxy-Authorization: Basic ${HEADER}\r\n`, FORMS],
  [
    "separate variables",
    `CLOUDSDK_PROXY_USERNAME=${USER}\nCLOUDSDK_PROXY_PASSWORD=${PASSWORD}\n`,
    [USER, PASSWORD].flatMap((form) => [form, encodeURIComponent(form)]),
  ],
] as const) {
  test(`a sandbox proxy login from ${source} is masked in every form`, async () => {
    const seen = await runAgent(
      toolOutput,
      forms.map((form) => `value ${form} end`),
    );
    for (const [place, text] of Object.entries(seen)) {
      for (const [index, form] of forms.entries()) {
        assert.ok(!text.includes(form), `form ${index} in ${place}`);
      }
    }
    assert.match(seen.written, /value \[REDACTED\] end/u);
  });
}

test("a sandbox proxy login that only the error output names is masked everywhere", async () => {
  const { written, outcome } = await runAgent("", [`value ${PASSWORD} end`], {
    stderr: `cannot reach ${proxyUrl(USER, PASSWORD)}`,
  });
  assert.ok(!`${written}${outcome}`.includes(PASSWORD));
});

test("the log file masks a sandbox proxy password that came before its source", async () => {
  const { written } = await runAgent(
    `https_proxy=${proxyUrl(USER, PASSWORD)}`,
    [`value ${PASSWORD} end`],
    { textsFirst: true },
  );
  assert.ok(!written.includes(PASSWORD));
  assert.match(written, /\[turn 1\] value \[REDACTED\] end/u);
});

test("short or wordlike proxy logins and remote hosts leave normal text unchanged", async () => {
  const text = "the user typed a password for integration-environment on build-agent-2026-01";
  const { live, written } = await runAgent(
    [
      "http://user:password@127.0.0.1:3128",
      "http://integration-environment:typed@localhost:3128",
      "http://build-agent-2026-01:typed@example.com:3128",
      "http://%zz:%ff@127.0.0.1:3128",
      "CLOUDSDK_PROXY_PASSWORD=password",
      "Proxy-Authorization: Basic dXNlcg==",
    ].join("\n"),
    [text],
  );
  assert.ok(live.includes(`[turn 1] ${text}\n`));
  assert.ok(written.includes(text));
});

test("a long run of unfinished proxy logins does not stall the masking", async () => {
  const startedAt = performance.now();
  await runAgent("proxyauth=".repeat(40_000), []);
  assert.ok(performance.now() - startedAt < 5000);
});
