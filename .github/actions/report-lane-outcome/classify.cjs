"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function classFromStatus(status) {
  if (status === 401 || status === 402 || status === 403) return "auth";
  if (status === 429) return "rate-limit";
  if (status >= 500 && status < 600) return "overloaded";
  return "other";
}

const ERROR_TYPE_ALLOWLIST = [
  ["authentication_error", "auth"],
  ["billing_error", "auth"],
  ["permission_error", "auth"],
  ["rate_limit_error", "rate-limit"],
  ["overloaded_error", "overloaded"],
  ["timeout_error", "overloaded"],
  ["api_error", "overloaded"],
];

function matchErrorType(text) {
  for (const [errorType, failureClass] of ERROR_TYPE_ALLOWLIST) {
    if (text.includes(`"type":"${errorType}"`)) {
      return { errorType, failureClass };
    }
  }
  return { errorType: null, failureClass: "other" };
}

function toStringLikeJq(value) {
  return typeof value === "string" ? value : JSON.stringify(value);
}

const resultOf = (messages) =>
  messages.findLast((message) => message?.type === "result");

const isoSeconds = (date) =>
  Number.isNaN(date.getTime())
    ? null
    : date.toISOString().replace(/\.000Z$/u, "Z");

function present(entries) {
  const kept = entries.filter(([, value]) => value !== null);
  return kept.length > 0 ? Object.fromEntries(kept) : null;
}

