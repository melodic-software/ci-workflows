import type {
  CoverageGap,
  UnattendedMergeDemotion,
} from "../../shared/types.ts";
import type { GitHubEtagClient } from "./github-etag-client.ts";
import { extractUnattendedMergeDemotion } from "./github-payload-slim.ts";

const MAX_READY_ISSUE_PAGES = 5;

const GRAPHQL_OPEN_READY_ISSUES_QUERY = `
query MonitorOpenReadyIssues($owner: String!, $repo: String!, $endCursor: String) {
  repository(owner: $owner, name: $repo) {
    issues(states: OPEN, first: 100, after: $endCursor, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        url
        createdAt
        body
        issueFieldValues(first: 10) {
          pageInfo { hasNextPage }
          nodes {
            ... on IssueFieldSingleSelectValue {
              name
              field { ... on IssueFieldSingleSelect { name } }
            }
          }
        }
      }
    }
  }
}`;

interface GraphqlIssuesPageResponse {
  readonly repository?: {
    readonly issues?: {
      readonly pageInfo?: {
        readonly hasNextPage?: unknown;
        readonly endCursor?: unknown;
      } | null;
      readonly nodes?: readonly (GraphqlIssueNode | null)[];
    } | null;
  } | null;
}

export async function fetchOpenIssueSignals(
  client: GitHubEtagClient,
  owner: string,
  repo: string,
  gaps: CoverageGap[],
  onWarning?: (message: string) => void,
): Promise<{
  readonly openReadyIssues: number;
  readonly unattendedMergeDemotions: readonly UnattendedMergeDemotion[];
}> {
  const reasons = new Set<string>();
  if (!client.hasToken || typeof client.postGraphql !== "function") {
    gaps.push({ source: "Issues", reason: "Issue fields unavailable" });
    return { openReadyIssues: 0, unattendedMergeDemotions: Object.freeze([]) };
  }
  let count = 0;
  const seen = new Set<number>();
  const cursors = new Set<string>();
  const demotions: UnattendedMergeDemotion[] = [];
  let endCursor: string | null = null;
  try {
    for (let page = 0; page < MAX_READY_ISSUE_PAGES; page += 1) {
      const gqlIssues: GraphqlIssuesPageResponse =
        await client.postGraphql<GraphqlIssuesPageResponse>(
          GRAPHQL_OPEN_READY_ISSUES_QUERY,
          { owner, repo, endCursor },
        );
      const issues = gqlIssues?.repository?.issues;
      const nodes = issues?.nodes;
      if (!Array.isArray(nodes)) {
        reasons.add("Missing issue page");
        break;
      }
      for (const node of nodes) {
        if (typeof node?.number === "number") {
          if (seen.has(node.number)) {
            reasons.add("Duplicate issue across pages");
            continue;
          }
          seen.add(node.number);
        } else reasons.add("Missing issue identity");
        const fields = node?.issueFieldValues;
        if (!Array.isArray(fields?.nodes))
          reasons.add("Issue fields unavailable");
        else if (
          typeof fields.pageInfo?.hasNextPage === "boolean"
            ? fields.pageInfo.hasNextPage
            : fields.nodes.length >= 10
        )
          reasons.add("Only the first 10 issue fields were read");
        if (isGraphqlIssueAgentReady(node)) count += 1;
        const demotion = extractUnattendedMergeDemotion(node);
        if (demotion) demotions.push(demotion);
      }
      const pageInfo = issues?.pageInfo;
      const hasNextPage =
        typeof pageInfo?.hasNextPage === "boolean" && pageInfo.hasNextPage;
      const nextCursor =
        typeof pageInfo?.endCursor === "string" && pageInfo.endCursor !== ""
          ? pageInfo.endCursor
          : null;
      if (!hasNextPage) {
        if (typeof pageInfo?.hasNextPage !== "boolean")
          reasons.add("Missing issue page information");
        break;
      }
      if (!nextCursor || cursors.has(nextCursor)) {
        reasons.add("Missing or repeated issue cursor");
        break;
      }
      if (page + 1 === MAX_READY_ISSUE_PAGES)
        reasons.add("Issue limit reached (500)");
      cursors.add(nextCursor);
      endCursor = nextCursor;
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    onWarning?.(`agent-ready issues fetch failed: ${msg}`);
    reasons.add("Issue request failed");
  }
  for (const reason of reasons)
    gaps.push({
      source: "Issues",
      reason: `${reason} · ${seen.size} issues read`,
    });
  return {
    openReadyIssues: count,
    unattendedMergeDemotions: Object.freeze(demotions),
  };
}

interface GraphqlIssueNode {
  readonly number?: unknown;
  readonly title?: unknown;
  readonly url?: unknown;
  readonly createdAt?: unknown;
  readonly body?: unknown;
  readonly issueFieldValues?: {
    readonly nodes?: readonly ({
      readonly name?: unknown;
      readonly field?: { readonly name?: unknown } | null;
    } | null)[];
  } | null;
}

function isGraphqlIssueAgentReady(node: GraphqlIssueNode | null): boolean {
  if (!node || typeof node !== "object") return false;
  const fields = node.issueFieldValues?.nodes ?? [];
  for (const fieldVal of fields) {
    const fieldName =
      typeof fieldVal?.field?.name === "string"
        ? fieldVal.field.name.trim().toLowerCase()
        : "";
    const optionName =
      typeof fieldVal?.name === "string"
        ? fieldVal.name.trim().toLowerCase()
        : "";
    if (fieldName === "work status" && optionName === "agent-ready") {
      return true;
    }
  }
  return false;
}
