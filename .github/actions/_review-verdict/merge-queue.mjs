// @ts-check
import { execFileSync } from "node:child_process";

import { isPlainObject } from "#automation-core/types";

export { isPlainObject };

/** @import { Exec, MergeRef, RestResponse } from "./types.ts" */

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