function readMessages(executionFilePath) {
  if (!executionFilePath || !fs.existsSync(executionFilePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(executionFilePath, "utf8"));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const CREDIT_STOP_STATUSES = new Set([400, 402, 429]);
const CREDIT_STOP_ERRORS = new Set([
  "billing_error",
  "rate_limit",
  "invalid_request",
]);
const CREDIT_STOP_PHRASES = [
  /credit balance is too low/iu,
  /you have reached your specified (?:workspace )?api usage limits/iu,
  /you have reached your api usage limits/iu,
  /enforced_spend_limit_reached/u,
];
const REGAIN_ACCESS =
  /regain access on (\d{4}-\d{2}-\d{2}) at (\d{2}):(\d{2}) UTC/u;

function cliOnlyRun(messages) {
  const result = resultOf(messages);
  if (result?.is_error !== true) return null;
  const assistants = messages.filter((m) => m?.type === "assistant");
  const content = assistants.flatMap((m) =>
    Array.isArray(m.message?.content) ? m.message.content : [],
  );
  if (content.some((block) => block?.type === "tool_use")) return null;
  if (assistants.some((m) => typeof m.error !== "string")) return null;
  const outputTokens = result.usage?.output_tokens;
  if (outputTokens !== undefined && outputTokens !== 0) return null;
  return { result, assistants, content };
}

function cliOnlyText({ result, content }) {
  return [
    typeof result.result === "string" ? result.result : "",
    ...(Array.isArray(result.errors) ? result.errors : []).map(toStringLikeJq),
    ...content
      .filter((block) => block?.type === "text")
      .map((block) => String(block.text ?? "")),
  ].join("\n");
}

function creditStopText(messages) {
  const run = cliOnlyRun(messages);
  if (run === null) return null;
  const { result, assistants } = run;
  const status = result.api_error_status;
  if (status === 403 || assistants.some((m) => m.api_error_status === 403)) {
    return null;
  }
  const statusMatches =
    typeof status === "number" && CREDIT_STOP_STATUSES.has(status);
  const errorMatches = assistants.some((m) => CREDIT_STOP_ERRORS.has(m.error));
  if (!statusMatches && !errorMatches) return null;
  const text = cliOnlyText(run);
  return CREDIT_STOP_PHRASES.some((phrase) => phrase.test(text)) ? text : null;
}

function isCreditStop(messages, { exitCode = null } = {}) {
  if (!Array.isArray(messages) || exitCode === 0) return false;
  return creditStopText(messages) !== null;
}

function creditStopResetsAt(messages) {
  const text = Array.isArray(messages) ? creditStopText(messages) : null;
  const match = text?.match(REGAIN_ACCESS);
  return match
    ? isoSeconds(new Date(`${match[1]}T${match[2]}:${match[3]}:00Z`))
    : null;
}

function apiErrorFacts(messages) {
  const run = Array.isArray(messages) ? cliOnlyRun(messages) : null;
  const none = { errorType: null, errorCode: null, requestId: null };
  if (run === null) return none;
  const text = cliOnlyText(run);
  const match = (pattern) => text.match(pattern)?.[1] ?? null;
  return {
    errorType: match(/"error":\{"type":"([a-z_]{1,40})"/u),
    errorCode: match(/"error_code":"([a-z0-9_]{1,64})"/u),
    requestId: match(/\b(req_[A-Za-z0-9]{8,64})\b/u),
  };
}

const DENIAL_TEXTS = [
  /^This command requires approval$/u,
  /^Permission to use Bash (?:with command [\s\S]* )?has been denied\b/u,
];
const FAILED_SHELL_MIN_CALLS = 3;
function resultText(block) {
  if (typeof block.content === "string") return block.content;
  return (Array.isArray(block.content) ? block.content : [])
    .map((part) => (part?.type === "text" ? String(part.text ?? "") : ""))
    .join("\n");
}
function failedShellCalls(messages, minCalls = FAILED_SHELL_MIN_CALLS) {
  if (!Array.isArray(messages)) return 0;
  const blocks = (type) =>
    messages
      .flatMap((m) =>
        Array.isArray(m?.message?.content) ? m.message.content : [],
      )
      .filter((block) => block?.type === type);
  const result = resultOf(messages);
  const denied = new Set(
    (Array.isArray(result?.permission_denials)
      ? result.permission_denials
      : []
    ).map((denial) => denial?.tool_use_id),
  );
  const shellIds = new Set(
    blocks("tool_use")
      .filter((block) => block.name === "Bash" && !denied.has(block.id))
      .map((block) => block.id),
  );
  const results = blocks("tool_result").filter(
    (block) =>
      shellIds.has(block.tool_use_id) &&
      !DENIAL_TEXTS.some((pattern) => pattern.test(resultText(block))),
  );
  return results.length >= Math.max(1, minCalls) &&
    results.every((block) => block.is_error === true)
    ? results.length
    : 0;
}

function classifyExecutionFile(
  executionFilePath,
  {
    timedOut = false,
    maxTurns = "",
    installFailed = false,
    detectCreditStop = false,
    exitCode = null,
  } = {},
) {
  const fallbackClass = timedOut ? "timeout" : "other";
  if (!executionFilePath || !fs.existsSync(executionFilePath)) {
    return {
      reviewDetail: "(no execution file was produced)",
      failureClass: timedOut
        ? "timeout"
        : installFailed
          ? "install-failed"
          : "no-execution",
    };
  }

  const messages = readMessages(executionFilePath);
  const last = messages?.at(-1);
  if (last === undefined || last === null) {
    return {
      reviewDetail: "(execution file present but unparsable)",
      failureClass: fallbackClass,
    };
  }

  const status = last.api_error_status;
  let failureClass;
  let errorType = null;
  if (timedOut) {
    failureClass = "timeout";
  } else if (detectCreditStop && isCreditStop(messages, { exitCode })) {
    failureClass = "credit-stop";
  } else if (typeof status === "number") {
    failureClass = classFromStatus(status);
  } else if (
    last.subtype === "error_max_turns" ||
    (last.subtype === "success" &&
      /^\d{1,6}$/u.test(maxTurns) &&
      Number.isInteger(last.num_turns) &&
      last.num_turns > Number(maxTurns))
  ) {
    failureClass = "max-turns";
  } else {
    const text = (Array.isArray(last.errors) ? last.errors : [])
      .map(toStringLikeJq)
      .join("\n");
    const matched = matchErrorType(text);
    failureClass = matched.failureClass;
    errorType = matched.errorType;
  }

  const projection = {
    subtype: last.subtype ?? null,
    is_error: last.is_error ?? null,
    num_turns: last.num_turns ?? null,
    duration_ms: last.duration_ms ?? null,
    total_cost_usd: last.total_cost_usd ?? null,
    api_error_status: status ?? null,
    error_type: errorType,
    class: failureClass,
  };

  return { reviewDetail: JSON.stringify(projection), failureClass };
}

const CREDENTIAL_PATTERN = /^[A-Z][A-Z0-9_]{0,99}$/u;
const MODEL_PATTERN = /^[\w.:@[\]-]{1,100}$/u;
const COUNT_PATTERN = /^\d{1,6}$/u;
const COUNT_MAX = 999999;
const CLASS_PATTERN = /^[a-z][a-z-]{0,39}$/u;
const STOP_REASON_PATTERN = /^[a-z0-9][a-z0-9_:-]{0,63}$/iu;
const WINDOW_PATTERN = /^[a-z0-9_]{1,40}$/u;
const FALLBACK_REASONS = [
  "credit-stop",
  "auth",
  "no-key",
  "limit-stop",
  "api-keys-disabled",
];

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
    .findLast(
      (event) =>
        event?.status === "rejected" && isoFromEpoch(event.resetsAt) !== null,
    );
  if (!info) return { resetsAt: null, resetsWindow: null };
  return {
    resetsAt: isoFromEpoch(info.resetsAt),
    resetsWindow: WINDOW_PATTERN.test(info.rateLimitType ?? "")
      ? info.rateLimitType
      : null,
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
  const count = (value) =>
    Number.isSafeInteger(value) && value >= 0 ? value : null;
  const usage = leg?.usage ?? {};
  const limits = leg?.rate_limits ?? {};
  return {
    usage: present([
      ["input", count(usage.input_tokens)],
      ["output", count(usage.output_tokens)],
      ["cacheRead", count(usage.cache_read_input_tokens)],
      ["cacheCreation", count(usage.cache_creation_input_tokens)],
    ]),
    windows: present(
      RATE_LIMIT_WINDOWS.filter((window) =>
        RATE_LIMIT_STATUSES.includes(limits[window]?.status),
      ).map((window) => [
        window,
        present([
          ["utilization", fraction(limits[window].utilization)],
          [
            "resetsAt",
            ISO_PATTERN.test(limits[window].resets_at ?? "")
              ? limits[window].resets_at
              : null,
          ],
          ["status", limits[window].status],
        ]),
      ]),
    ),
  };
}

function readRunRecord(executionFilePath) {
  const messages = readMessages(executionFilePath) ?? [];
  const result = resultOf(messages);
  const turns = result?.num_turns;
  const usage = result?.modelUsage;
  const cost = result?.total_cost_usd;
  const duration = result?.duration_ms;
  return {
    turns: Number.isInteger(turns) && turns >= 0 ? turns : null,
    durationMs:
      Number.isSafeInteger(duration) && duration >= 0 ? duration : null,
    costUsd:
      typeof cost === "number" && Number.isFinite(cost) && cost >= 0
        ? cost
        : null,
    models:
      usage && typeof usage === "object" && !Array.isArray(usage)
        ? Object.keys(usage).filter((key) => MODEL_PATTERN.test(key))
        : [],
    ...limitStopFrom(messages),
    ...apiErrorFacts(messages),
  };
}

function readExecutionUsage(executionFilePath) {
  const messages = readMessages(executionFilePath) ?? [];
  const result = resultOf(messages);
  const usage = result?.usage;
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null;
  const count = (value) =>
    Number.isSafeInteger(value) && value >= 0 ? value : null;
  return present([
    ["input", count(usage.input_tokens)],
    ["output", count(usage.output_tokens)],
    ["cacheRead", count(usage.cache_read_input_tokens)],
    ["cacheCreation", count(usage.cache_creation_input_tokens)],
  ]);
}

function stopReasonFromMessages(messages) {
  if (!Array.isArray(messages)) return null;
  const result = resultOf(messages);
  const lastAssistant = messages.findLast((m) => m?.type === "assistant");
  const subtype =
    typeof result?.subtype === "string" && result.subtype !== "success"
      ? result.subtype
      : null;
  for (const candidate of [
    result?.stop_reason,
    lastAssistant?.message?.stop_reason,
    subtype,
  ]) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (STOP_REASON_PATTERN.test(trimmed)) return trimmed;
    }
  }
  return null;
}

function readStopReason(executionFilePath) {
  return stopReasonFromMessages(readMessages(executionFilePath));
}

const MAX_MODELS = 8;

function runFacts(
  {
    turns = null,
    durationMs = null,
    costUsd = null,
    models = [],
    resetsAt = null,
    resetsWindow = null,
    errorType = null,
    errorCode = null,
    requestId = null,
    usage = null,
    windows = null,
  },
  {
    failureClass = "",
    maxTurns = "",
    credential = "",
    fallbackReason = "",
  } = {},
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
    fallbackReason: FALLBACK_REASONS.includes(fallbackReason)
      ? fallbackReason
      : null,
    turns,
    durationMs,
    costUsd,
    maxTurns: COUNT_PATTERN.test(maxTurns) ? Number(maxTurns) : null,
    models: models.slice(0, MAX_MODELS),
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

const TRACEPARENT_PATTERN =
  /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/u;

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
  laneId = "",
  credential = "",
  budgetDir = "",
  parentTraceparent = "",
} = {}) {
  const run = RUN_ID_PATTERN.test(runId) ? Number(runId) : null;
  const attempt = RUN_ATTEMPT_PATTERN.test(runAttempt)
    ? Number(runAttempt)
    : null;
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
    githubCalls: calls.length > 0 ? Object.fromEntries(calls) : null,
  };
}

