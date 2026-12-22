import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createExecutionPipeline } from "../src/shared/agent-execution/index.ts";
import type { RawExecutionOutput } from "../src/shared/kernel/index.ts";

const ZERO_SHA = "0".repeat(40);
const MODELS = {
  "claude-code": "claude-opus-4-6",
  "codex-cli": "gpt-5.5",
  "gemini-cli": "gemini-2.5-pro",
} as const;
const PROVIDERS = {
  "claude-code": "anthropic",
  "codex-cli": "openai",
  "gemini-cli": "google",
} as const;

export function toolCall(
  id: string,
  name: string,
  parent: string | null = null,
) {
  return {
    type: "assistant",
    parent_tool_use_id: parent,
    message: { content: [{ type: "tool_use", id, name, input: {} }] },
  };
}

export function toolResult(
  id: string,
  content: string,
  isError: boolean,
  parent: string | null = null,
) {
  return {
    type: "user",
    parent_tool_use_id: parent,
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          content,
          ...(isError ? { is_error: true } : {}),
        },
      ],
    },
  };
}

/** The result event of a run that an API error ended, as the SDK types publish it. */
export function apiError(result: string, status: number | null) {
  return {
    type: "result",
    subtype: "success",
    is_error: true,
    api_error_status: status,
    num_turns: 1,
    result,
  };
}

/** Runs one leg through the real pipeline on a recorded event stream. */
export async function runLeg(
  stage: string,
  events: readonly object[],
  exitCode: number,
  {
    harness = "claude-code",
    changesWorkspace = false,
    ...raw
  }: Partial<RawExecutionOutput> & {
    harness?: "claude-code" | "codex-cli" | "gemini-cli";
    changesWorkspace?: boolean;
  } = {},
) {
  const model = MODELS[harness];
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "run-leg-"));
  const outputDir = path.join(tempRoot, "out");
  fs.mkdirSync(outputDir, { recursive: true });
  try {
    if (changesWorkspace) execFileSync("git", ["init", "-q", tempRoot]);
    return await createExecutionPipeline({
      processExecutor: async () => {
        if (changesWorkspace) {
          fs.writeFileSync(path.join(tempRoot, "changed.txt"), "");
          execFileSync("git", ["-C", tempRoot, "add", "changed.txt"]);
        }
        return {
          exitCode,
          stdout: events.map((event) => JSON.stringify(event)).join("\n"),
          stderr: "",
          ...raw,
        };
      },
    }).run({
      runId: "gh-run-1",
      capability: "pull-request-review",
      stage,
      harness,
      provider: PROVIDERS[harness],
      routing: {
        workType: "review",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
        catalogSha: ZERO_SHA,
      },
      judgeProvenance: {
        catalogSha: ZERO_SHA,
        resolvedModelId: model,
        rubricHash: "0".repeat(64),
      },
      jsonSchema: {
        type: "object",
        properties: { verdict: { enum: ["pass", "fail"] } },
        required: ["verdict"],
      },
      invocation: {
        promptPath: "",
        workingDir: tempRoot,
        stage,
        model,
        maxTurns: 10,
        allowedTools: ["read"],
        sandbox: {
          workspaceDir: tempRoot,
          allowNetworkHosts: [],
          readOnlyPaths: [],
          mode: "external",
        },
        traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
        credential: {
          provider: "oidc-token-broker",
          authMode: "oauth-secret",
          envVar: "LEG_TOKEN",
          secretName: "LEG_TOKEN",
          value: "made-up-value",
        },
      },
      outputDir,
      promptText: "Review the change.",
    });
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}
