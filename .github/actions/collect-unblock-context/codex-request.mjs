import {
  loadTrustedList,
  trustedListPath,
} from "../check-trusted-trigger/trusted-actors.mjs";

const CODEX_LOGIN = "chatgpt-codex-connector";
const WORKFLOW_BOT_LOGIN = "github-actions";
const OWN_APP_PREFIX = "melodic-";
const MEMBER_ASSOCIATIONS = new Set(["OWNER", "MEMBER"]);
const CODEX_MENTION = /@(?:chatgpt-codex-connector|codex)(?![\w-])/iu;
const LANE_REQUEST =
  /^@codex (?:security )?review\n<!-- automation-codex-(?:code|security)-request:[0-9a-f]{40} -->$/u;

export const CODEX_REQUEST_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      createdAt authorAssociation author { ...Account }
      reviews(first: 100) {
        pageInfo { hasNextPage }
        nodes { submittedAt lastEditedAt authorAssociation body author { ...Account } }
      }
      timelineItems(first: 100, itemTypes: [READY_FOR_REVIEW_EVENT, COMMENT_DELETED_EVENT]) {
        pageInfo { hasNextPage }
        nodes {
          ... on ReadyForReviewEvent { createdAt actor { ...Account } }
          ... on CommentDeletedEvent { deletedCommentAuthor { ...Account } }
        }
      }
    }
  }
}
fragment Account on Actor {
  __typename login
  ... on User { databaseId }
  ... on Bot { databaseId }
}`;

const accountOf = (login, type, id) => ({
  login: String(login || "")
    .replace(/\[bot\]$/iu, "")
    .toLowerCase(),
  isBot: type === "Bot",
  id: id ?? null,
});

const graphqlAccount = (actor) =>
  accountOf(actor?.login, actor?.__typename, actor?.databaseId);

export const isCodex = ({ login, isBot }) => isBot && login === CODEX_LOGIN;

const restPost = (comment) => ({
  account: accountOf(comment.user?.login, comment.user?.type, comment.user?.id),
  association: comment.author_association,
  createdAt: comment.created_at,
  edited: comment.updated_at !== comment.created_at,
  body: comment.body,
});

const reviewPost = (review) => ({
  account: graphqlAccount(review.author),
  association: review.authorAssociation,
  createdAt: review.submittedAt,
  edited: Boolean(review.lastEditedAt),
  body: review.body,
});

function readTrustedAccounts({ posts, core, env }) {
  const members = new Set(
    posts
      .filter(({ association }) => MEMBER_ASSOCIATIONS.has(association))
      .map(({ account }) => account.id),
  );
  const ownApps = new Set();
  try {
    const { humans, logins } = loadTrustedList(trustedListPath(env));
    for (const id of humans) members.add(id);
    for (const [login, id] of logins) {
      if (login.startsWith(OWN_APP_PREFIX)) ownApps.add(id);
    }
  } catch (err) {
    core.warning(`Trusted accounts could not be read: ${err.message || err}`);
  }
  members.delete(null);
  const isMember = ({ isBot, id }) => !isBot && members.has(id);
  const isOwnBot = ({ isBot, login, id }) =>
    isBot && (login === WORKFLOW_BOT_LOGIN || ownApps.has(id));
  return { isMember, isOwnBot };
}

const describe = ({ login, id }) =>
  `${login || "a deleted account"} (id ${id})`;

/** Whether a member, or a lane in its fixed words, asked Codex for a review. */
const isTrustedRequest = ({ account, body }, { isMember, isOwnBot }) =>
  isMember(account)
    ? CODEX_MENTION.test(String(body || ""))
    : isOwnBot(account) && LANE_REQUEST.test(String(body || "").trim());

/** Whether a post asked Codex for a review, or was changed so that nobody can tell. */
function mayBeOutsideRequest(post, trust) {
  if (isCodex(post.account) || trust.isMember(post.account)) return false;
  return CODEX_MENTION.test(String(post.body || ""))
    ? !isTrustedRequest(post, trust)
    : post.edited && !post.account.isBot;
}

function findRefusal({ starts, posts, reviews, deletedAuthors, trust }, at) {
  const before = ({ createdAt }) => !(Date.parse(createdAt) > at);
  const start = starts.find(
    (event) =>
      before(event) &&
      !trust.isMember(event.account) &&
      !trust.isOwnBot(event.account),
  );
  if (start) return `${start.name} by ${describe(start.account)}`;
  const post = posts.find(
    (candidate) => before(candidate) && mayBeOutsideRequest(candidate, trust),
  );
  if (post) return `a comment by ${describe(post.account)}`;
  const deleted = deletedAuthors.find(
    (account) => !account.isBot && !trust.isMember(account),
  );
  if (deleted) return `a deleted comment by ${describe(deleted)}`;
  const previous = Math.max(
    ...reviews
      .filter(({ account }) => isCodex(account))
      .map(({ createdAt }) => Date.parse(createdAt))
      .filter((time) => time < at),
  );
  const asked = [
    ...starts,
    ...posts.filter((candidate) => isTrustedRequest(candidate, trust)),
  ].some((event) => before(event) && Date.parse(event.createdAt) > previous);
  return asked ? "" : "no request since the previous Codex review";
}

async function readRequests({ github, repo, core, prNumber, comments, env }) {
  const { repository } = await github.graphql(CODEX_REQUEST_QUERY, {
    owner: repo.owner,
    repo: repo.repo,
    number: prNumber,
  });
  const { reviews, timelineItems, ...opened } = repository.pullRequest;
  if (reviews.pageInfo.hasNextPage || timelineItems.pageInfo.hasNextPage) {
    throw new Error("the pull request has more than 100 reviews or events");
  }
  const reviewComments = await github.paginate(
    github.rest.pulls.listReviewComments,
    { ...repo, pull_number: prNumber, per_page: 100 },
  );
  const reviewPosts = reviews.nodes.map(reviewPost);
  const posts = [
    ...[...comments, ...reviewComments].map(restPost),
    ...reviewPosts,
  ];
  const opener = {
    name: "the opening of the pull request",
    account: graphqlAccount(opened.author),
    association: opened.authorAssociation,
    createdAt: opened.createdAt,
  };
  const readied = timelineItems.nodes
    .filter((event) => "actor" in event)
    .map(({ actor, createdAt }) => ({
      name: "a ready-for-review event",
      account: graphqlAccount(actor),
      createdAt,
    }));
  return {
    starts: [opener, ...readied],
    posts,
    reviews: reviewPosts,
    deletedAuthors: timelineItems.nodes
      .filter((event) => "deletedCommentAuthor" in event)
      .map((event) => graphqlAccount(event.deletedCommentAuthor)),
    trust: readTrustedAccounts({ posts: [opener, ...posts], core, env }),
  };
}

/**
 * Codex answers whoever asks, so its words count only when a member or one of
 * our own bots asked for the review and nobody else may have.
 */
export function createCodexRequestCheck(options) {
  let requests;
  return async (submittedAt) => {
    const at = Date.parse(submittedAt ?? "");
    if (Number.isNaN(at)) return "the review has no time";
    try {
      requests ??= readRequests(options);
      return findRefusal(await requests, at);
    } catch (err) {
      return `who asked for it could not be read: ${err.message || err}`;
    }
  };
}
