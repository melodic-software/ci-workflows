import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { createExecutionPipeline } from "./index.ts";
import { EXPLORATION_REQUEST, makeInvocation, withTempRoot } from "./pipeline.fixture.ts";

// Why: no token pattern matches it, so only the scrub of `mcpSecrets` can remove it.
const SECRET = "plain-mcp-value-4821";

test("a secret in an MCP header reaches the MCP config file and no other place", async () => {
  await withTempRoot("mcp-header-", async (tempRoot, outputDir) => {
    let inRun = false;
    const logged: string[] = [];
    const pipeline = createExecutionPipeline({
      transport: {
        execute: async (request) => {
          inRun = true;
          const args = request.args ?? [];
          const argOf = (flag: string) => args[args.indexOf(flag) + 1] ?? "";
          const configPath = argOf("--mcp-config");
          assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")).mcpServers.docs, {
            type: "http",
            url: "https://mcp.example.com/",
            headers: { Authorization: `Bearer ${SECRET}` },
          });
          assert.ok(!JSON.stringify(args).includes(SECRET), "arguments");
          assert.ok(!JSON.stringify(request.env).includes(SECRET), "environment");
          assert.ok(!(request.stdinText ?? "").includes(SECRET), "prompt");

          const harnessRoot = path.dirname(path.dirname(fs.realpathSync(configPath)));
          const holding = fs
            .readdirSync(harnessRoot, { recursive: true, encoding: "utf8" })
            .map((entry) => path.join(harnessRoot, entry))
            .filter((file) => fs.statSync(file).isFile())
            .filter((file) => fs.readFileSync(file, "utf8").includes(SECRET));
          assert.deepEqual(holding, [fs.realpathSync(configPath)]);

          const settings = JSON.parse(fs.readFileSync(argOf("--settings"), "utf8"));
          const denied = fs.realpathSync(configPath);
          assert.ok(settings.sandbox.filesystem.denyRead.includes(denied));
          assert.ok(settings.permissions.deny.includes(`Read(/${denied})`));

          // The agent repeats the header, as a server error might make it do.
          const stdout = `${JSON.stringify({
            type: "assistant",
            message: { content: [{ type: "text", text: `sent Bearer ${SECRET}` }] },
          })}\n${JSON.stringify({ type: "result", subtype: "success", num_turns: 1 })}\n`;
          for (const line of stdout.split("\n")) request.onStdoutLine?.(line);
          return { exitCode: 0, stdout, stderr: `401 for Bearer ${SECRET}`, timedOut: false };
        },
      },
    });

    const report = await pipeline.run({
      runId: "mcp-header",
      capability: "explore",
      ...EXPLORATION_REQUEST,
      invocation: makeInvocation(tempRoot, {
        stage: "exploration",
        sandbox: { workspaceDir: tempRoot, readOnlyPaths: [], mode: "bwrap" },
      }),
      promptText: "Review.",
      mcpServers: [
        {
          name: "docs",
          transport: "http",
          url: "https://mcp.example.com/",
          envSecretRefs: ["API_TOKEN"],
          headers: { Authorization: "Bearer ${API_TOKEN}" },
        },
      ],
      mcpSecrets: { API_TOKEN: SECRET },
      outputDir,
      tempRootDir: tempRoot,
      liveLog: true,
      liveLogWriter: (text) => logged.push(text),
      writeLogFile: true,
      writeTranscriptJson: true,
    });

    assert.ok(inRun);
    assert.ok(!JSON.stringify(report).includes(SECRET), "report");
    assert.match(logged.join(""), /line withheld: it matched the credential check/u);
    assert.ok(!logged.join("").includes(SECRET), "live log");
    const written = fs
      .readdirSync(outputDir, { recursive: true, encoding: "utf8" })
      .map((entry) => path.join(outputDir, entry))
      .filter((file) => fs.statSync(file).isFile());
    const transcript = written.find((file) => path.basename(file) === "transcript.jsonl");
    assert.match(fs.readFileSync(transcript ?? "", "utf8"), /sent Bearer \[REDACTED\]/u);
    for (const file of written) assert.ok(!fs.readFileSync(file, "utf8").includes(SECRET), file);
  });
});
