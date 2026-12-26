import crypto from "node:crypto";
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
    const delimiter = `EOF_AI_REVIEW_STATUS_${crypto.randomUUID().replace(/-/gu, "")}`;
    if (str.includes("\n") || str.includes("\r")) {
      lines.push(`${key}<<${delimiter}`, str, delimiter);
    } else {
      lines.push(`${key}=${str}`);
    }
  }
  fs.appendFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
}

const VALID_POLICY_TIERS = new Set(["allow", "allow-with-digest", "hold-critical"]);
const VALID_PIPELINE_OUTCOMES = new Set(["pass", "hold", "fail"]);
const VALID_DEGRADATION_KINDS = new Set([
  "none",
  "service-outage",
  "usage-limit",
  "kill-switch",
  "provider-disabled",
  "automation-off",
]);
const VALID_DEPENDABOT_OUTCOMES = new Set([
  "low-risk-auto-skip",
  "switch-off",
  "daily-limit-reached",
  "reviewed",
]);
const VALID_STATUS_STATES = new Set(["success", "failure", "pending", "error"]);
const VALID_HOLD_STATES = new Set(["failure", "pending"]);
const VALID_SKIP_OR_PENDING = new Set(["skip", "pending"]);
const VALID_DEGRADED_POLICIES = new Set(["fail-open", "fail-closed"]);
const VALID_EXECUTION_SCOPES = new Set(["full", "single-stage"]);
const VALID_REQUESTED_STAGES = new Set([
  "",
  "all",
  "code-review",
  "security-review",
  "spec-verify",
  "merge-risk",
]);
const CONTROL_CHAR_RE = /\p{Cc}/u;

function assertOptionalBoolean(obj, key, prefix = "") {
  if (!obj || typeof obj !== "object" || !(key in obj) || obj[key] === undefined) return;
  if (typeof obj[key] !== "boolean") {
    throw new Error(`${prefix}${key} must be a boolean, got ${typeof obj[key]}`);
  }
}

function assertOptionalEnum(obj, key, allowed, prefix = "") {
  if (!obj || typeof obj !== "object" || !(key in obj) || obj[key] === undefined) return;
  if (typeof obj[key] !== "string" || !allowed.has(obj[key])) {
    throw new Error(`${prefix}${key} has unsupported value '${String(obj[key])}'`);
  }
}

function validatePayloadStages(raw) {
  if (!("stages" in raw) || raw.stages === undefined) return;
  if (!raw.stages || typeof raw.stages !== "object" || Array.isArray(raw.stages)) {
    throw new Error("stages must be a JSON object when supplied");
  }
  for (const stageKey of ["code", "security", "spec"]) {
    assertOptionalBoolean(raw.stages[stageKey], "blocking", `stages.${stageKey}.`);
    const blocking = raw.stages[stageKey]?.blocking;
    if (stageKey !== "spec" && typeof blocking === "boolean" && !blocking) {
      throw new Error(`stages.${stageKey}.blocking cannot be false for required core stages`);
    }
  }
}

function validatePayloadConfig(raw) {
  if (!("config" in raw) || raw.config === undefined) return;
  if (!raw.config || typeof raw.config !== "object" || Array.isArray(raw.config)) {
    throw new Error("config must be a JSON object when supplied");
  }
  assertOptionalEnum(raw.config, "holdState", VALID_HOLD_STATES, "config.");
  assertOptionalEnum(raw.config, "retargetState", VALID_HOLD_STATES, "config.");
  assertOptionalEnum(raw.config, "draftMode", VALID_SKIP_OR_PENDING, "config.");
  assertOptionalEnum(raw.config, "partialManualReviewPolicy", VALID_SKIP_OR_PENDING, "config.");
  assertOptionalEnum(raw.config, "criticalPathDegradedPolicy", VALID_DEGRADED_POLICIES, "config.");
  assertOptionalEnum(
    raw.config,
    "nonCriticalPathDegradedPolicy",
    VALID_DEGRADED_POLICIES,
    "config.",
  );
}

function validatePayloadBooleans(raw) {
  for (const key of [
    "isSameRepo",
    "isDraft",
    "authorTrusted",
    "criticalPath",
    "securitySensitive",
    "retargetedWithoutReview",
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
  assertOptionalBoolean(raw.exemptBot, "candidate", "exemptBot.");
  assertOptionalBoolean(raw.exemptBot, "exemptBotVerified", "exemptBot.");
  validatePayloadStages(raw);
  assertOptionalEnum(raw, "policyTier", VALID_POLICY_TIERS);
  assertOptionalEnum(raw, "pipelineOutcome", VALID_PIPELINE_OUTCOMES);
  assertOptionalEnum(raw, "executionScope", VALID_EXECUTION_SCOPES);
  assertOptionalEnum(raw, "requestedStage", VALID_REQUESTED_STAGES);
  assertOptionalEnum(raw.degradation, "kind", VALID_DEGRADATION_KINDS, "degradation.");
  assertOptionalEnum(raw.dependabot, "outcome", VALID_DEPENDABOT_OUTCOMES, "dependabot.");
  assertOptionalEnum(raw.mergeGroup, "verifiedPrStatusState", VALID_STATUS_STATES, "mergeGroup.");
  validatePayloadConfig(raw);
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

  const resolvedContext =
    inputContext || configFromPayload.context || DEFAULT_AI_REVIEW_STATUS_CONTEXT;
  if (typeof resolvedContext !== "string" || CONTROL_CHAR_RE.test(resolvedContext)) {
    throw new Error("context must be a single-line string without control characters");
  }

  const config = {
    ...configFromPayload,
    context: resolvedContext,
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
