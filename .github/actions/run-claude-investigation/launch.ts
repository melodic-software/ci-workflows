import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { writeGithubOutputs } from "#automation-core/runtime";

import type { InvestigationInput } from "../prepare-investigation/prepare.ts";

const EXPERIMENT = ["Bash", "Edit", "Write"];
const TOOLS_BY_ACTIVITY: Readonly<Record<string, readonly string[]>> = {
  "codebase-exploration": ["Bash"],
  research: ["WebFetch", "WebSearch"],
  "proof-of-concept": EXPERIMENT,
  reproduction: EXPERIMENT,
  diagnosis: EXPERIMENT,
};
const WEB_TOOLS = TOOLS_BY_ACTIVITY.research ?? [];
const LOGIN_VARIABLES = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"];

export function selectTools({
  activities,
  sources,
}: Pick<InvestigationInput, "activities" | "sources">): readonly string[] {
  const wanted = activities.flatMap((activity) => TOOLS_BY_ACTIVITY[activity] ?? []);
  const allowed = sources.includes("web")
    ? wanted
    : wanted.filter((tool) => !WEB_TOOLS.includes(tool));
  return [...new Set(["Agent", "Read", ...allowed])];
}

export function buildSettings(tools: readonly string[], sources: readonly string[]) {
  return {
    disableAllHooks: true,
    permissions: {
      allow: tools
        .filter((tool) => tool !== "Write")
        .map((tool) => (tool === "Edit" ? "Edit(./**)" : tool)),
      deny: tools.includes("WebFetch") ? [] : ["Agent(web-fetch)"],
      blockReadsOutsideWorkingDirectories: true,
    },
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      network: { allowedDomains: sources.includes("web") ? ["*"] : [], strictAllowlist: true },
      credentials: { envVars: LOGIN_VARIABLES.map((name) => ({ name, mode: "deny" })) },
    },
  };
}

function quoteArgument(value: string): string {
  if (value.includes("'")) {
    throw new Error("An argument of Claude Code must not contain a single quote.");
  }
  return `'${value}'`;
}

export function buildArguments(params: {
  readonly directory: string;
  readonly tools: readonly string[];
  readonly schema: string;
  readonly model: string;
  readonly effort: string;
  readonly turns: number;
}): string {
  const options = {
    tools: params.tools.join(","),
    "permission-mode": "dontAsk",
    "setting-sources": "user",
    "add-dir": params.directory,
    model: params.model,
    effort: params.effort,
    "max-turns": String(params.turns),
    "json-schema": params.schema,
  };
  return [
    "--strict-mcp-config",
    ...Object.entries(options).map(([name, value]) => `--${name} ${quoteArgument(value)}`),
  ].join("\n");
}

export function writeLimitedProgram(file: string, program: string, limit: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const script = `#!/bin/sh\nexec timeout --kill-after=30s ${limit} ${quoteArgument(program)} "$@"\n`;
  writeFileSync(file, script, { mode: 0o755 });
}

function main(env: NodeJS.ProcessEnv): void {
  const directory = env.INPUT_DIR ?? "";
  const program = path.join(env.RUNNER_TEMP ?? "", "claude-code-with-limit", "claude");
  const read = (name: string) => readFileSync(path.join(directory, name), "utf8");
  const input: InvestigationInput = JSON.parse(read("input.json"));
  const tools = selectTools(input);
  writeLimitedProgram(program, env.CLAUDE_CODE ?? "", `${input.limits.minutes}m`);
  writeGithubOutputs({
    program,
    prompt: `The files that these instructions name are in ${directory}.\n\n${read("investigate.md")}`,
    settings: JSON.stringify(buildSettings(tools, input.sources)),
    arguments: buildArguments({
      directory,
      tools,
      schema: read("result.schema.json"),
      model: env.MODEL ?? "",
      effort: env.EFFORT ?? "",
      turns: input.limits.turns,
    }),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.env);
}
