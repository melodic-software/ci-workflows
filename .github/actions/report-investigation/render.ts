import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  sanitizeInlineText,
  sanitizeMultilineText,
  stripBiDiControlChars,
} from "#automation-core/presentation";
import {
  compileSchemaFromFile,
  redactSensitiveTokens,
  writeGithubOutputs,
} from "#automation-core/runtime";

import type { InvestigationInput } from "../build-investigation-input/prepare.ts";
import { readRequired } from "../build-investigation-input/required-env.ts";

const EVIDENCE_IN_COMMENT = 3;
const NO_RESULT =
  "The agent did not start, stopped before the end, or returned no result. The job `Answer Questions` of the run shows which.";

type Evidence = { readonly shows: string } & (
  | { readonly kind: "code"; readonly path: string; readonly line: number }
  | { readonly kind: "command"; readonly command: string; readonly output: string }
  | { readonly kind: "file"; readonly name: string; readonly content: string }
  | { readonly kind: "source"; readonly url: string; readonly date: string }
);

interface Answer {
  readonly result: "answered" | "inconclusive" | "blocked";
  readonly reason: string;
  readonly answer: string;
  readonly evidence: readonly Evidence[];
  readonly needs_person: string | null;
}

type Answers = Readonly<Record<string, Answer>>;
type Outcome = { readonly reason: string } | { readonly reason: ""; readonly answers: Answers };
type Origin = Pick<InvestigationInput, "repository" | "commit" | "questions">;

export function readOutcome(params: {
  readonly notStarted: string;
  readonly agentResult: string;
  readonly inputDir: string;
  readonly resultFile: string;
}): Outcome {
  if (params.notStarted !== "") return { reason: params.notStarted };
  if (params.agentResult !== "success") return { reason: NO_RESULT };
  const text = readFileSync(params.resultFile, "utf8");
  let answers: Answers;
  try {
    answers = JSON.parse(text);
  } catch {
    return { reason: "The agent returned a result that is not JSON." };
  }
  const validate = compileSchemaFromFile(path.join(params.inputDir, "result.schema.json"));
  if (validate(answers)) return { reason: "", answers };
  const [first] = validate.errors ?? [];
  const problem = `${String(first?.instancePath ?? "")} ${String(first?.message ?? "")}`;
  return {
    reason: `The result of the agent does not have the agreed format: ${sanitizeInlineText(problem)}.`,
  };
}

// Why: the secret scan refuses a text that names the home folder of a person.
const HOME_FOLDER =
  /((?:^|[^\w.~}$/@-]|file:\/\/)(?:\/mnt)?(?:\/[a-z])?\/(?:home|Users)\/|\b[A-Za-z]:[\\/]+[Uu]sers[\\/]+|\\home\\+)[\p{L}\p{N}_][\p{L}\p{N}_.@+~-]*(?:(?: [\p{L}\p{N}_.@+~'()&-]+){1,3}(?=[\\/]))?/gmu;

export function hideHomeFolders(text: string): string {
  return text.replace(HOME_FOLDER, "$1[user]");
}

const inCode = (text: string) => `\`${sanitizeInlineText(text).replaceAll("`", "'")}\``;

function inFence(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/gu)].map(([run]) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${redactSensitiveTokens(stripBiDiControlChars(text))}\n${fence}`;
}

function describeEvidence(evidence: Evidence, { repository, commit }: Origin): string {
  const shows = sanitizeInlineText(evidence.shows);
  switch (evidence.kind) {
    case "code": {
      const file = evidence.path.split("/").map(encodeURIComponent).join("/");
      const link = `https://github.com/${repository}/blob/${commit}/${file}#L${evidence.line}`;
      return `[${inCode(`${evidence.path}:${evidence.line}`)}](${link}): ${shows}`;
    }
    case "command":
      return `${inCode(evidence.command)}: ${shows}`;
    case "file":
      return `${inCode(evidence.name)}, in the artifact: ${shows}`;
    case "source":
      return `<${evidence.url}> (${evidence.date}): ${shows}`;
  }
}

