import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { writeGithubOutputs } from "#automation-core/runtime";
import type { ResolvedAutomationConfig } from "#automation-core/types";

import { type IssueText, readQuestions } from "./questions.ts";
import definitions from "./result.schema.json" with { type: "json" };

const MAX_QUESTIONS = 10;
const FULL_SHA = /^[0-9a-f]{40}$/u;
const INSTRUCTIONS = path.join(import.meta.dirname, "instructions");

export interface InvestigationInput {
  readonly repository: string;
  readonly commit: string;
  readonly issue: IssueText & Readonly<Record<string, unknown>>;
  readonly questions: Readonly<Record<string, string>>;
  readonly activities: readonly string[];
  readonly sources: readonly string[];
  readonly limits: { readonly turns: number; readonly minutes: number };
}

type Settings = Pick<ResolvedAutomationConfig, "investigation" | "secrets">;

export function chooseLogin({ secrets }: Settings, isPaidAllowed: boolean) {
  return isPaidAllowed && secrets.credentialModes.anthropic === "metered-api-key"
    ? "api-key"
    : "subscription";
}

export function findReasonNotToStart(params: {
  readonly trigger: string;
  readonly isEnabled: boolean;
  readonly activities: readonly string[];
  readonly questions: readonly string[];
  readonly commit: string;
}): string {
  if (params.trigger !== "ok") {
    return `The check of who started it answered \`${params.trigger || "nothing"}\`.`;
  }
  if (!params.isEnabled || params.activities.length === 0) {
    return "The settings of this repository switch investigations off.";
  }
  if (!FULL_SHA.test(params.commit)) {
    return "The commit to start from has to be a full SHA, and another repository needs one.";
  }
  if (params.questions.length === 0) {
    return 'There is nothing to investigate: the issue is not a bug, and it has no section "Open questions" with an open question.';
  }
  return params.questions.length > MAX_QUESTIONS
    ? `The issue has ${params.questions.length} open questions, and one run takes at most ${MAX_QUESTIONS}. Split the issue.`
    : "";
}

export function writeInput(directory: string, input: InvestigationInput): void {
  mkdirSync(path.join(directory, "activities"), { recursive: true });
  cpSync(path.join(INSTRUCTIONS, "investigate.md"), path.join(directory, "investigate.md"));
  for (const activity of input.activities) {
    cpSync(
      path.join(INSTRUCTIONS, "activities", `${activity}.md`),
      path.join(directory, "activities", `${activity}.md`),
    );
  }
  const ids = Object.keys(input.questions);
  const schema = {
    type: "object",
    additionalProperties: false,
    required: ids,
    properties: Object.fromEntries(ids.map((id) => [id, { $ref: "#/definitions/answer" }])),
    definitions,
  };
  writeFileSync(path.join(directory, "result.schema.json"), JSON.stringify(schema));
  writeFileSync(path.join(directory, "input.json"), JSON.stringify(input, null, 2));
}

export function chooseCheckout(env: NodeJS.ProcessEnv) {
  const isOther = Boolean(env.OTHER_REPOSITORY);
  return {
    repository: env.OTHER_REPOSITORY || (env.GITHUB_REPOSITORY ?? ""),
    commit: env.OTHER_COMMIT || (isOther ? "" : (env.GITHUB_SHA ?? "")),
  };
}

function main(env: NodeJS.ProcessEnv): void {
  const settings: Settings = JSON.parse(env.CONFIG_JSON ?? "");
  const { activities, sources } = settings.investigation;
  const checkout = chooseCheckout(env);
  const isTrusted = env.TRIGGER_REASON === "ok";
  const issue = isTrusted ? JSON.parse(readFileSync(env.CONTEXT_FILE ?? "", "utf8")) : {};
  const questions = isTrusted ? readQuestions(issue) : [];
  const reason = findReasonNotToStart({
    trigger: env.TRIGGER_REASON ?? "",
    isEnabled: env.IS_ENABLED === "true",
    activities,
    questions,
    commit: checkout.commit,
  });
  if (reason === "") {
    writeInput(env.INPUT_DIR ?? "", {
      ...checkout,
      issue,
      questions: Object.fromEntries(questions.map((text, index) => [`q${index + 1}`, text])),
      activities,
      sources,
      limits: { turns: Number(env.MAX_TURNS), minutes: Number(env.TIMEOUT_MINUTES) },
    });
  }
  writeGithubOutputs({
    start: reason === "",
    reason,
    ...checkout,
    login: chooseLogin(settings, env.METERED_API_KEYS_ENABLED === "true"),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.env);
}
