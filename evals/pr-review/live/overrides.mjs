import fs from "node:fs";
import path from "node:path";

import { promptOverridePath, SECTIONED_PROMPT_STAGES } from "#automation-core/config";
import { sha256Hex } from "#automation-core/runtime";

export const OVERRIDES_DIR = path.join(import.meta.dirname, "overrides");
const TRIAL_BRANCH = "live-eval-trial";

export function checkOverrideRepos(dir, cases) {
  if (!fs.existsSync(dir)) return;
  const repos = [...new Set(cases.map(({ repo }) => repo))].sort((a, b) => a.localeCompare(b));
  const unknown = fs.readdirSync(dir).filter((name) => !repos.includes(name));
  if (unknown.length === 0) return;
  throw new Error(
    `overrides/${unknown.join(", overrides/")} names no repository of the cases: ${repos.join(", ")}`,
  );
}

export function describeOverrides(dir, lane, cases) {
  return [...new Set(cases.map(({ repo }) => repo))]
    .map((repo) => ({ repo, file: path.join(dir, repo, `${lane}.md`) }))
    .filter(({ file }) => fs.existsSync(file))
    .map(({ repo, file }) => ({ repo, sha256: sha256Hex(fs.readFileSync(file)) }));
}

function listOverrides(dir, repo) {
  const folder = path.join(dir, repo);
  if (!fs.existsSync(folder)) return [];
  return fs.readdirSync(folder).map((name) => {
    const stage = SECTIONED_PROMPT_STAGES.find((item) => name === `${item}.md`);
    if (!stage) {
      throw new Error(
        `overrides/${repo}/${name} is not one of ${SECTIONED_PROMPT_STAGES.join(".md, ")}.md`,
      );
    }
    return { file: path.join(folder, name), target: promptOverridePath(stage) };
  });
}

export async function withTrialOverrides(git, env, { dir, repo, indexFile }) {
  const overrides = listOverrides(dir, repo);
  if (overrides.length === 0) return env;
  const inTrialIndex = async (...args) => {
    const options = { cwd: env.GITHUB_WORKSPACE, env: { GIT_INDEX_FILE: indexFile } };
    return (await git(args, options)).toString().trim();
  };
  const tip = `refs/remotes/origin/${env.DEFAULT_BRANCH}`;
  await inTrialIndex("read-tree", tip);
  for (const { file, target } of overrides) {
    const blob = await inTrialIndex("hash-object", "-w", "--no-filters", file);
    await inTrialIndex("update-index", "--add", "--cacheinfo", `100644,${blob},${target}`);
  }
  const tree = await inTrialIndex("write-tree");
  const author = ["-c", "user.name=live-eval", "-c", "user.email=live-eval@localhost"];
  const commit = await inTrialIndex(...author, "commit-tree", tree, "-p", tip, "-m", "trial");
  await inTrialIndex("update-ref", `refs/remotes/origin/${TRIAL_BRANCH}`, commit);
  return { ...env, DEFAULT_BRANCH: TRIAL_BRANCH };
}
