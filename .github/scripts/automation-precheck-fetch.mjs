import fs from "node:fs";
import process from "node:process";

import { inRepository, readLinkedPullRequests } from "../actions/_shared/linked-references.mjs";

export async function fetchPrecheckContext({ github, context, env = process.env }) {
  const { owner, repo } = context.repo;
  const linked = await readLinkedPullRequests(github, {
    owner,
    repo,
    number: Number(env.ISSUE_NUMBER || env.SELECTED_ISSUE),
  });
  const mergedPullRequests = inRepository(linked, `${owner}/${repo}`)
    .filter(({ state }) => state === "MERGED")
    .map(({ number, mergeCommit }) => ({ number, mergeCommitSha: mergeCommit.oid }));
  fs.writeFileSync(env.PRECHECK_INPUT, JSON.stringify({ mergedPullRequests }), "utf8");
}
