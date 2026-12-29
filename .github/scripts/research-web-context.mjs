import {
  isTrustedAuthor,
  isTrustedPerson,
  isUntrustedFeedbackBody,
  selectReporterContextComments,
} from "./automation-work-comments.mjs";
import { fetchIssueCommentsByRest, withBoundedRetry } from "./automation-work-queue.mjs";

const EDITORS = "userContentEdits(first: 100) { totalCount nodes { editor { __typename } } }";
const HISTORY_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      ${EDITORS}
      timelineItems(first: 100, itemTypes: [RENAMED_TITLE_EVENT]) {
        filteredCount
        nodes { ... on RenamedTitleEvent { actor { __typename } } }
      }
      comments(last: 100) { nodes { databaseId ${EDITORS} } }
    }
  }
}`;

const onlyPeople = (count, actors) =>
  Array.isArray(actors) &&
  actors.length === count &&
  actors.every((actor) => actor?.__typename === "User");

const editedByPeople = (edits) =>
  onlyPeople(
    edits?.totalCount,
    edits?.nodes?.map((edit) => edit?.editor),
  );

const renamedByPeople = (events) =>
  onlyPeople(
    events?.filteredCount,
    events?.nodes?.map((event) => event?.actor),
  );

const postedByApp = (item) => item?.performed_via_github_app !== null;

async function selectPeopleText({ github, repo, issue, comments, trustedList }) {
  const posted = await fetchIssueCommentsByRest(github, repo, issue.number);
  // Why: the edits are read after the text, so an edit in between is seen.
  const history = (
    await withBoundedRetry(() =>
      github.graphql(HISTORY_QUERY, { owner: repo.owner, repo: repo.repo, number: issue.number }),
    )
  )?.repository?.issue;
  const allowed =
    isTrustedPerson(issue.user, issue.author_association, trustedList) &&
    !postedByApp(issue) &&
    editedByPeople(history?.userContentEdits) &&
    renamedByPeople(history?.timelineItems);
  const isPeopleComment = (comment) =>
    isTrustedPerson(comment.author, comment.authorAssociation, trustedList) &&
    !postedByApp(posted.find(({ id }) => id === comment.databaseId)) &&
    editedByPeople(
      history?.comments?.nodes?.find(({ databaseId }) => databaseId === comment.databaseId)
        ?.userContentEdits,
    );
  return { allowed, comments: comments.filter(isPeopleComment) };
}

/**
 * The one rule for what the research agent may read, because it can send that to any web address.
 * Everywhere: only trusted authors. Outside public repositories: only text that people wrote and
 * edited, because bots quote private code. What cannot be proved is left out.
 */
export async function selectWebContext({
  github,
  repo,
  visibility,
  issue,
  comments,
  corePkg,
  trustedList,
}) {
  const allowed =
    !isUntrustedFeedbackBody(issue.body) &&
    isTrustedAuthor(issue.user, issue.author_association, trustedList);
  const trusted = selectReporterContextComments(comments, issue.user, corePkg, trustedList).filter(
    (comment) =>
      isTrustedAuthor(
        comment.author ?? comment.user,
        comment.authorAssociation ?? comment.author_association,
        trustedList,
      ),
  );
  if (!allowed) return { allowed, comments: [], botText: false };
  if (visibility === "public") return { allowed, comments: trusted, botText: true };
  const people = await selectPeopleText({ github, repo, issue, comments: trusted, trustedList });
  return { ...people, botText: false };
}
