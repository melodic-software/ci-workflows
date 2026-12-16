#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

const DEPENDABOT_LOGIN = "dependabot[bot]";
const RELEASE_BOT_LOGIN = "melodic-release[bot]";
const HOLD_LABEL = "do-not-merge";
const SHA_RE = /^[0-9a-f]{40}$/u;
const POSITIVE_INT_RE = /^[1-9][0-9]*$/u;

export function evaluateReviewTrigger(options) {
  const {
    eventName,
    ref,
    repository,
    repositoryId,
    verifyProceed,
    inputPrNumber = "",
    inputHeadSha = "",
    payload = {},
  } = options;

  if (eventName === "workflow_dispatch") {
    if (ref !== "refs/heads/main") {
      return { proceed: false, reason: "non-default-branch-dispatch" };
    }
    if (verifyProceed !== "true") {
      return { proceed: false, reason: "trigger-not-verified" };
    }
    if (!POSITIVE_INT_RE.test(String(inputPrNumber))) {
      return { proceed: false, reason: "invalid-pr-number" };
    }
    return {
      proceed: true,
      reason: "dispatch",
      prNumber: String(inputPrNumber),
      headSha: SHA_RE.test(String(inputHeadSha)) ? String(inputHeadSha) : "",
      needsHeadLookup: !SHA_RE.test(String(inputHeadSha)),
    };
  }

  if (eventName !== "pull_request" && eventName !== "pull_request_target") {
    return { proceed: false, reason: "unsupported-event" };
  }

  const pr = payload.pull_request;
  if (!pr) {
    return { proceed: false, reason: "missing-pull-request" };
  }
  const sameRepoName = pr.head?.repo?.full_name === repository;
  const sameRepoId =
    !repositoryId || String(pr.head?.repo?.id ?? "") === String(repositoryId);
  if (!sameRepoName || !sameRepoId) {
    return { proceed: false, reason: "cross-repository-pr" };
  }
  if (pr.draft) {
    return { proceed: false, reason: "draft-pr" };
  }
  if (payload.action === "edited" && !payload.changes?.base) {
    return { proceed: false, reason: "non-base-edit" };
  }
  if (payload.action === "unlabeled" && payload.label?.name !== HOLD_LABEL) {
    return { proceed: false, reason: "unrelated-unlabel" };
  }
  const labels = Array.isArray(pr.labels)
    ? pr.labels.map((label) => label?.name).filter(Boolean)
    : [];
  if (labels.includes(HOLD_LABEL)) {
    return { proceed: false, reason: "hold-label-present" };
  }

  const senderLogin = payload.sender?.login ?? "";
  const authorLogin = pr.user?.login ?? "";
  const headRef = pr.head?.ref ?? "";
  if (
    senderLogin === RELEASE_BOT_LOGIN &&
    authorLogin === RELEASE_BOT_LOGIN &&
    headRef.startsWith("release/")
  ) {
    return { proceed: false, reason: "release-bot-pr" };
  }

  const isDependabotSender = senderLogin === DEPENDABOT_LOGIN;
  const isDependabotAuthor = authorLogin === DEPENDABOT_LOGIN;
  if (eventName === "pull_request" && isDependabotSender) {
    return { proceed: false, reason: "dependabot-uses-pull-request-target" };
  }
  if (
    eventName === "pull_request_target" &&
    (!isDependabotSender || !isDependabotAuthor)
  ) {
    return { proceed: false, reason: "pull-request-target-dependabot-only" };
  }

  const headSha = String(pr.head?.sha ?? "");
  if (!SHA_RE.test(headSha)) {
    return { proceed: false, reason: "invalid-head-sha" };
  }
  return {
    proceed: true,
    reason: "ok",
    prNumber: String(pr.number),
    headSha,
    needsHeadLookup: false,
  };
}

async function fetchPrHeadSha({ apiUrl, repository, prNumber, token }) {
  const response = await fetch(
    `${apiUrl}/repos/${repository}/pulls/${prNumber}`,
    {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
      },
    },
  );
  if (!response.ok) {
    throw new Error(
      `Failed to resolve head SHA for PR #${prNumber}: HTTP ${response.status}`,
    );
  }
  const data = await response.json();
  const sha = String(data?.head?.sha ?? "");
  if (!SHA_RE.test(sha)) {
    throw new Error(
      `Failed to resolve valid 40-hex head SHA for PR #${prNumber}.`,
    );
  }
  return sha;
}

function writeOutputs(values, outputFile) {
  if (!outputFile) return;
  const lines = Object.entries(values).map(
    ([key, value]) => `${key}=${String(value ?? "")}`,
  );
  appendFileSync(outputFile, `${lines.join("\n")}\n`, "utf8");
}

async function main(env = process.env) {
  const payload = env.GITHUB_EVENT_PATH
    ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"))
    : {};
  const decision = evaluateReviewTrigger({
    eventName: env.EVENT_NAME || env.GITHUB_EVENT_NAME || "",
    ref: env.GITHUB_REF || "",
    repository: env.GITHUB_REPOSITORY || "",
    repositoryId: env.GITHUB_REPOSITORY_ID || "",
    verifyProceed: env.VERIFY_PROCEED || "",
    inputPrNumber: env.INPUT_PR_NUMBER || "",
    inputHeadSha: env.INPUT_HEAD_SHA || "",
    payload,
  });

  if (!decision.proceed) {
    writeOutputs(
      {
        proceed: "false",
        reason: decision.reason,
        "pr-number": "",
        "head-sha": "",
      },
      env.GITHUB_OUTPUT,
    );
    return;
  }

  let headSha = decision.headSha;
  if (decision.needsHeadLookup) {
    headSha = await fetchPrHeadSha({
      apiUrl: env.GITHUB_API_URL || "https://api.github.com",
      repository: env.GITHUB_REPOSITORY,
      prNumber: decision.prNumber,
      token: env.GH_TOKEN,
    });
  }

  writeOutputs(
    {
      proceed: "true",
      reason: decision.reason,
      "pr-number": decision.prNumber,
      "head-sha": headSha,
    },
    env.GITHUB_OUTPUT,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    process.stderr.write(`::error::${error.message}\n`);
    process.exitCode = 1;
  });
}
