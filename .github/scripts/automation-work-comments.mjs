import { OUTCOME_COMMENT_MARKER } from "../actions/publish-work-result/work-status.mjs";

const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER"]);
const TRUSTED_BOTS = new Set([
  "github-actions",
  "melodic-automation-lanes",
  "melodic-release",
]);
/** Written by a caller's own triage, and by earlier lanes on issues still open. */
const OTHER_CONTENT_MARKERS =
  /^<!--\s*(?:factory-intake-triage|intake-triage\s+refinement|factory-dossier-summary|factory-work-outcome)(?:\s[^>\r\n]*)?-->/u;
const RECORD_MARKERS =
  /<!--\s*(?:work-item-lease|issue-admission-record|intake-triage\s+(?:admission|verdict)|claude-lane\s+triage-sweep|(?:automation|factory)-work-failure|factory-dossier-failure)\b/iu;

function readActor(actor) {
  return {
    type: actor?.__typename ?? actor?.type ?? "",
    login: String(actor?.login ?? "")
      .trim()
      .replace(/\[bot\]$/iu, "")
      .toLowerCase(),
  };
}

function trustKindOf(author, association) {
  if (author.type === "Bot" && TRUSTED_BOTS.has(author.login)) return "org-bot";
  if (
    author.type === "User" &&
    author.login !== "" &&
    TRUSTED_ASSOCIATIONS.has(association)
  ) {
    return "org-member";
  }
  return "";
}

/** An owner, a member or one of our own lanes. */
export const isTrustedAuthor = (author, association) =>
  trustKindOf(readActor(author), String(association ?? "").toUpperCase()) !==
  "";

/** Text by an outsider as GitHub shows it, with a note where it shows less. */
const asShown = (corePkg, body, bodyText) =>
  corePkg.replaceUnshownText(
    corePkg.replaceHiddenText(body || ""),
    bodyText || "",
  );

/**
 * The title and body for an agent: as GitHub shows them in an outsider's
 * issue, as written in any other.
 */
export function readIssueText(corePkg, issue, current) {
  const { title, body, bodyText } = current ?? {
    ...issue,
    bodyText: issue.body_text,
  };
  return isTrustedAuthor(issue.user, issue.author_association)
    ? { title: title || "", body: body || "" }
    : {
        title: corePkg.stripBiDiControlChars(title || ""),
        body: asShown(corePkg, body, bodyText),
      };
}

/** A comment's text for a triage or investigation agent, by the same rule. */
export const readCommentText = (corePkg, comment) =>
  isTrustedAuthor(
    comment.author ?? comment.user,
    comment.authorAssociation ?? comment.author_association,
  )
    ? comment.body || ""
    : asShown(corePkg, comment.body, comment.bodyText);

/** REST comments carry no editor, so an edited one is dropped. */
function isUneditedOrSelfEdited(comment, author) {
  const edited =
    comment.lastEditedAt === undefined
      ? !comment.updated_at || comment.updated_at !== comment.created_at
      : comment.lastEditedAt !== null;
  if (!edited && !comment.editor) return true;
  const editor = readActor(comment.editor);
  return editor.type === author.type && editor.login === author.login;
}

/**
 * Picks the comments that triage and investigation agents see: those by owners,
 * members, our own lanes and whoever opened the issue.
 */
export function selectReporterContextComments(rawComments, issueAuthor) {
  const reporter = readActor(issueAuthor);
  return rawComments.filter((comment) => {
    if (!comment) return false;
    const author = readActor(comment.author ?? comment.user);
    const isReporter =
      author.login !== "" &&
      author.type === reporter.type &&
      author.login === reporter.login;
    return (
      (isReporter ||
        isTrustedAuthor(
          comment.author ?? comment.user,
          comment.authorAssociation ?? comment.author_association,
        )) &&
      isUneditedOrSelfEdited(comment, author)
    );
  });
}

/**
 * Picks the issue comments the work agent may act on: those by owners and
 * members, and the content our own lanes post. `rawComments` is oldest first.
 */
export function selectWorkContextComments(rawComments, corePkg) {
  const contentMarkers = [
    OUTCOME_COMMENT_MARKER,
    corePkg.formatStickyMarker("work-triage"),
    corePkg.formatStickyMarker("research"),
  ];
  const isLaneContent = (body) => {
    const text = corePkg.stripBiDiControlChars(body).trimStart();
    return (
      !RECORD_MARKERS.test(text) &&
      (OTHER_CONTENT_MARKERS.test(text) ||
        contentMarkers.some((marker) => text.startsWith(marker)))
    );
  };

  const eligible = [];
  for (const comment of rawComments) {
    const actor = comment?.author ?? comment?.user;
    const author = readActor(actor);
    const association = String(
      comment?.authorAssociation ?? comment?.author_association ?? "",
    ).toUpperCase();
    const trustKind = trustKindOf(author, association);
    if (!trustKind || !isUneditedOrSelfEdited(comment, author)) continue;
    let body = String(comment.body ?? "");
    if (trustKind === "org-bot") {
      if (!isLaneContent(body)) continue;
      body = body.replace(/(?:\n---)?\n<sub>.*<\/sub>\s*$/iu, "");
    }
    if (corePkg.sanitizeBoundedWorkItemComment(body) === "") continue;
    eligible.push({
      id: comment.databaseId ?? comment.id ?? null,
      author: actor.login,
      author_type: author.type,
      author_association: association,
      trust_kind: trustKind,
      created_at: comment.createdAt ?? comment.created_at ?? "",
      body,
    });
  }

  const selected = corePkg.selectWorkItemComments(
    eligible
      .map((comment, index) => ({
        id: String(index),
        authorLogin: comment.author,
        authorAssociation: comment.author_association,
        createdAt: comment.created_at,
        body: comment.body,
      }))
      .reverse(),
    {
      trustedBots: eligible
        .filter(({ trust_kind }) => trust_kind === "org-bot")
        .map(({ author }) => author),
    },
  );
  return {
    comments: selected
      .map(({ id, sanitizedBody }) => ({
        ...eligible[Number(id)],
        body: sanitizedBody,
      }))
      .reverse(),
    omittedCount: eligible.length - selected.length,
  };
}
