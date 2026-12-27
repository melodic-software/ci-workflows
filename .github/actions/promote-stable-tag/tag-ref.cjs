"use strict";

const { TAG_RELATION, assertCommitSha } = require("./policy.cjs");

const HTTP_NOT_FOUND = 404;
const COMMIT_OBJECT = "commit";

async function readTagSha({ github, repo, tag }) {
  let object;
  try {
    ({ object } = (await github.rest.git.getRef({ ...repo, ref: `tags/${tag}` })).data);
  } catch (error) {
    if (error?.status === HTTP_NOT_FOUND) return null;
    throw error;
  }
  if (object.type !== COMMIT_OBJECT)
    throw new Error(`tag ${tag} points to a ${object.type}, not to a commit`);
  return assertCommitSha(object.sha, `tag ${tag}`);
}

async function compare({ github, repo, base, head }) {
  const { data } = await github.rest.repos.compareCommitsWithBasehead({
    ...repo,
    basehead: `${base}...${head}`,
    per_page: 1,
  });
  return data.status;
}

async function readPosition({ github, repo, tag, branch, candidate }) {
  const tagSha = await readTagSha({ github, repo, tag });
  const tagRelation = tagSha
    ? await compare({ github, repo, base: tagSha, head: candidate })
    : TAG_RELATION.absent;
  const branchRelation = await compare({ github, repo, base: candidate, head: branch });
  return {
    tagSha,
    tagRelation,
    onBranch: [TAG_RELATION.ahead, TAG_RELATION.identical].includes(branchRelation),
  };
}

async function moveTag({ github, repo, tag, tagSha, candidate }) {
  if (tagSha === null) {
    await github.rest.git.createRef({ ...repo, ref: `refs/tags/${tag}`, sha: candidate });
    return;
  }
  await github.rest.git.updateRef({ ...repo, ref: `tags/${tag}`, sha: candidate, force: false });
}

module.exports = { moveTag, readPosition };
