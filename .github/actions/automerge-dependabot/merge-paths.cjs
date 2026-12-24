"use strict";

const { isDeepStrictEqual } = require("node:util");
const RULES = require("./merge-paths.json");

const OWN_LIST = ".github/merge-paths.json";
const WORKFLOW_FILE = /^\.github\/workflows\/[^/]+\.ya?ml$/u;
const ENVIRONMENT = /(?:^|[\s{,"'])environment["']?\s*:/mu;
const ESCAPED_KEY = /"[^"\n]*\\[^"\n]*"\s*:/mu;
const GROUPS = ["owner", "session"];

const globToRegExp = (glob) =>
  new RegExp(
    `^${glob
      .split(/(\*\*|\*)/u)
      .map(
        (part) =>
          ({ "**": ".*", "*": "[^/]*" })[part] ?? part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"),
      )
      .join("")}$`,
    "iu",
  );

const isGlobList = (value) =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string" && entry !== "");

function isPathList(list) {
  return (
    list !== null &&
    typeof list === "object" &&
    Object.keys(list).every((key) => GROUPS.includes(key)) &&
    GROUPS.every((group) => isGlobList(list[group]))
  );
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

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
    if (error.status === 404) return "";
    throw error;
  }
}

function combine(list) {
  const patterns = (group) => [...RULES.everyRepository[group], ...list[group]].map(globToRegExp);
  return {
    owner: patterns("owner"),
    session: patterns("session"),
  };
}

/**
 * The paths that the central job never merges in this repository. This file is public, so a
 * repository that is not public keeps its own list on its default branch.
 */
async function readPathRules({ github, repo, fullName, branch, isPublic }) {
  const shared = RULES.repositories[fullName.toLowerCase()];
  if (shared || isPublic) {
    return combine(shared ?? { owner: [], session: [] });
  }
  const list = parseJson(await readText({ github, repo, path: OWN_LIST, ref: branch }));
  return isPathList(list) ? combine(list) : { failure: `it has no readable ${OWN_LIST}` };
}

function removeSetting(settings, [key, ...rest]) {
  if (settings === null || typeof settings !== "object") return;
  if (rest.length > 0) removeSetting(settings[key], rest);
  const emptied = isDeepStrictEqual(settings[key], {}) || rest.length === 0;
  if (emptied) delete settings[key];
}

function withoutUnrelated(settings) {
  const copy = structuredClone(settings);
  for (const key of RULES.automationSettings.unrelated) {
    removeSetting(copy, key.split("."));
  }
  return copy;
}

function securitySwitches({ checks }) {
  const { runChecks, tools } = RULES.automationSettings.security;
  const { mode, tools: analysis } = checks?.staticAnalysis ?? {};
  return [
    mode,
    ...runChecks.map((name) => checks?.runChecks?.[name]),
    ...tools.flatMap((name) => [analysis?.[name], checks?.tools?.includes(name)]),
  ];
}

function changesReviewSettings(before, after) {
  const [old, next] = [before, after].map((text) => (text === "" ? {} : parseJson(text)));
  if (old === undefined || next === undefined) return true;
  return [withoutUnrelated, securitySwitches].some(
    (read) => !isDeepStrictEqual(read(old), read(next)),
  );
}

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
 */
async function findListedPath({ github, repo, mergeBase, headSha, files, rules }) {
  const names = files.flatMap((file) => [file.filename, file.previous_filename].filter(Boolean));
  const listed = matchPaths(names, rules);
  if (listed?.group === "owner") return listed;
  const versions = (path) =>
    Promise.all([mergeBase, headSha].map((ref) => readText({ github, repo, path, ref })));
  for (const path of RULES.automationSettings.paths) {
    if (names.includes(path) && changesReviewSettings(...(await versions(path)))) {
      return { path, group: "owner" };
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
