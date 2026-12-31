import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { writeGithubOutputs } from "#automation-core/runtime";
import type { ResolvedAutomationConfig } from "#automation-core/types";

import { type IssueText, readQuestions } from "./questions.ts";
import { readRequired } from "./required-env.ts";
import definitions from "./result.schema.json" with { type: "json" };

const HARNESS = "claude-code";
// Why: with the longest answers, ten questions stay below the limit of GitHub for one comment.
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
  readonly model: string;
  readonly effort: string;
  readonly limits: { readonly turns: number; readonly minutes: number };
}

type Settings = Pick<ResolvedAutomationConfig, "investigation" | "secrets">;

interface Stage {
  readonly enabled: boolean;
  readonly harness: string;
  readonly model: string;
  readonly effort: string;
  readonly maxTurns: number;
  readonly timeoutMinutes: number;
}

// Why: a private repository holds text that an open web could carry away.
export function limitToAllowed(
  { activities, sources }: Settings["investigation"],
  isPublic: boolean,
): Pick<InvestigationInput, "activities" | "sources"> {
  return isPublic && sources.includes("web") && activities.includes("research")
    ? { activities, sources }
    : { activities: activities.filter((name) => name !== "research"), sources: [] };
}

export function chooseCredential({ secrets }: Settings, isPaidAllowed: boolean) {
  return isPaidAllowed && secrets.credentialModes.anthropic === "metered-api-key"
    ? "api-key"
    : "subscription";
}

export function findReasonNotToStart(params: {
  readonly trigger: string;
  readonly isEnabled: boolean;
  readonly harness: string;
  readonly activities: readonly string[];
  readonly questions: readonly string[];
  readonly commit: string;
}): string {
  if (params.trigger !== "ok") {
    return `The run was not allowed to start: \`${params.trigger || "no reason given"}\`.`;
  }
  if (!params.isEnabled || params.activities.length === 0) {
    return "The settings of this repository switch investigations off.";
  }
  if (params.harness !== HARNESS) {
    return `The settings choose the harness \`${params.harness}\`, and an investigation can only use \`${HARNESS}\`.`;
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
  const settings: Settings = JSON.parse(readRequired(env, "CONFIG_JSON"));
  const stage: Stage = JSON.parse(readRequired(env, "STAGE_JSON"));
  const allowed = limitToAllowed(settings.investigation, env.IS_PUBLIC === "true");
  const checkout = chooseCheckout(env);
  const isTrusted = env.TRIGGER_REASON === "ok";
  const issue = isTrusted
    ? JSON.parse(readFileSync(readRequired(env, "CONTEXT_FILE"), "utf8"))
    : {};
  const questions = isTrusted ? readQuestions(issue) : [];
  const reason = findReasonNotToStart({
    trigger: env.TRIGGER_REASON ?? "",
    isEnabled: stage.enabled && settings.investigation.enabled,
    harness: stage.harness,
    activities: allowed.activities,
    questions,
    commit: checkout.commit,
  });
  if (reason === "") {
    writeInput(readRequired(env, "INPUT_DIR"), {
      ...checkout,
      issue,
      questions: Object.fromEntries(questions.map((text, index) => [`q${index + 1}`, text])),
      ...allowed,
      model: stage.model,
      effort: stage.effort,
      limits: { turns: stage.maxTurns, minutes: stage.timeoutMinutes },
    });
  }
  writeGithubOutputs({
    start: reason === "",
    reason,
    ...checkout,
    credential: chooseCredential(settings, env.METERED_API_KEYS_ENABLED === "true"),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.env);
}
