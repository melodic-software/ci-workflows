"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function loadExecutionClassifier() {
  try {
    return require("#automation-core/execution-classifier");
  } catch (error) {
    if (error?.code !== "ERR_PACKAGE_IMPORT_NOT_DEFINED" && error?.code !== "MODULE_NOT_FOUND") {
      throw error;
    }
    let current = __dirname;
    for (let depth = 0; depth < 6; depth += 1) {
      const candidate = path.join(
        current,
        "packages",
        "automation-core",
        "src",
        "shared",
        "agent-execution",
        "execution-classifier.mts",
      );
      if (fs.existsSync(candidate)) return require(candidate);
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    throw error;
  }
}

const {
  apiErrorFacts,
  classifyExecutionFile,
  creditStopResetsAt,
  failedShellCalls,
  isCreditStop,
  isoSeconds,
  linesToMessages,
  present,
  readMessages,
  resultOf,
  startCountsOf,
} = loadExecutionClassifier();

const CREDENTIAL_PATTERN = /^[A-Z][A-Z0-9_]{0,99}$/u;
const MODEL_PATTERN = /^[\w.:@[\]-]{1,100}$/u;
const COUNT_PATTERN = /^\d{1,6}$/u;
const COUNT_MAX = 999999;
const CLASS_PATTERN = /^[a-z][a-z-]{0,39}$/u;
const STOP_REASON_PATTERN = /^[a-z0-9][a-z0-9_:-]{0,63}$/iu;
const WINDOW_PATTERN = /^[a-z0-9_]{1,40}$/u;
const FALLBACK_REASONS = ["credit-stop", "auth", "no-key", "limit-stop", "api-keys-disabled"];

function isoFromEpoch(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return isoSeconds(new Date(value < 1e12 ? value * 1000 : value));
}

// Each field read in either form: camelCase as in SDKRateLimitEvent, snake_case as in RateLimitInfo:
// https://code.claude.com/docs/en/agent-sdk/python
function limitInfo(message) {
  const info = message?.type === "rate_limit_event" && message.rate_limit_info;
  if (!info || typeof info !== "object") return null;
  return {
    status: info.status,
    resetsAt: info.resetsAt ?? info.resets_at,
    rateLimitType: info.rateLimitType ?? info.rate_limit_type,
    utilization: info.utilization,
  };
}

function limitStopFrom(messages) {
  const info = messages
    .map(limitInfo)
    .findLast((event) => event?.status === "rejected" && isoFromEpoch(event.resetsAt) !== null);
  if (!info) return { resetsAt: null, resetsWindow: null };
  return {
    resetsAt: isoFromEpoch(info.resetsAt),
    resetsWindow: WINDOW_PATTERN.test(info.rateLimitType ?? "") ? info.rateLimitType : null,
  };
}

// The windows and statuses RateLimitInfo names; any other value is dropped:
// https://code.claude.com/docs/en/agent-sdk/python
const RATE_LIMIT_WINDOWS = [
  "five_hour",
  "seven_day",
  "seven_day_opus",
  "seven_day_sonnet",
  "overage",
];
const RATE_LIMIT_STATUSES = ["allowed", "allowed_warning", "rejected"];
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u;

function fraction(value) {
  return typeof value === "number" && value >= 0 && value <= 1
    ? Math.round(value * 100) / 100
    : null;
}

