// @ts-check
import process from "node:process";

import { CONFIG_DISCOVERY_PATHS, loadConfig } from "#automation-core/config";

/** @import { Reader } from "./types.ts" */

const UNREADABLE_IN_PRIVATE = new Set([403, 404]);

/** @param {unknown} error */
const statusOf = (error) =>
  typeof error === "object" && error !== null && "status" in error ? Number(error.status) : 0;

/** @param {Reader & { isPrivate: boolean }} params */
async function readDefaultBranchConfig({ request, repository, isPrivate }) {
  for (const sourcePath of CONFIG_DISCOVERY_PATHS) {
    try {
      const response = await request(
        `/repos/${repository}/contents/${sourcePath}`,
        "application/vnd.github.raw+json",
      );
      return { jsonText: await response.text(), sourcePath };
    } catch (error) {
      const status = statusOf(error);
      if (status !== 404 && !(isPrivate && UNREADABLE_IN_PRIVATE.has(status))) throw error;
    }
  }
  return null;
}

/** @param {Reader & { isPrivate: boolean }} params */
export async function readDependabotReviewsPerDay(params) {
  const found = await readDefaultBranchConfig(params);
  if (!found && params.isPrivate) {
    process.stdout.write(
      "::warning::automation.json of this private repository was not read, so the default daily limit for Dependabot reviews applies. Fix, when the file sets reviewPolicy.dependabotReviewsPerDay: let the job that resolves the Dependabot review read contents. Not a fix: a second place for the limit.\n",
    );
  }
  return loadConfig(found ?? {}).reviewPolicy.dependabotReviewsPerDay;
}
