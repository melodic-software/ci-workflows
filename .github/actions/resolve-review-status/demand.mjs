// @ts-check
import {
  APPROVAL_DEMANDS,
  findApprovalDemand,
  isTrustedAutomationBotComment,
} from "#automation-core/code-hosting";

import { hasRequiredReviewer } from "../../scripts/find-approval-environment.mjs";
import { readAll } from "../resolve-pr-review-trigger/eligibility.mjs";
import { APPROVAL_ENVIRONMENT } from "./approval.mjs";

/** @import { ApprovalDemand } from "#automation-core/code-hosting" */
/** @import { CommentActor, CommentChanges, CommitStatus, ReportRequest } from "./types.ts" */

const CHANGED_COMMENTS = `
  query ChangedComments($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        comments(last: 100) {
          nodes {
            lastEditedAt
            author { __typename login }
            editor { __typename login ... on User { databaseId } }
          }
        }
        timelineItems(last: 100, itemTypes: [COMMENT_DELETED_EVENT]) {
          nodes {
            ... on CommentDeletedEvent {
              createdAt
              deletedCommentAuthor { __typename login }
              actor { __typename login ... on User { databaseId } }
            }
          }
        }
      }
    }
  }
`;

/** @param {CommentActor | null} author */
const isOwn = (author) => isTrustedAutomationBotComment({ author });

/** @param {ReportRequest} params @param {number} number @returns {Promise<ApprovalDemand | undefined>} */
async function findChangedComment({ graphql, repository, trustedPeople }, number) {
  const [owner, name] = repository.split("/");
  /** @type {CommentChanges} */
  const data = await graphql(CHANGED_COMMENTS, { owner, name, number });
  const { comments, timelineItems } = data.repository.pullRequest;
  const changes = [
    ...comments.nodes.map(({ author, editor, lastEditedAt }) => ({
      author,
      actor: editor,
      at: lastEditedAt,
    })),
    ...timelineItems.nodes.map(({ deletedCommentAuthor, actor, createdAt }) => ({
      author: deletedCommentAuthor,
      actor,
      at: createdAt,
    })),
  ];
  const createdAt = changes
    .filter(
      ({ author, actor }) =>
        isOwn(author) && !isOwn(actor) && !trustedPeople.has(actor?.databaseId ?? 0),
    )
    .flatMap(({ at }) => at ?? [])
    .toSorted()
    .at(-1);
  return createdAt === undefined
    ? undefined
    : { source: "changed-comment", reason: APPROVAL_DEMANDS["changed-comment"], createdAt };
}

/**
 * The approval environment of this repository, or an empty string when nobody can be asked there.
 * @param {ReportRequest} params @returns {Promise<string>}
 */
export async function findEnvironment({ request, repository, approvalEnvironment }) {
  const name = approvalEnvironment || APPROVAL_ENVIRONMENT;
  try {
    const route = `/repos/${repository}/environments/${encodeURIComponent(name)}`;
    return hasRequiredReviewer(await (await request(route)).json()) ? name : "";
  } catch (error) {
    if (typeof error === "object" && error && "status" in error && error.status === 404) return "";
    throw error;
  }
}

/** @param {ReportRequest} params @param {number} number @param {{ canAsk: boolean }} options */
export async function readDemand(params, number, { canAsk }) {
  const { request, repository } = params;
  const comments = await readAll(request, `/repos/${repository}/issues/${number}/comments`);
  const written = findApprovalDemand(comments);
  const changed = canAsk ? await findChangedComment(params, number) : undefined;
  return changed && (!written || changed.createdAt > written.createdAt) ? changed : written;
}

/**
 * Whether the last answer of a trusted person on this commit is an approval given after the demand.
 * @param {ApprovalDemand} demand @param {CommitStatus[]} statuses newest first
 * @param {Readonly<Record<"approved" | "rejected", string>>} answers
 */
export function isAnswered(demand, statuses, { approved, rejected }) {
  const answer = statuses.find(
    ({ description }) => description === approved || description === rejected,
  );
  return answer?.description === approved && (answer.created_at ?? "") > demand.createdAt;
}