function rateLimitWindows(messages) {
  const windows = {};
  for (const message of messages) {
    const info = limitInfo(message);
    if (
      !info ||
      !RATE_LIMIT_WINDOWS.includes(info.rateLimitType) ||
      !RATE_LIMIT_STATUSES.includes(info.status)
    ) {
      continue;
    }
    const seen = windows[info.rateLimitType]?.utilization ?? null;
    const now = fraction(info.utilization);
    windows[info.rateLimitType] = {
      utilization: seen === null || (now !== null && now > seen) ? now : seen,
      resetsAt: isoFromEpoch(info.resetsAt),
      status: info.status,
    };
  }
  return windows;
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function tokenUsage(usage) {
  return present([
    ["input", count(usage.input_tokens)],
    ["output", count(usage.output_tokens)],
    ["cacheRead", count(usage.cache_read_input_tokens)],
    ["cacheCreation", count(usage.cache_creation_input_tokens)],
  ]);
}

function readLegLog(logFilePath) {
  const none = { usage: null, windows: null };
  if (!logFilePath || !fs.existsSync(logFilePath)) return none;
  let leg;
  try {
    const lines = fs.readFileSync(logFilePath, "utf8").trim().split("\n");
    leg = JSON.parse(lines.at(-1));
  } catch {
    return none;
  }
  const limits = leg?.rate_limits ?? {};
  return {
    usage: tokenUsage(leg?.usage ?? {}),
    windows: present(
      RATE_LIMIT_WINDOWS.filter((window) =>
        RATE_LIMIT_STATUSES.includes(limits[window]?.status),
      ).map((window) => [
        window,
        present([
          ["utilization", fraction(limits[window].utilization)],
          [
            "resetsAt",
            ISO_PATTERN.test(limits[window].resets_at ?? "") ? limits[window].resets_at : null,
          ],
          ["status", limits[window].status],
        ]),
      ]),
    ),
  };
}

function runRecordFromMessages(messages) {
  const result = resultOf(messages);
  const turns = result?.num_turns;
  const usage = result?.modelUsage;
  const cost = result?.total_cost_usd;
  const duration = result?.duration_ms;
  return {
    turns: Number.isInteger(turns) && turns >= 0 ? turns : null,
    durationMs: count(duration),
    costUsd: typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null,
    models:
      usage && typeof usage === "object" && !Array.isArray(usage)
        ? Object.keys(usage).filter((key) => MODEL_PATTERN.test(key))
        : [],
    ...startCountsOf(messages),
    ...limitStopFrom(messages),
    ...apiErrorFacts(messages),
  };
}

function readRunRecord(executionFilePath) {
  return runRecordFromMessages(readMessages(executionFilePath) ?? []);
}

const MODEL_USAGE_FIELDS = [
  ["input", "inputTokens"],
  ["output", "outputTokens"],
  ["cacheRead", "cacheReadInputTokens"],
  ["cacheCreation", "cacheCreationInputTokens"],
];

function modelUsageTotal(modelUsage) {
  const models = Object.values(modelUsage ?? {});
  return present(
    MODEL_USAGE_FIELDS.map(([field, key]) => {
      const counts = models.map((model) => count(model?.[key])).filter((each) => each !== null);
      return [field, counts.length > 0 ? counts.reduce((sum, each) => sum + each) : null];
    }),
  );
}

function executionUsageFromMessages(messages) {
  const { modelUsage, usage } = resultOf(messages) ?? {};
  const total = modelUsageTotal(modelUsage);
  if (total !== null) return total;
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null;
  return tokenUsage(usage);
}

function stopReasonFromMessages(messages) {
  if (!Array.isArray(messages)) return null;
  const result = resultOf(messages);
  const lastAssistant = messages.findLast((m) => m?.type === "assistant");
  const subtype =
    typeof result?.subtype === "string" && result.subtype !== "success" ? result.subtype : null;
  for (const candidate of [result?.stop_reason, lastAssistant?.message?.stop_reason, subtype]) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (STOP_REASON_PATTERN.test(trimmed)) return trimmed;
    }
  }
  return null;
}

const MAX_MODELS = 8;

function runFacts(
  {
    turns = null,
    durationMs = null,
    costUsd = null,
    models = [],
    subagents = null,
    workflows = null,
    resetsAt = null,
    resetsWindow = null,
    errorType = null,
    errorCode = null,
    requestId = null,
    usage = null,
    windows = null,
  },
  { failureClass = "", maxTurns = "", credential = "", fallbackReason = "" } = {},
) {
  const limitStop = failureClass === "rate-limit" && Boolean(resetsAt);
  const failed = failureClass !== "";
  return {
    failureClass,
    resetsAt: limitStop ? resetsAt : null,
    resetsWindow: limitStop ? resetsWindow : null,
    errorType: failed ? errorType : null,
    errorCode: failed ? errorCode : null,
    requestId: failed ? requestId : null,
    credential: CREDENTIAL_PATTERN.test(credential) ? credential : null,
    fallbackReason: FALLBACK_REASONS.includes(fallbackReason) ? fallbackReason : null,
    turns,
    durationMs,
    costUsd,
    maxTurns: COUNT_PATTERN.test(maxTurns) ? Number(maxTurns) : null,
    models: models.slice(0, MAX_MODELS),
    subagents,
    workflows,
    usage,
    windows,
  };
}

