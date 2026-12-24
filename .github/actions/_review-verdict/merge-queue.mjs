import { execFileSync } from "node:child_process";

const MERGE_GROUP_REF_RE = /^(?:refs\/heads\/)?gh-readonly-queue\/(.+)\/pr-([0-9]+)-[0-9a-f]{40}$/u;

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isPositiveInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function parseMergeGroupRef(ref) {
  const match = MERGE_GROUP_REF_RE.exec(String(ref ?? ""));
  if (!match) return null;
  return { branch: match[1], ownPr: Number(match[2]) };
}

function isValidQueueNode(node) {
  return (
    isPlainObject(node) &&
    isPositiveInt(node.position) &&
    isPlainObject(node.pullRequest) &&
    isPositiveInt(node.pullRequest.number)
  );
}

export function readQueueNodes(queuePayload) {
  if (!isPlainObject(queuePayload) || (queuePayload.errors?.length ?? 0) > 0) {
    return null;
  }
  const entries = queuePayload.data?.repository?.mergeQueue?.entries;
  if (!isPlainObject(entries) || !Array.isArray(entries.nodes)) return null;
  if (
    !Number.isInteger(entries.totalCount) ||
    entries.totalCount < 0 ||
    entries.totalCount !== entries.nodes.length ||
    !entries.nodes.every(isValidQueueNode)
  ) {
    return null;
  }
  return entries.nodes;
}

export function extractQueueScope(queuePayload, ownPr, checkUpstream = true) {
  const nodes = readQueueNodes(queuePayload);
  if (nodes === null) return null;
  const ownMatches = nodes.filter((n) => n.pullRequest.number === ownPr);
  if (ownMatches.length !== 1) return null;
  const ownPos = ownMatches[0].position;
  const filtered = checkUpstream ? nodes.filter((n) => n.position <= ownPos) : ownMatches;
  return {
    ownPos,
    entries: filtered.sort(
      (a, b) => a.position - b.position || a.pullRequest.number - b.pullRequest.number,
    ),
  };
}

export function flattenPages(pages) {
  if (!Array.isArray(pages) || pages.length === 0) return [];
  return Array.isArray(pages[0]) ? pages.flat() : pages;
}

export function ghRest(endpoint, { paginate = false } = {}, exec = {}) {
  const args = ["api", endpoint];
  if (paginate) args.push("--paginate", "--slurp");
  const out = execFileSync("gh", args, {
    ...exec,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return JSON.parse(out);
}

function failedAnswer(error) {
  const [reason] = String(error.stderr || error.message)
    .trim()
    .split("\n", 1);
  return { errors: [{ message: reason }] };
}

export function ghGraphql(query, vars) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [key, val] of Object.entries(vars)) {
    args.push("-f", `${key}=${val}`);
  }
  try {
    const out = execFileSync("gh", args, {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    return JSON.parse(out);
  } catch (error) {
    return failedAnswer(error);
  }
}