const titleOf = (answer: Answer) => `${answer.result[0]?.toUpperCase()}${answer.result.slice(1)}`;

export function renderComment(answers: Answers, origin: Origin, evidenceName: string): string {
  const all = Object.entries(answers);
  const answered = all.filter(([, { result }]) => result === "answered").length;
  const parts = all.map(([id, answer]) => {
    const hidden = answer.evidence.length - EVIDENCE_IN_COMMENT;
    return [
      `#### ${sanitizeInlineText(origin.questions[id] ?? id).slice(0, 300)}`,
      `**${titleOf(answer)}.** ${sanitizeMultilineText(answer.answer)}`.trim(),
      `**Reason:** ${sanitizeInlineText(answer.reason)}`,
      ...(answer.needs_person === null
        ? []
        : [`**Needs a person:** ${sanitizeInlineText(answer.needs_person)}`]),
      [
        ...(answer.evidence.length === 0 ? ["**Evidence:** none"] : []),
        ...answer.evidence
          .slice(0, EVIDENCE_IN_COMMENT)
          .map((evidence) => `- ${describeEvidence(evidence, origin)}`),
        ...(hidden > 0 ? [`- ${hidden} more in the artifact`] : []),
      ].join("\n"),
    ]
      .filter(Boolean)
      .join("\n\n");
  });
  return [
    `### Investigation: ${answered} of ${all.length} questions answered`,
    ...parts,
    `Written by an agent that worked alone on ${inCode(origin.repository)} at commit ${inCode(origin.commit.slice(0, 9))}. All evidence, with files and the output of commands, is in the artifact \`${evidenceName}\` of this issue.\n`,
  ].join("\n\n");
}

export function renderEvidence(answers: Answers, origin: Origin): string {
  const parts = Object.entries(answers).flatMap(([id, answer], index) => [
    `## ${index + 1}. ${titleOf(answer)}`,
    sanitizeMultilineText(origin.questions[id] ?? id),
    ...answer.evidence.flatMap((evidence) => [
      `### ${sanitizeInlineText(evidence.shows)}`,
      describeEvidence(evidence, origin),
      ...(evidence.kind === "command" ? [inFence(evidence.output)] : []),
      ...(evidence.kind === "file" ? [inFence(evidence.content)] : []),
    ]),
  ]);
  return `${["# Evidence of the investigation", ...parts].join("\n\n")}\n`;
}

function main(env: NodeJS.ProcessEnv): void {
  const inputDir = readRequired(env, "INPUT_DIR");
  const outcome = readOutcome({
    notStarted:
      env.IS_STARTED === "true"
        ? ""
        : env.NOT_STARTED_REASON || "The job `Prepare` of the run stopped with an error.",
    agentResult: env.AGENT_RESULT ?? "",
    inputDir,
    resultFile: readRequired(env, "RESULT_FILE"),
  });
  const answers = "answers" in outcome ? outcome.answers : {};
  const evidenceName = `investigation-evidence-${readRequired(env, "GITHUB_RUN_ID")}.md`;
  if ("answers" in outcome) {
    const origin: Origin = JSON.parse(readFileSync(path.join(inputDir, "input.json"), "utf8"));
    const directory = readRequired(env, "OUTPUT_DIR");
    mkdirSync(directory, { recursive: true });
    const write = (name: string, text: string) =>
      writeFileSync(path.join(directory, name), hideHomeFolders(text));
    write("comment.md", renderComment(answers, origin, evidenceName));
    write(evidenceName, renderEvidence(answers, origin));
  }
  writeGithubOutputs({
    reason: outcome.reason,
    "evidence-name": evidenceName,
    "needs-person": Object.values(answers).some((answer) => answer.needs_person !== null),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.env);
}