const RECORD_MARKER = "lane-outcome ";
const LANE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const RECORD_MAX_LENGTH = 1024;

const FAILURE_CLASSES = [
  "auth",
  "credit-stop",
  "credential-stop",
  "rate-limit",
  "overloaded",
  "max-turns",
  "timeout",
  "install-failed",
  "no-execution",
  "sandbox-unavailable",
  "skipped-validation",
  "incomplete",
  "review-unposted",
  "shell-failed",
  "no-credential",
  "no-outcome",
  "other",
];
const SECRET_NAME_PATTERN =
  /^(?:(?:[A-Z][A-Z0-9_]{0,75}_)?CLAUDE_CODE_OAUTH_TOKEN|[A-Z][A-Z0-9_]{0,84}_CLAUDE_API_KEY)$/u;
const GITHUB_CALL_COUNTERS = [
  ["github-token", "githubToken"],
  ["lanes-app", "lanesApp"],
];
const RUN_ID_PATTERN = /^[1-9]\d{0,15}$/u;
const RUN_ATTEMPT_PATTERN = /^[1-9]\d{0,3}$/u;
const JOB_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,99}$/u;

function callCounts(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const counts = { requests: 0, graphql: 0, notModified: 0 };
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const fields = line.trim().split(/\s+/u);
    if (fields[0] === "304") counts.notModified += 1;
    else counts.requests += 1;
    if (fields[5] === "graphql" || fields[1] === "graphql") counts.graphql += 1;
  }
  return counts;
}

