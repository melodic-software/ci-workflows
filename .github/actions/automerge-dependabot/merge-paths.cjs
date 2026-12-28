// @ts-check
"use strict";

const { isDeepStrictEqual } = require("node:util");
const { httpStatus } = require("./http-status.cjs");
const RULES = require("./merge-paths.json");

/** @import { AutomationSettings, ChangedFile, Failure, GitHubClient, ListedPath, PathGroup, PathList, PathRules, RepositoryRef, RepositoryTarget } from "./types.ts" */
/** @typedef {{ github: GitHubClient, repo: RepositoryRef }} Reader */

const NOT_FOUND = 404;
const OWN_LIST = ".github/merge-paths.json";
const WORKFLOW_FILE = /^\.github\/workflows\/[^/]+\.ya?ml$/u;
const ENVIRONMENT = /(?:^|[\s{,"'])environment["']?\s*:/mu;
const ESCAPED_KEY = /"[^"\n]*\\[^"\n]*"\s*:/mu;
/** @type {readonly PathGroup[]} */
const GROUPS = ["owner", "session"];
/** @type {Readonly<Record<string, PathList | undefined>>} */
const LISTED_REPOSITORIES = RULES.repositories;
/** @type {Readonly<Record<string, string>>} */
const WILDCARDS = { "**": ".*", "*": "[^/]*" };

/** @param {string} glob */
const globToRegExp = (glob) =>
  new RegExp(
    `^${glob
      .split(/(\*\*|\*)/u)
      .map((part) => WILDCARDS[part] ?? part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
      .join("")}$`,
    "iu",
  );

/** @param {unknown} value */
const isGlobList = (value) =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string" && entry !== "");

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => value !== null && typeof value === "object";

/** @param {unknown} list @returns {list is PathList} */
function isPathList(list) {
  return (
    isRecord(list) &&
    Object.keys(list).every((key) => GROUPS.some((group) => group === key)) &&
    GROUPS.every((group) => isGlobList(list[group]))
  );
}

/** @param {string} text */
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** @param {Reader & { path: string, ref: string }} file */
async function readText({ github, repo, path, ref }) {
  try {
    const { data } = await github.rest.repos.getContent({
      ...repo,
      path,
      ref,
      mediaType: { format: "raw" },
    });
    return String(data);
  } catch (error) {
    if (httpStatus(error) === NOT_FOUND) return "";
    throw error;
  }
}

/** @param {PathList} list @returns {PathRules} */
function combine(list) {
  /** @param {PathGroup} group */
  const patterns = (group) => [...RULES.everyRepository[group], ...list[group]].map(globToRegExp);
  return {
    owner: patterns("owner"),
    session: patterns("session"),
  };
}

/**
 * The paths that the central job never merges in this repository. This file is public, so a
 * repository that is not public keeps its own list on its default branch.
 * @param {RepositoryTarget} target
 * @returns {Promise<PathRules | Failure>}
 */
async function readPathRules({ github, repo, fullName, branch, isPublic }) {
  const shared = LISTED_REPOSITORIES[fullName.toLowerCase()];
  if (shared || isPublic) {
    return combine(shared ?? { owner: [], session: [] });
  }
  const list = parseJson(await readText({ github, repo, path: OWN_LIST, ref: branch }));
  return isPathList(list) ? combine(list) : { failure: `it has no readable ${OWN_LIST}` };
}

/** @param {unknown} settings @param {string[]} path */
function removeSetting(settings, [key, ...rest]) {
  if (key === undefined || !isRecord(settings)) return;
  if (rest.length > 0) removeSetting(settings[key], rest);
  const emptied = isDeepStrictEqual(settings[key], {}) || rest.length === 0;
  if (emptied) delete settings[key];
}

/** @param {AutomationSettings} settings */
function withoutUnrelated(settings) {
  const copy = structuredClone(settings);
  for (const key of RULES.automationSettings.unrelated) {
    removeSetting(copy, key.split("."));
  }
  return copy;
}

/** @param {AutomationSettings} settings */
function securitySwitches({ checks }) {
  const { mode, tools } = checks?.staticAnalysis ?? {};
  const { security } = RULES.automationSettings;
  return [mode, tools?.["osv-scanner"], ...security.map((name) => checks?.runChecks?.[name])];
}

/** @param {string} before @param {string} after */
function changesReviewSettings(before, after) {
  const [old, next] = [before, after].map((text) => (text === "" ? {} : parseJson(text)));
  if (old === undefined || next === undefined) return true;
  return [withoutUnrelated, securitySwitches].some(
    (read) => !isDeepStrictEqual(read(old), read(next)),
  );
}

/** @param {string[]} names @param {PathRules} rules @returns {ListedPath | null} */
function matchPaths(names, rules) {
  for (const group of GROUPS) {
    const path = names.find((name) => rules[group].some((pattern) => pattern.test(name)));
    if (path) return { path, group };
  }
  return null;
}

/**
 * The first changed path that the central job may not merge, or null. An owner path wins.
 * `files` are the changes from the commit `mergeBase` to `headSha`.
 * @param {Reader & { mergeBase: string, headSha: string, files: ChangedFile[], rules: PathRules }} change
 * @returns {Promise<ListedPath | null>}
 */
async function findListedPath({ github, repo, mergeBase, headSha, files, rules }) {
  const names = files.flatMap((file) =>
    file.previous_filename ? [file.filename, file.previous_filename] : [file.filename],
  );
  const listed = matchPaths(names, rules);
  if (listed?.group === "owner") return listed;
  /** @param {string} path */
  const versions = (path) =>
    Promise.all([
      readText({ github, repo, path, ref: mergeBase }),
      readText({ github, repo, path, ref: headSha }),
    ]);
  for (const path of RULES.automationSettings.paths) {
    if (names.includes(path) && changesReviewSettings(...(await versions(path)))) {
      return { path, group: "session" };
    }
  }
  if (listed) return listed;
  for (const path of names.filter((name) => WORKFLOW_FILE.test(name))) {
    if ((await versions(path)).some((text) => ENVIRONMENT.test(text) || ESCAPED_KEY.test(text))) {
      return { path, group: "session" };
    }
  }
  return null;
}

module.exports = { RULES, findListedPath, isPathList, readPathRules };
