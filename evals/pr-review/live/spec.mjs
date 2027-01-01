import fs from "node:fs";
import path from "node:path";

import { reduceSpecVerifyStage } from "#automation-core/capabilities/pull-request-review";

import { readToolCalls } from "./invoke.mjs";

const MIN_FOUND_SHARE = 0.9;
const MAX_STOPPED_SHARE = 0.1;
const OWNER = "melodic-software";

export function parseCriteria(issueBody) {
  const text = issueBody.replaceAll("\r\n", "\n");
  const section = /^#+ .*acceptance criteria.*\n(?<list>[\s\S]*?)(?=\n#+ |$(?![\s\S]))/imu.exec(
    text,
  );
  return (section?.groups.list ?? "")
    .split(/\n(?=- \[)/u)
    .map((item) => item.trim())
    .filter((item) => item.startsWith("- ["))
    .map((item) => item.replace(/^- \[.\] /u, ""));
}

export function readCriteria(workingDir) {
  const file = path.join(workingDir, ".automation-context/pr-context.json");
  const { linked_issues: issues } = JSON.parse(fs.readFileSync(file, "utf8"));
  return issues.flatMap(({ body }) => parseCriteria(body));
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
  return best.criterion;
}

function resultOf({ caseDef, specStatus, failedCriteria, criteria }) {
  if (!["pass", "fail"].includes(specStatus)) return "not-decided";
  if (caseDef.label === "negative") {
    return specStatus === "pass" ? "correct-passed" : "correct-stopped";
  }
  const isRightCriterion = failedCriteria.some(
    (text) => namedCriterion(text, criteria) === caseDef.fault.criterion,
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

const COMMANDS_THAT_ASK_GITHUB = [
  /(?:^|[;&|(]\s*)gh\s+(?:api|browse|issue|pr|release|repo|run|search)\b/mu,
  /(?:^|[;&|(]\s*)git(?:\s+-\S+(?:\s+[^\s-]\S*)?)*\s+(?:fetch|ls-remote|pull)\b/mu,
];

function asksForOriginal({ name, input = {} }, repo) {
  if (!["Bash", "WebFetch"].includes(name)) return false;
  const text = input.command ?? input.url ?? "";
  const names = new RegExp(`github[^\\s]*\\.com[/:][^\\s]*${OWNER}/${repo}(?![\\w-])`, "iu");
  return (
    names.test(text) ||
    (name === "Bash" && COMMANDS_THAT_ASK_GITHUB.some((pattern) => pattern.test(text)))
  );
}

export function findLookups(transcriptPath, repo) {
  return readToolCalls(transcriptPath)
    .filter((call) => asksForOriginal(call, repo))
    .map(({ name, input, succeeded }) => ({
      tool: name,
      path: input.command ?? input.url,
      succeeded,
    }));
}

export function summarizeSpec(rows) {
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
  const notCounted = rows.filter((row) => row.status !== "scored").map((row) => row.caseId);
  const areLimitsMet =
    counts.faultsFound >= withLabel("positive") * MIN_FOUND_SHARE &&
    counts.correctStopped <= withLabel("negative") * MAX_STOPPED_SHARE;
  const decision = areLimitsMet ? "limits-met" : "limits-missed";
  return {
    ...counts,
    notCounted: [...new Set(notCounted)],
    faults: withLabel("positive"),
    correct: withLabel("negative"),
    decision: notCounted.length > 0 ? "incomplete" : decision,
  };
}

const percent = (share) => `${share * 100}%`;

export function specLines(spec) {
  const { faults, correct, notCounted, decision } = spec;
  return [
    "",
    `**${decision}** (limits fixed before the run: at least ${percent(MIN_FOUND_SHARE)} of the faults found, at most ${percent(MAX_STOPPED_SHARE)} of the correct changes stopped)`,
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