function hash(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/u;

function parseTraceparentHeader(header) {
  if (typeof header !== "string") return null;
  const match = TRACEPARENT_PATTERN.exec(header.trim());
  if (!match) return null;
  const [, version, traceId, parentSpanId] = match;
  if (version === "ff" || /^0+$/u.test(traceId) || /^0+$/u.test(parentSpanId)) {
    return null;
  }
  return { traceId, parentSpanId };
}

function runContext({
  runId = "",
  runAttempt = "",
  job = "",
  jobId = "",
  laneId = "",
  credential = "",
  budgetDir = "",
  parentTraceparent = "",
} = {}) {
  const run = RUN_ID_PATTERN.test(runId) ? Number(runId) : null;
  const attempt = RUN_ATTEMPT_PATTERN.test(runAttempt) ? Number(runAttempt) : null;
  const parsedParent = parseTraceparentHeader(parentTraceparent);
  const traceId = parsedParent
    ? parsedParent.traceId
    : run === null || attempt === null
      ? null
      : hash(`lane-outcome:${run}:${attempt}`).slice(0, 32);
  const spanId =
    traceId === null || !JOB_PATTERN.test(job)
      ? null
      : hash(`${traceId}:${job}:${laneId}:${credential}`).slice(0, 16);
  const calls =
    budgetDir === ""
      ? []
      : GITHUB_CALL_COUNTERS.map(([file, key]) => [
          key,
          callCounts(path.join(budgetDir, file)),
        ]).filter(([, counts]) => counts !== null);
  return {
    runId: run,
    runAttempt: attempt,
    traceId,
    spanId,
    parentSpanId: parsedParent ? parsedParent.parentSpanId : null,
    jobId: JOB_PATTERN.test(jobId) ? jobId : null,
    githubCalls: calls.length > 0 ? Object.fromEntries(calls) : null,
  };
}

function credentialFacts(secret) {
  if (secret === null || !SECRET_NAME_PATTERN.test(secret)) return null;
  const key = /^([A-Z][A-Z0-9_]*)_CLAUDE_API_KEY$/u.exec(secret);
  if (key) return { secret, kind: "api-key", role: key[1] };
  const token = /^(?:([A-Z][A-Z0-9_]*)_)?CLAUDE_CODE_OAUTH_TOKEN$/u.exec(secret);
  if (!token) return null;
  return token[1] === undefined
    ? { secret, kind: "oauth-token" }
    : { secret, kind: "oauth-token", role: token[1] };
}

function recordOutcome(outcome, failureClass) {
  if (outcome === "success") {
    if (failureClass === "") return "success";
    return failureClass === "skipped-validation" ? "skip" : "failure";
  }
  if (outcome === "cancelled") return "cancellation";
  if (outcome === "skipped") return "skip";
  return failureClass === "timeout" ? "timeout" : "failure";
}

const CONTEXT_FIELDS = "runId runAttempt traceId spanId parentSpanId jobId githubCalls".split(" ");

function factRecord(
  facts,
  {
    laneId = "",
    outcome = "",
    handoff = "",
    shellFailed = false,
    recordClass = facts.failureClass,
    context = {},
  },
) {
  const credential = credentialFacts(facts.credential);
  const missing = [
    ...(LANE_ID_PATTERN.test(laneId) ? [] : ["lane-id"]),
    ...(credential === null ? ["credential"] : []),
  ];
  if (missing.length > 0) return { record: null, missing };
  const knownClass = FAILURE_CLASSES.includes(recordClass) ? recordClass : "other";
  const record = present([
    ["v", 1],
    ["lane", laneId],
    ["outcome", recordOutcome(outcome, recordClass)],
    ["class", recordClass === "" ? null : knownClass],
    ["credential", credential],
    ["handoff", handoff === "true" ? true : null],
    ["shellFailed", shellFailed === true ? true : null],
    ["fallback", present([["reason", facts.fallbackReason]])],
    [
      "resets",
      facts.resetsAt === null
        ? null
        : present([
            ["at", facts.resetsAt],
            ["window", facts.resetsWindow],
          ]),
    ],
    [
      "error",
      present([
        ["type", facts.errorType],
        ["code", facts.errorCode],
        ["requestId", facts.requestId],
      ]),
    ],
    ["turns", facts.turns !== null && facts.turns <= COUNT_MAX ? facts.turns : null],
    ["maxTurns", facts.maxTurns],
    ["subagents", facts.subagents],
    ["workflows", facts.workflows],
    ["durationMs", facts.durationMs],
    ["costUsd", facts.costUsd],
    ...CONTEXT_FIELDS.map((field) => [field, context[field] ?? null]),
    ["usage", facts.usage],
    ["windows", facts.windows],
    ["models", facts.models.length > 0 ? facts.models : null],
  ]);
  for (const field of ["models", "usage", "windows", "githubCalls", "workflows", "subagents"]) {
    if (JSON.stringify(record).length <= RECORD_MAX_LENGTH) break;
    delete record[field];
  }
  return { record, missing };
}

function laneReport(run, inputs = {}) {
  return factRecord(runFacts(run, inputs), inputs);
}

function recordText(record) {
  return record === null ? "" : `${RECORD_MARKER}${JSON.stringify(record)}`;
}

module.exports = {
  apiErrorFacts,
  CLASS_PATTERN,
  classifyExecutionFile,
  COUNT_MAX,
  CREDENTIAL_PATTERN,
  creditStopResetsAt,
  FAILURE_CLASSES,
  FALLBACK_REASONS,
  executionUsageFromMessages,
  failedShellCalls,
  isCreditStop,
  runContext,
  SECRET_NAME_PATTERN,
  LANE_ID_PATTERN,
  laneReport,
  linesToMessages,
  MAX_MODELS,
  MODEL_PATTERN,
  rateLimitWindows,
  readLegLog,
  readMessages,
  readRunRecord,
  runRecordFromMessages,
  recordText,
  startCountsOf,
  stopReasonFromMessages,
  WINDOW_PATTERN,
};
