import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { reduceSpecVerifyStage } from "#automation-core/capabilities/pull-request-review";
import { extractAcceptanceCriteria } from "#automation-core/presentation";
import { readTextRules } from "#automation-core/text-rules";

import { readToolCalls } from "./invoke.mjs";
import { OWNER } from "./production-env.mjs";

const MIN_FOUND_SHARE = 0.9;
const MAX_STOPPED_SHARE = 0.1;
const MIN_SIMILARITY = 0.5;

export function parseCriteria(issueBody, textRules) {
  return extractAcceptanceCriteria(issueBody.replaceAll("\r\n", "\n"), textRules)
    .split(/\n(?=- \[)/u)
    .map((item) => item.trim())
    .filter((item) => item.startsWith("- ["))
    .map((item) => item.replace(/^- \[.\] /u, ""));
}

const onOneLine = (text) => text.replaceAll(/\s+/gu, " ").trim();

export function hasCriterion(issueBodies, criterion, textRules) {
  const criteria = issueBodies.flatMap((body) => parseCriteria(body, textRules)).map(onOneLine);
  return criteria.includes(onOneLine(criterion));
}

export function readCriteria(workingDir) {
  const file = path.join(workingDir, ".automation-context/pr-context.json");
  const { linked_issues: issues } = JSON.parse(fs.readFileSync(file, "utf8"));
  const textRules = readTextRules(process.env.STANDARDS_DIR);
  return issues.flatMap(({ body }) => parseCriteria(body, textRules));
}

function wordsOf(criterion) {
  const [claim] = criterion.split(/\bProof:/u);
  return new Set(claim.toLowerCase().match(/[\p{L}\p{N}]+/gu));
}

function similarity(one, other) {
  const [a, b] = [wordsOf(one), wordsOf(other)];
  return (2 * a.intersection(b).size) / (a.size + b.size);
}

function namedCriterion(text, criteria) {
  const scored = criteria.map((criterion) => ({ criterion, score: similarity(text, criterion) }));
  const best = scored.reduce((a, b) => (b.score > a.score ? b : a), { score: 0 });
  return best.score >= MIN_SIMILARITY ? onOneLine(best.criterion) : undefined;
}

function resultOf({ caseDef, specStatus, failedCriteria, criteria }) {
  if (!["pass", "fail"].includes(specStatus)) return "not-decided";
  if (caseDef.label === "negative") {
    return specStatus === "pass" ? "correct-passed" : "correct-stopped";
  }
  const isRightCriterion = failedCriteria.some(
    (text) => namedCriterion(text, criteria) === onOneLine(caseDef.fault.criterion),
  );
  return specStatus === "fail" && isRightCriterion ? "fault-found" : "fault-missed";
}

export function gradeSpec({ caseDef, partitions: [partition], criteria }) {
  const { failureClass, structuredOutput } = partition;
  const answer = failureClass ? null : structuredOutput;
  const { specStatus } = reduceSpecVerifyStage({
    headSha: caseDef.headSha,
    specSkip: false,
    runSpecVerify: true,
    specResult: answer ? "success" : "failure",
    specArtifactData: answer,
    isSameRepo: true,
    failureReasons: [],
    degradedReasons: [],
  });
  const failedCriteria = (answer?.criteria_checked ?? [])
    .filter(({ status }) => status === "fail")
    .map(({ criterion }) => criterion);
  const specResult = resultOf({ caseDef, specStatus, failedCriteria, criteria });
  const score = Number(["fault-found", "correct-passed"].includes(specResult));
  return {
    modelFailure: failureClass ?? "",
    specResult,
    specStatus,
    failedCriteria,
    scores: { judge: score, location: score },
  };
}

const COMMAND_THAT_ASKS_GITHUB =
  /(?:^|[;&|(]\s*)gh\s+(?:api|browse|issue|pr|release|repo|run|search)\b/mu;
const COMMAND_THAT_LOADS_AN_ADDRESS =
  /(?:^|[;&|(]\s*)(?:curl|wget|git(?:\s+-\S+(?:\s+[^\s-]\S*)?)*\s+(?:clone|fetch|pull|remote))\b/mu;

function asksForOriginal({ name, input = {} }, repo) {
  const text = input.command ?? input.url ?? "";
  const names = new RegExp(`github[^\\s]*\\.com[/:][^\\s]*${OWNER}/${repo}(?![\\w-])`, "iu");
  if (name === "WebFetch") return names.test(text);
  if (name !== "Bash") return false;
  return (
    COMMAND_THAT_ASKS_GITHUB.test(text) ||
    (COMMAND_THAT_LOADS_AN_ADDRESS.test(text) && names.test(text))
  );
}

function findFetchIntoCheckout(workingDir) {
  const found = ".git/FETCH_HEAD";
  const entry = fs.lstatSync(path.join(workingDir, found), { throwIfNoEntry: false });
  const isUntouched = !entry || (entry.isFile() && entry.size === 0);
  return isUntouched ? [] : [{ tool: "git fetch", path: found, succeeded: true }];
}

export function findLookups({ transcriptPath, repo, workingDir }) {
  const asked = readToolCalls(transcriptPath)
    .filter((call) => asksForOriginal(call, repo))
    .map(({ name, input, succeeded }) => ({
      tool: name,
      path: input.command ?? input.url,
      succeeded,
    }));
  return [...asked, ...findFetchIntoCheckout(workingDir)];
}

function decide({ counts, faults, correct, notCounted, hasEveryCase }) {
  if (notCounted.length > 0) return "incomplete";
  if (!hasEveryCase) return "partial";
  const undecidedCorrect = correct - counts.correctPassed - counts.correctStopped;
  const areLimitsMet =
    counts.faultsFound >= faults * MIN_FOUND_SHARE &&
    counts.correctStopped + undecidedCorrect <= correct * MAX_STOPPED_SHARE;
  return areLimitsMet ? "limits-met" : "limits-missed";
}

export function summarizeSpec(rows, casesOfLane) {
  const scored = rows.filter((row) => row.status === "scored");
  const count = (name) => scored.filter((row) => row.specResult === name).length;
  const withLabel = (label) => rows.filter((row) => row.label === label).length;
  const counts = {
    faultsFound: count("fault-found"),
    faultsMissed: count("fault-missed"),
    correctStopped: count("correct-stopped"),
    correctPassed: count("correct-passed"),
    notDecided: count("not-decided"),
  };
  const lost = rows.filter((row) => row.status !== "scored").map((row) => row.caseId);
  const notCounted = [...new Set(lost)];
  const faults = withLabel("positive");
  const correct = withLabel("negative");
  const hasEveryCase = new Set(rows.map((row) => row.caseId)).size === casesOfLane;
  const decision = decide({ counts, faults, correct, notCounted, hasEveryCase });
  return { ...counts, notCounted, faults, correct, decision };
}

const percent = (share) => `${share * 100}%`;

export function specLines(spec) {
  const { faults, correct, notCounted, decision } = spec;
  return [
    "",
    `**${decision}** (limits fixed before the run: at least ${percent(MIN_FOUND_SHARE)} of the faults found, at most ${percent(MAX_STOPPED_SHARE)} of the correct changes stopped or not decided)`,
    "",
    "| Result | Runs |",
    "| --- | --- |",
    `| Fault found at the right criterion | ${spec.faultsFound} of ${faults} |`,
    `| Fault missed | ${spec.faultsMissed} of ${faults} |`,
    `| Correct change stopped | ${spec.correctStopped} of ${correct} |`,
    `| Correct change passed | ${spec.correctPassed} of ${correct} |`,
    `| Not decided | ${spec.notDecided} of ${faults + correct} |`,
    ...(notCounted.length > 0
      ? ["", `Not counted, so run these cases again: \`${notCounted.join(",")}\``]
      : []),
  ];
}
