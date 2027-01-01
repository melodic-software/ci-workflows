// @ts-check
import { execFileSync } from "node:child_process";

import { isPlainObject } from "#automation-core/types";

export { isPlainObject };

/** @import { Exec, GraphAnswer, MergeRef, QueueNode, RestResponse, ReviewItem } from "./types.ts" */

const MERGE_GROUP_REF_RE = /^(?:refs\/heads\/)?gh-readonly-queue\/(.+)\/pr-([0-9]+)-[0-9a-f]{40}$/u;

/** @param {unknown} value @returns {value is number} */
export function isPositiveInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/** @param {unknown} ref @returns {MergeRef | null} */
export function parseMergeGroupRef(ref) {
  const match = MERGE_GROUP_REF_RE.exec(String(ref ?? ""));
  if (!match) return null;
  return { branch: match[1] ?? "", ownPr: Number(match[2]) };
}

/** @param {unknown} node @returns {node is QueueNode} */
function isValidQueueNode(node) {
  return (
    isPlainObject(node) &&
    isPositiveInt(node.position) &&
    isPlainObject(node.pullRequest) &&
    isPositiveInt(node.pullRequest.number)
  );
}

/** @param {GraphAnswer} queuePayload @returns {QueueNode[] | null} */
export function readQueueNodes(queuePayload) {
  if (!isPlainObject(queuePayload) || (queuePayload.errors?.length ?? 0) > 0) {
    return null;
  }
  const entries = queuePayload.data?.repository?.mergeQueue?.entries;
  if (!isPlainObject(entries) || !Array.isArray(entries.nodes)) return null;
  if (
    !Number.isInteger(entries.totalCount) ||
    (entries.totalCount ?? 0) < 0 ||
    entries.totalCount !== entries.nodes.length ||
    !entries.nodes.every(isValidQueueNode)
  ) {
    return null;
  }
  return entries.nodes;
}

/** @param {QueueNode[]} nodes @returns {nodes is [QueueNode]} */
const hasOneMatch = (nodes) => nodes.length === 1;

/** @param {GraphAnswer} queuePayload @param {number} ownPr */
export function extractQueueScope(queuePayload, ownPr, checkUpstream = true) {
  const nodes = readQueueNodes(queuePayload);
  if (nodes === null) return null;
  const ownMatches = nodes.filter((n) => n.pullRequest.number === ownPr);
  if (!hasOneMatch(ownMatches)) return null;
  const ownPos = ownMatches[0].position;
  const filtered = checkUpstream ? nodes.filter((n) => n.position <= ownPos) : ownMatches;
  return {
    ownPos,
    entries: filtered.sort(
      (a, b) => a.position - b.position || a.pullRequest.number - b.pullRequest.number,
    ),
  };
}

/** @param {RestResponse} pages @returns {ReviewItem[]} */
export function flattenPages(pages) {
  return Array.isArray(pages) ? pages.flat() : [];
}

/**
 * @param {string} endpoint
 * @param {{ paginate?: boolean }} [options]
 * @param {Exec} [exec]
 * @returns {RestResponse}
 */
export function ghRest(endpoint, { paginate = false } = {}, exec = {}) {
  const args = ["api", endpoint];
  if (paginate) args.push("--paginate", "--slurp");
  const out = execFileSync("gh", args, { ...exec, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  return JSON.parse(out);
}

/** @param {unknown} error */
function failedAnswer(error) {
  const failure = isPlainObject(error) ? error : {};
  const [reason] = String(failure.stderr || failure.message)
    .trim()
    .split("\n", 1);
  return { errors: [{ message: reason }] };
}

/** @param {string} query @param {Record<string, string | string[] | undefined>} vars @returns {GraphAnswer} */
export function ghGraphql(query, vars) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [key, val] of Object.entries(vars)) {
    const fields = Array.isArray(val) ? val.map((item) => `${key}[]=${item}`) : [`${key}=${val}`];
    for (const field of fields) args.push("-f", field);
  }
  try {
    const out = execFileSync("gh", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    return JSON.parse(out);
  } catch (error) {
    return failedAnswer(error);
  }
}
