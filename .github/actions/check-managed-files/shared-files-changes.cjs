"use strict";

const { isDeepStrictEqual } = require("node:util");

const ALLOWED = new Set(
  ["standards", "ci-workflows", "tools"].map(
    (name) => `https://github.com/melodic-software/${name}`,
  ),
);
const COMMIT_LENGTH = 40;
const COMMIT = new RegExp(`^[0-9a-f]{${COMMIT_LENGTH}}$`, "u");

function parseList(text) {
  let list;
  try {
    list = JSON.parse(text);
  } catch {
    return;
  }
  if (!Array.isArray(list?.homes)) return;
  const sources = [
    ...(Object.hasOwn(list, "tool") ? [["tool", list.tool]] : []),
    ...list.homes.map((home, index) => [`homes[${index}]`, home]),
  ];
  if (sources.some(([, entry]) => !entry || typeof entry !== "object" || Array.isArray(entry)))
    return;
  const withoutCommit = ({ commit: _, ...source }) => source;
  const identity = {
    ...list,
    ...(list.tool && { tool: withoutCommit(list.tool) }),
    homes: list.homes.map(withoutCommit),
  };
  return { identity, sources, tool: list.tool };
}

function sharedFilesProblem(baseText, headText, modifiedWrapper) {
  const base = parseList(baseText);
  const head = parseList(headText);
  if (!base) return "invalid shared files list at the merge base";
  if (!head) return "invalid shared files list at the head";
  if (!isDeepStrictEqual(base.identity, head.identity)) {
    return "sync may change only the commit of the tool or an existing home";
  }
  for (const [index, [name, { repository, commit }]] of head.sources.entries()) {
    if (typeof commit !== "string" || !COMMIT.test(commit)) {
      return `${name}.commit must be ${COMMIT_LENGTH} hexadecimal digits`;
    }
    if (commit !== base.sources[index][1].commit && !ALLOWED.has(repository)) {
      return `${name}.commit changed outside the sync repository allowlist`;
    }
  }
  if (modifiedWrapper && base.tool?.commit === head.tool?.commit) {
    return `${modifiedWrapper} changed without a change to tool.commit`;
  }
  return null;
}

module.exports = { sharedFilesProblem };
