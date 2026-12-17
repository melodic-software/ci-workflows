import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export interface AgentSwitchesResult {
  readonly useMeteredApiKeys: boolean;
  readonly hasPrimaryCredential: boolean;
}

export function evaluateAgentSwitches(
  env: NodeJS.ProcessEnv,
): AgentSwitchesResult {
  const lanesOk = env.ORG_ON === "true" && env.REPO_ON === "true";
  const metered = env.METERED_ON === "true";
  const hasByo = env.HAS_BYO === "true";
  const hasOauth = env.HAS_OAUTH === "true";
  const hasClaudeKey = env.HAS_CLAUDE_KEY === "true";
  const hasOpenaiKey = env.HAS_OPENAI_KEY === "true";
  const hasGeminiKey = env.HAS_GEMINI_KEY === "true";
  const hasCustom = env.HAS_CUSTOM === "true";
  const paidOpenai = metered && hasOpenaiKey;
  const paidGemini = metered && hasGeminiKey;

  let hasPrimaryCredential = false;
  if (lanesOk) {
    switch (env.PROVIDER ?? "") {
      case "codex":
      case "codex-cli":
      case "openai":
        hasPrimaryCredential = hasByo || paidOpenai;
        break;
      case "gemini":
      case "gemini-cli":
      case "google":
        hasPrimaryCredential = hasByo || paidGemini;
        break;
      case "opencode":
      case "openai-compatible":
      case "openai-compatible-http":
        hasPrimaryCredential = hasByo || paidOpenai || hasCustom;
        break;
      case "ollama":
      case "vllm":
        hasPrimaryCredential = hasByo || hasOpenaiKey || hasCustom;
        break;
      case "custom-command":
        hasPrimaryCredential = hasByo || hasCustom;
        break;
      default:
        hasPrimaryCredential = hasByo || hasOauth || (metered && hasClaudeKey);
        break;
    }
  }

  return { useMeteredApiKeys: metered, hasPrimaryCredential };
}

export function main(env: NodeJS.ProcessEnv = process.env): number {
  const result = evaluateAgentSwitches(env);
  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      env.GITHUB_OUTPUT,
      `use-metered-api-keys=${result.useMeteredApiKeys ? "true" : "false"}\nhas-primary-credential=${result.hasPrimaryCredential ? "true" : "false"}\n`,
    );
  }
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = main();
}
