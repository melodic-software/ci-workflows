import { sanitizeInlineText, sanitizeMultilineText } from "#shared/presentation/index.ts";

import { isUnblockVerificationRejected } from "./verification-gate.ts";

const MAX_ANSWER_CHARS = 2000;

export interface SubmittedReviewThread {
  readonly id: string;
  readonly path: string;
  readonly line?: number | undefined;
  readonly body: string;
}

export interface SubmittedReview {
  readonly id: string;
  readonly body: string;
  readonly threads: readonly SubmittedReviewThread[];
}

export interface ReviewRound {
  readonly status: string;
  readonly hasPatch: boolean;
  readonly pushedSha: string;
  readonly headSha: string;
  readonly output: Readonly<Record<string, unknown>>;
}

export interface ReviewAnswer {
  readonly id: string;
  readonly reply: string;
}

export function describeSubmittedReview({ body, threads }: SubmittedReview): string {
  const comments = threads.map(
    ({ id, path, line, body: text }) =>
      `### Thread ${sanitizeInlineText(id)} (${sanitizeInlineText(line === undefined ? path : `${path}:${line}`)})\n${sanitizeMultilineText(text)}`,
  );
  return [body.trim() === "" ? "" : sanitizeMultilineText(body), ...comments]
    .filter((part) => part !== "")
    .join("\n\n");
}

function findSettlingCommit({ hasPatch, pushedSha, headSha, output }: ReviewRound): string {
  if (pushedSha !== "") return pushedSha;
  const claimsChanges = Array.isArray(output.changed_files) && output.changed_files.length > 0;
  const isRejected = isUnblockVerificationRejected({
    verificationPassed: output.verification_passed,
    hasPatch,
  });
  return hasPatch || claimsChanges || isRejected ? "" : headSha;
}

function readAgentAnswer(output: ReviewRound["output"], id: string) {
  const answers: readonly unknown[] = Array.isArray(output.review_answers)
    ? output.review_answers
    : [];
  const found = answers.find(
    (answer): answer is Readonly<Record<string, unknown>> =>
      typeof answer === "object" && answer !== null && "id" in answer && answer.id === id,
  );
  const reply = sanitizeMultilineText(String(found?.reply ?? ""), MAX_ANSWER_CHARS).trim();
  return { settled: found?.settled === true, reply };
}

export function planReviewAnswers(
  threads: readonly SubmittedReviewThread[],
  round: ReviewRound,
): readonly ReviewAnswer[] {
  const commit = findSettlingCommit(round);
  return threads.map(({ id }) => {
    const { settled, reply } = readAgentAnswer(round.output, id);
    if (reply === "") {
      return {
        id,
        reply: `Not settled: the round ended as \`${round.status}\` without an answer to this comment.`,
      };
    }
    if (!settled) return { id, reply: `Not settled: ${reply}` };
    return {
      id,
      reply:
        commit === ""
          ? `Not settled: the round ended as \`${round.status}\` without a verified change on the branch.`
          : `Settled in ${commit}: ${reply}`,
    };
  });
}
