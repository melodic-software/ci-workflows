import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  DEFAULT_AI_REVIEW_STATUS_CONTEXT,
  publishAiReviewStatus,
} from "#automation-core/capabilities/ai-review-status";

import { createGitHubCommitStatusPublisher } from "./github-publisher.mjs";

function parseJsonObject(raw, label) {
  const text = String(raw ?? "").trim();
  if (text === "") return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed;
}

function loadRawPayload(env) {
  const payloadFile = String(env.INPUT_PAYLOAD_FILE ?? "").trim();
  if (payloadFile !== "") {
    if (!fs.existsSync(payloadFile)) {
      throw new Error(`payload-file does not exist: ${payloadFile}`);
    }
    return parseJsonObject(fs.readFileSync(payloadFile, "utf8"), "payload-file");
  }
  return parseJsonObject(env.INPUT_PAYLOAD_JSON ?? "{}", "payload-json");
}

function writeOutputsFile(outputPath, outputs) {
  if (!outputPath) return;
  const lines = [];
  for (const [key, value] of Object.entries(outputs)) {
    const str = String(value ?? "");
    const delimiter = `EOF_AI_REVIEW_STATUS_${key.toUpperCase().replace(/[^A-Z0-9_]/gu, "_")}`;
    if (str.includes("\n") || str.includes("\r")) {
      lines.push(`${key}<<${delimiter}`, str, delimiter);
    } else {
      lines.push(`${key}=${str}`);
    }
  }
  fs.appendFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
}

function assertOptionalBoolean(obj, key, prefix = "") {
  if (!obj || typeof obj !== "object" || !(key in obj) || obj[key] === undefined) return;
  if (typeof obj[key] !== "boolean") {
    throw new Error(`${prefix}${key} must be a boolean, got ${typeof obj[key]}`);
  }
}

function validatePayloadBooleans(raw) {
  for (const key of [
    "isSameRepo",
    "isDraft",
    "authorTrusted",
    "exemptBotVerified",
    "securitySensitive",
    "verifyHold",
    "mergeRiskHold",
    "priorStatusAttemptFailed",
    "priorStatusMissing",
    "dryRun",
  ]) {
    assertOptionalBoolean(raw, key);
  }
  assertOptionalBoolean(raw.ownerRelease, "valid", "ownerRelease.");
  assertOptionalBoolean(raw.dependabot, "isDependabot", "dependabot.");
  assertOptionalBoolean(raw.dependabot, "commitsVerified", "dependabot.");
}

function resolveActionRequest(env) {
  const raw = loadRawPayload(env);
  validatePayloadBooleans(raw);
  const inputHeadSha = String(env.INPUT_HEAD_SHA ?? "").trim();
  const inputContext = String(env.INPUT_CONTEXT ?? "").trim();
  const inputTargetUrl = String(env.INPUT_TARGET_URL ?? "").trim();

  const { config: payloadConfig, dryRun: payloadDryRun, ...inputFields } = raw;
  const configFromPayload =
    payloadConfig && typeof payloadConfig === "object" && !Array.isArray(payloadConfig)
      ? payloadConfig
      : {};

  const input = {
    isSameRepo: false,
    ...inputFields,
    headSha: inputHeadSha || String(inputFields.headSha ?? ""),
    ...(inputTargetUrl ? { targetUrl: inputTargetUrl } : {}),
  };

  const config = {
    ...configFromPayload,
    context: inputContext || configFromPayload.context || DEFAULT_AI_REVIEW_STATUS_CONTEXT,
    ...(inputTargetUrl ? { targetUrl: inputTargetUrl } : {}),
  };

  const dryRun =
    (typeof payloadDryRun === "boolean" && payloadDryRun) ||
    String(env.INPUT_DRY_RUN ?? "").trim() === "true";

  return { input, config, dryRun };
}

export async function runPublishAiReviewStatus({
  env = process.env,
  fetchImpl = globalThis.fetch,
  publisher: injectedPublisher,
} = {}) {
  const { input, config, dryRun } = resolveActionRequest(env);

  const publisher = injectedPublisher ?? {
    async publishStatus(request) {
      const ghPublisher = createGitHubCommitStatusPublisher({
        token: env.GH_TOKEN ?? env.GITHUB_TOKEN ?? "",
        repository: env.GITHUB_REPOSITORY ?? "",
        apiUrl: env.GITHUB_API_URL || "https://api.github.com",
        fetchImpl,
      });
      return await ghPublisher.publishStatus(request);
    },
  };

  const result = await publishAiReviewStatus({
    input,
    config,
    publisher,
    dryRun,
  });

  const { decision, receipts } = result;
  const outputs = {
    action: decision.action,
    state: decision.state ?? "",
    "reason-code": decision.reasonCode,
    description: decision.description,
    context: decision.context,
    "published-shas": JSON.stringify(receipts.map((receipt) => receipt.sha)),
    "decision-json": JSON.stringify(decision),
  };

  writeOutputsFile(env.GITHUB_OUTPUT, outputs);
  return { ...result, outputs };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runPublishAiReviewStatus().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
