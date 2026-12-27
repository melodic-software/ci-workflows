import { isWorkflowOrActionPath } from "#automation-core/capabilities/merge-risk-policy";
import workflowYaml from "#scripts/workflow-yaml";

import { createGitRunner, readRegularFile, SHA_PATTERN } from "./stage-default-branch.mjs";
import { readJsonIfPresent, tempPath } from "./stage-pr-diff-files.mjs";

const ACTIONS_LOCK_PATH = ".github/workflows/actions.lock";
const GITHUB_ACTION_OWNERS = ["actions", "github"];
const LOCK_KEY_RE = /^([^/@]+)\/[^/@]+@.+$/u;
const LOCKED_COMMIT_RE = /^sha1-[0-9a-f]{40}$/u;

function readYaml(git, commit, filePath) {
  const { buffer, problem } = readRegularFile(git, commit, filePath);
  if (problem) return undefined;
  if (!buffer) return null;
  try {
    return workflowYaml.parseWorkflowDocument(buffer.toString("utf8"));
  } catch {
    return undefined;
  }
}

function mapFirstPartyPins(lock, repository = "") {
  const owners = new Set([...GITHUB_ACTION_OWNERS, repository.split("/")[0].toLowerCase()]);
  const pins = Object.entries(lock?.dependencies ?? {}).flatMap(([action, entry]) => {
    const [, owner = ""] = LOCK_KEY_RE.exec(action) ?? [];
    const isPinned = owners.has(owner.toLowerCase()) && LOCKED_COMMIT_RE.test(entry?.commit);
    return isPinned ? [[action, entry.commit]] : [];
  });
  return new Map(pins);
}

function readDocuments(git, { mergeBase, headSha }, filename) {
  const base = readYaml(git, mergeBase, filename);
  const head = readYaml(git, headSha, filename);
  return base === undefined || head === undefined ? undefined : { base, head };
}

export function readRepositoryFacts(env, trustedBaseSha) {
  if (!trustedBaseSha) return undefined;
  const git = createGitRunner(env);
  const [basePins, headPins] = [trustedBaseSha, env.HEAD_SHA].map((commit) =>
    mapFirstPartyPins(readYaml(git, commit, ACTIONS_LOCK_PATH), env.GITHUB_REPOSITORY),
  );
  const unchanged = [...basePins].filter(([action, commit]) => headPins.get(action) === commit);
  return { pinnedFirstPartyActions: unchanged.map(([action]) => action) };
}

export function attachWorkflowDocuments(env, trustedBaseSha, hunks) {
  const payloadFile = tempPath(env, "PARTITION_PAYLOAD", "partition-payload.json");
  const { mergeBase } = readJsonIfPresent(payloadFile, {});
  const commits = { mergeBase, headSha: env.HEAD_SHA };
  if (!trustedBaseSha || !Object.values(commits).every((sha) => SHA_PATTERN.test(sha))) {
    return hunks;
  }
  const git = createGitRunner(env);
  return hunks.map((hunk) => {
    const documents = isWorkflowOrActionPath(hunk.filename)
      ? readDocuments(git, commits, hunk.filename)
      : undefined;
    return documents ? { ...hunk, documents } : hunk;
  });
}