function credentialFacts(secret) {
  if (secret === null || !SECRET_NAME_PATTERN.test(secret)) return null;
  const key = /^([A-Z][A-Z0-9_]*)_CLAUDE_API_KEY$/u.exec(secret);
  if (key) return { secret, kind: "api-key", role: key[1] };
  const token = /^(?:([A-Z][A-Z0-9_]*)_)?CLAUDE_CODE_OAUTH_TOKEN$/u.exec(
    secret,
  );
  if (!token) return null;
  return token[1] === undefined
    ? { secret, kind: "oauth-token" }
    : { secret, kind: "oauth-token", role: token[1] };
}

function recordOutcome(outcome, failureClass) {
  if (failureClass === "skipped-validation") return "skip";
  if (outcome === "success") return failureClass === "" ? "success" : "failure";
  if (outcome === "cancelled") return "cancellation";
  if (outcome === "skipped") return "skip";
  return failureClass === "timeout" ? "timeout" : "failure";
}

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
  const record = present([
    ["v", 1],
    ["lane", laneId],
    ["outcome", recordOutcome(outcome, recordClass)],
    [
      "class",
      recordClass === ""
        ? null
        : FAILURE_CLASSES.includes(recordClass)
          ? recordClass
          : "other",
    ],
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
    [
      "turns",
      facts.turns !== null && facts.turns <= COUNT_MAX ? facts.turns : null,
    ],
    ["maxTurns", facts.maxTurns],
    ["durationMs", facts.durationMs],
    ["costUsd", facts.costUsd],
    ["runId", context.runId ?? null],
    ["runAttempt", context.runAttempt ?? null],
    ["traceId", context.traceId ?? null],
    ["spanId", context.spanId ?? null],
    ["parentSpanId", context.parentSpanId ?? null],
    ["githubCalls", context.githubCalls ?? null],
    ["usage", facts.usage],
    ["windows", facts.windows],
    ["models", facts.models.length > 0 ? facts.models : null],
  ]);
  for (const field of ["models", "usage", "windows", "githubCalls"]) {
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
  failedShellCalls,
  isCreditStop,
  runContext,
  SECRET_NAME_PATTERN,
  LANE_ID_PATTERN,
  laneReport,
  limitStopFrom,
  MAX_MODELS,
  rateLimitWindows,
  readExecutionUsage,
  readLegLog,
  readMessages,
  readRunRecord,
  readStopReason,
  recordText,
  STOP_REASON_PATTERN,
  stopReasonFromMessages,
  WINDOW_PATTERN,
};
