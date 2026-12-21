import fs from "node:fs";
import process from "node:process";

import { stripBiDiControlChars } from "../../packages/automation-core/src/shared/presentation/sanitizer.ts";
import { redactSensitiveTokens } from "../../packages/automation-core/src/shared/runtime/token-redaction.ts";
import { rearmPullRequestAutoMerge } from "./automation-unblock-automerge.mjs";

const SHA_RE = /^[0-9a-f]{40}$/u;

const CREATE_COMMIT_ON_BRANCH_MUTATION = `mutation CreateVerifiedCommit($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) {
    commit {
      oid
      signature {
        isValid
      }
    }
  }
}`;

function sanitizeMessage(value, maxLen) {
  const line = stripBiDiControlChars(String(value || "")).replace(
    /[\r\n]+/gu,
    " ",
  );
  return redactSensitiveTokens(line)
    .replace(/`/gu, "'")
    .replace(/@/gu, "@\u200B")
    .replace(/</gu, "&lt;")
    .trim()
    .slice(0, maxLen);
}

function decodeGithubContent(data) {
  if (data?.type !== "file" || typeof data.content !== "string") {
    return null;
  }
  const encoding = String(data.encoding || "base64").toLowerCase();
  if (encoding === "base64") {
    return Buffer.from(data.content.replace(/\s+/gu, ""), "base64").toString(
      "utf8",
    );
  }
  return data.content;
}

async function readRepoFileAtRef({ github, repo, filePath, ref }) {
  try {
    const { data } = await github.rest.repos.getContent({
      ...repo,
      path: filePath,
      ref,
    });
    return decodeGithubContent(data);
  } catch (error) {
    if (error?.status === 404) return null;
    throw error;
  }
}

async function listPullChangedFiles({ github, repo, prNumber }) {
  const { data } = await github.rest.pulls.listFiles({
    ...repo,
    pull_number: prNumber,
    per_page: 100,
  });
  if (!Array.isArray(data) || data.length === 0 || data.length >= 100) {
    return null;
  }
  return data
    .map((file) => String(file?.filename || "").trim())
    .filter(Boolean);
}

function setDeterministicFixOutputs(core, values) {
  core.setOutput("deterministic-fix-outcome", values.outcome);
  core.setOutput("deterministic-fix-verdict", values.verdict);
  core.setOutput("deterministic-fix-commit-sha", values.commitSha || "");
  core.setOutput("deterministic-fix-message", values.message || "");
}

async function resolveDeterministicDependabotPlan({
  github,
  repo,
  payload,
  corePkg,
}) {
  const changedFiles = await listPullChangedFiles({
    github,
    repo,
    prNumber: payload.prNumber,
  });
  if (!changedFiles) return null;

  const readHeadFile = (filePath) =>
    readRepoFileAtRef({ github, repo, filePath, ref: payload.headSha });

  if (
    changedFiles.includes("package.json") &&
    changedFiles.includes("package-lock.json")
  ) {
    const [pkgText, lockText] = await Promise.all([
      readHeadFile("package.json"),
      readHeadFile("package-lock.json"),
    ]);
    if (pkgText !== null && lockText !== null) {
      const pinPlan = corePkg.planAllowScriptsPinFix(pkgText, lockText);
      if (pinPlan) return pinPlan;
    }
  }

  if (changedFiles.some((file) => file.endsWith("/requirements.in"))) {
    const dependabotYaml = await readRepoFileAtRef({
      github,
      repo,
      filePath: ".github/dependabot.yml",
      ref: payload.baseRef,
    });
    if (dependabotYaml !== null) {
      return await corePkg.planPipGroupParityFix({
        dependabotYaml,
        changedFiles,
        readHeadFile,
      });
    }
  }
  return null;
}

function isEligibleDependabotPayload(payload) {
  return (
    String(payload?.authorLogin || "").toLowerCase() === "dependabot[bot]" &&
    !payload.isCrossRepository &&
    !payload.isInMergeQueue &&
    Number.isInteger(payload.prNumber) &&
    payload.prNumber > 0 &&
    Boolean(payload.headRef) &&
    Boolean(payload.baseRef) &&
    SHA_RE.test(String(payload.headSha || "")) &&
    (payload.failingChecks?.length ?? 0) > 0 &&
    Number(payload.unresolvedThreadCount || 0) === 0
  );
}

async function publishDeterministicFixCommit({
  github,
  repo,
  payload,
  plan,
  corePkg,
}) {
  const variables = corePkg.buildCreateCommitOnBranchVariables({
    repositoryNameWithOwner: `${repo.owner}/${repo.repo}`,
    branchName: payload.headRef,
    expectedHeadOid: payload.headSha,
    headline: plan.headline,
    body: "",
    additions: plan.updates.map((update) => ({
      path: update.path,
      contents: Buffer.from(update.contents, "utf8").toString("base64"),
    })),
    deletions: [],
  });
  const res = await github.graphql(CREATE_COMMIT_ON_BRANCH_MUTATION, variables);
  return String(res?.createCommitOnBranch?.commit?.oid || "").trim();
}

export async function applyDeterministicDependabotFix({
  github,
  context,
  core,
  env = process.env,
}) {
  const skipped = {
    outcome: "skipped",
    verdict: "proceed-to-agent",
    commitSha: "",
    message: "",
  };
  const payloadFile = String(env.EVAL_PAYLOAD_FILE || "").trim();
  if (!payloadFile || !fs.existsSync(payloadFile)) {
    setDeterministicFixOutputs(core, skipped);
    return;
  }
  const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
  if (!isEligibleDependabotPayload(payload)) {
    setDeterministicFixOutputs(core, skipped);
    return;
  }

  try {
    const corePkg = await import("#automation-core");
    const plan = await resolveDeterministicDependabotPlan({
      github,
      repo: context.repo,
      payload,
      corePkg,
    });
    const newOid = plan
      ? await publishDeterministicFixCommit({
          github,
          repo: context.repo,
          payload,
          plan,
          corePkg,
        })
      : "";
    if (!plan || !newOid) {
      setDeterministicFixOutputs(core, {
        outcome: "not-applicable",
        verdict: "proceed-to-agent",
      });
      return;
    }
    const autoMergeState = corePkg.snapshotPrAutoMergeState(payload);
    if (autoMergeState.autoMergeEnabled) {
      await rearmPullRequestAutoMerge({
        github,
        core,
        state: autoMergeState,
        newHeadOid: newOid,
      });
    }
    const shortSha = newOid.slice(0, 7);
    const message = sanitizeMessage(
      `Applied deterministic Dependabot fix (${shortSha}): ${plan.summary}; awaiting fresh CI from synchronize.`,
      300,
    );
    setDeterministicFixOutputs(core, {
      outcome: "applied",
      verdict: "exit-synced",
      commitSha: newOid,
      message,
    });
    core.info(`Deterministic Dependabot fix (${plan.kind}): ${newOid}`);
  } catch (error) {
    if (typeof core?.warning === "function") {
      core.warning(
        `Deterministic Dependabot fix skipped (falling back to agent): ${error?.message || String(error)}`,
      );
    }
    setDeterministicFixOutputs(core, {
      outcome: "not-applicable",
      verdict: "proceed-to-agent",
    });
  }
}
