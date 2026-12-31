import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { PRIVATE_FETCH_DENY_RULES } from "#automation-core/agent-execution";
import { writeGithubOutputs } from "#automation-core/runtime";

import type { InvestigationInput } from "../build-investigation-input/prepare.ts";
import { readRequired } from "../build-investigation-input/required-env.ts";

const TOOLS = ["Agent", "Read", "Bash", "Edit", "Write"];
const WEB_TOOLS = ["WebFetch", "WebSearch"];
const CREDENTIAL_VARIABLES = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"];
// Why: the sandbox refuses names that lead to the runner or its host, but not their addresses.
const PRIVATE_ADDRESSES = ["127.0.0.1", "169.254.169.254", "168.63.129.16"];
const TOKEN_VARIABLES = [
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "OVERRIDE_GITHUB_TOKEN",
  "DEFAULT_WORKFLOW_TOKEN",
];

function buildSettings(tools: readonly string[], isWebOpen: boolean) {
  return {
    disableAllHooks: true,
    permissions: {
      allow: tools
        .filter((tool) => tool !== "Write")
        .map((tool) => (tool === "Edit" ? "Edit(./**)" : tool)),
      deny: ["Agent(web-fetch)", ...PRIVATE_FETCH_DENY_RULES],
      blockReadsOutsideWorkingDirectories: true,
    },
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      network: {
        allowedDomains: isWebOpen ? ["*"] : [],
        deniedDomains: PRIVATE_ADDRESSES,
        strictAllowlist: true,
      },
      credentials: { envVars: CREDENTIAL_VARIABLES.map((name) => ({ name, mode: "deny" })) },
    },
  };
}

function quoteArgument(value: string): string {
  if (value.includes("'")) {
    throw new Error("An argument of Claude Code must not contain a single quote.");
  }
  return `'${value}'`;
}

function buildArguments(options: Readonly<Record<string, string>>): string {
  return [
    "--strict-mcp-config",
    ...Object.entries(options).map(([name, value]) => `--${name} ${quoteArgument(value)}`),
  ].join("\n");
}

// Why: the action writes its GitHub token into the address of `origin` and into the environment.
function writeLimitedExecutable(file: string, executable: string, minutes: number): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const script = [
    "#!/bin/sh",
    "git config --unset-all remote.origin.url",
    `unset ${TOKEN_VARIABLES.join(" ")}`,
    `exec timeout --kill-after=30s ${minutes}m ${quoteArgument(executable)} "$@"`,
  ];
  writeFileSync(file, `${script.join("\n")}\n`, { mode: 0o755 });
}

const directory = readRequired(process.env, "INPUT_DIR");
const read = (name: string) => readFileSync(path.join(directory, name), "utf8");
const input: InvestigationInput = JSON.parse(read("input.json"));
const isWebOpen = input.sources.includes("web");
const tools = isWebOpen ? [...TOOLS, ...WEB_TOOLS] : TOOLS;
const executable = path.join(readRequired(process.env, "RUNNER_TEMP"), "limited-claude", "claude");
writeLimitedExecutable(executable, readRequired(process.env, "CLAUDE_CODE"), input.limits.minutes);
writeGithubOutputs({
  executable,
  prompt: `The files that these instructions name are in ${directory}.\n\n${read("investigate.md")}`,
  settings: JSON.stringify(buildSettings(tools, isWebOpen)),
  arguments: buildArguments({
    tools: tools.join(","),
    "permission-mode": "dontAsk",
    "setting-sources": "user",
    "add-dir": directory,
    model: input.model,
    effort: input.effort,
    "max-turns": String(input.limits.turns),
    "json-schema": read("result.schema.json"),
  }),
});
