"use strict";

const { isDeepStrictEqual } = require("node:util");

const ALLOWED = new Set(
  ["standards", "ci-workflows", "games"].map(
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
  const sources = [list.tool, ...list.homes];
  if (sources.some((entry) => !entry || typeof entry !== "object" || Array.isArray(entry))) return;
  const withoutCommit = ({ commit: _, ...source }) => source;
  const identity = {
    ...list,
    tool: withoutCommit(list.tool),
    homes: list.homes.map(withoutCommit),
  };
  return { identity, sources };
}

function sharedFilesProblem(baseText, headText, modifiedStarter) {
  const base = parseList(baseText);
  const head = parseList(headText);
  if (!base) return "invalid shared files list at the merge base";
  if (!head) return "invalid shared files list at the head";
  if (!isDeepStrictEqual(base.identity, head.identity)) {
    return "sync may change only the commit of the tool or an existing home";
  }
  for (const [index, { repository, commit }] of head.sources.entries()) {
    const name = index === 0 ? "tool" : `homes[${index - 1}]`;
    if (typeof commit !== "string" || !COMMIT.test(commit)) {
      return `${name}.commit must be ${COMMIT_LENGTH} hexadecimal digits`;
    }
    if (commit !== base.sources[index].commit && !ALLOWED.has(repository)) {
      return `${name}.commit changed outside the sync repository allowlist`;
    }
  }
  if (modifiedStarter && base.sources[0].commit === head.sources[0].commit) {
    return `${modifiedStarter} changed without a change to tool.commit`;
  }
  return null;
}

module.exports = { sharedFilesProblem };
