"use strict";

const {
  apiErrorFacts,
  classifyExecutionFile,
  creditStopResetsAt,
  limitStopFrom,
  rateLimitWindows,
  readMessages,
  runRecordFromMessages,
} = require("../report-lane-outcome/classify.cjs");

// Aliases that name no family: the account, provider or mode picks the model
// (https://code.claude.com/docs/en/model-config#model-aliases).
const ALIASES_WITHOUT_FAMILY = new Set(["best", "default", "opusplan"]);
const TOOL_NAME_PATTERN = /^[\w.:-]{1,100}$/u;
const USAGE_WARNING_UTILIZATION = 0.7;
const LIMIT_MASKED_CLASSES = new Set(["timeout", "other"]);

const REFUSED_STATUSES = [401, 402];

const NEXT_STEPS = {
  "": "",
  "credit-stop":
    "credits used up: the subscription job runs; the owner rotates a key by hand when needed",
  auth: "credential unusable: 401 or 402 hands off to the subscription job, 403 (permission) stops the run; the owner fixes the key by hand",
  "rate-limit": "limit stop: rerun after the reset",
  overloaded: "API overloaded: rerun later",
  "max-turns": "turn cap: raise max-turns or narrow the task",
  timeout: "leg timeout: raise leg-timeout-minutes or narrow the task",
  other: "see the step log",
};

const FALLBACK_NOTES = {
  auth: "credential refused: the fallback job runs instead; the owner replaces the secret",
  "credit-stop": "credits used up: the fallback job runs instead",
  "limit-stop": "limit stop: the fallback job runs instead",
};

const LAST_LEG_NOTES = {
  auth: "credential refused: handed off, no further leg runs; the owner replaces the secret",
  "credit-stop": "credits used up: handed off, no further leg runs",
  "limit-stop": "limit stop: handed off, no further leg runs",
};

function handoffReason(
  leg,
  failureClass,
  errorStatus,
  { fallbackReady = false, limitStop = false, creditStop = false } = {},
) {
  const refused =
    failureClass === "auth" && REFUSED_STATUSES.includes(errorStatus);
  if (leg.leg === "api-key") {
    if (failureClass === "credit-stop") return "credit-stop";
    return refused ? "auth" : "";
  }
  if (leg.leg !== "subscription" || !fallbackReady || failureClass === "") {
    return "";
  }
  if (creditStop) return "credit-stop";
  if (refused) return "auth";
  return failureClass === "rate-limit" && limitStop ? "limit-stop" : "";
}

function linesToMessages(text) {
  const messages = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      messages.push(JSON.parse(line));
    } catch {}
  }
  return messages;
}

function finalResult(messages) {
  return messages.findLast((message) => message?.type === "result");
}

function apiErrorStatus(messages) {
  const status = messages.at(-1)?.api_error_status;
  return Number.isInteger(status) ? status : null;
}

function cliMessage(messages, failureClass) {
  if (failureClass !== "credit-stop" && failureClass !== "rate-limit")
    return null;
  const result = finalResult(messages);
  const assistants = messages.filter((m) => m?.type === "assistant");
  const modelWrote =
    assistants.some((m) => typeof m.error !== "string") ||
    (result?.usage?.output_tokens ?? 0) !== 0;
  if (modelWrote || typeof result?.result !== "string") return null;
  const line = result.result.split("\n")[0].replaceAll("::", ": :").trim();
  return line === "" ? null : line.slice(0, 200);
}

/** The family an alias or a full model ID names, such as `opus`; null when it names none. */
function modelFamily(model) {
  const name = model.toLowerCase().replace(/\[.*\]$/u, "");
  if (/^[a-z]+$/u.test(name)) {
    return ALIASES_WITHOUT_FAMILY.has(name) ? null : name;
  }
  return /claude-(?:[\d.]+-)*([a-z]+)/u.exec(name)?.[1] ?? null;
}

/** Whether only other families than the asked one answered; null when that cannot be judged. */
function otherFamilyAnswered(asked, models) {
  const family = modelFamily(asked);
  const answered = models.map(modelFamily);
  if (family === null || answered.length === 0) return null;
  if (answered.includes(family)) return false;
  return answered.includes(null) ? null : true;
}

function legRecord({
  config,
  leg,
  startedAt,
  endedAt,
  exitCode,
  messages,
  failureClass,
  resets,
  next,
  message = null,
}) {
  const result = finalResult(messages) ?? {};
  const denials = Array.isArray(result.permission_denials)
    ? result.permission_denials
    : [];
  const usage = result.usage ?? {};
  const count = (value) =>
    Number.isInteger(value) && value >= 0 ? value : null;
  const amount = (value) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? value
      : null;
  const modelUsage =
    result.modelUsage && typeof result.modelUsage === "object"
      ? result.modelUsage
      : {};
  const facts = failureClass === "" ? {} : apiErrorFacts(messages);
  return {
    run_id: config.runId,
    lane: config.lane,
    role: config.role,
    leg: 1,
    credential: leg.leg,
    secret: leg.name,
    cli_version: config.cliVersion,
    model: config.model,
    other_family_answered: otherFamilyAnswered(
      config.model,
      runRecordFromMessages(messages).models,
    ),
    ...(config.effort === "" ? {} : { effort: config.effort }),
    permission_mode: config.permissionMode,
    started_at: startedAt,
    ended_at: endedAt,
    duration_ms: count(result.duration_ms),
    exit_code: exitCode,
    total_cost_usd: amount(result.total_cost_usd),
    models_used: Object.fromEntries(
      Object.entries(modelUsage).map(([name, u]) => [
        name,
        {
          cost_usd: amount(u?.costUSD),
          input_tokens: count(u?.inputTokens),
          output_tokens: count(u?.outputTokens),
        },
      ]),
    ),
    num_turns: count(result.num_turns),
    is_error: typeof result.is_error === "boolean" ? result.is_error : null,
    class: failureClass,
    api_error_status: apiErrorStatus(messages),
    error_type: facts.errorType ?? null,
    error_code: facts.errorCode ?? null,
    request_id: facts.requestId ?? null,
    message: message ?? cliMessage(messages, failureClass),
    resets,
    usage: {
      input_tokens: count(usage.input_tokens),
      output_tokens: count(usage.output_tokens),
      cache_read_input_tokens: count(usage.cache_read_input_tokens),
      cache_creation_input_tokens: count(usage.cache_creation_input_tokens),
    },
    rate_limits: Object.fromEntries(
      Object.entries(rateLimitWindows(messages)).map(([window, info]) => [
        window,
        {
          utilization: info.utilization,
          resets_at: info.resetsAt,
          status: info.status,
        },
      ]),
    ),
    denials: {
      count: denials.length,
      tools: [
        ...new Set(
          denials
            .map((d) => d?.tool_name)
            .filter((name) => TOOL_NAME_PATTERN.test(name ?? "")),
        ),
      ],
    },
    next,
  };
}

function usageWarning(record) {
  const near = Object.entries(record.rate_limits ?? {}).filter(
    ([, info]) =>
      info.status !== "allowed" ||
      (info.utilization ?? 0) >= USAGE_WARNING_UTILIZATION,
  );
  if (near.length === 0) return null;
  const windows = near.map(([window, info]) =>
    [
      `window=${window}`,
      info.utilization === null ? "" : `utilization=${info.utilization}`,
      `status=${info.status}`,
      info.resets_at === null ? "" : `resets=${info.resets_at}`,
    ]
      .filter(Boolean)
      .join(" "),
  );
  return `::warning title=run-claude-cli usage::${record.secret} is near a subscription usage limit: ${windows.join("; ")}`;
}

function modelNote(record, models) {
  return record.other_family_answered
    ? `Asked for model ${record.model}, but another family answered: ${models}`
    : "";
}

function rejectionInForce(messages) {
  const at = messages.findLastIndex(
    (message) => message?.type === "rate_limit_event",
  );
  return (
    at !== -1 &&
    messages[at].rate_limit_info?.status === "rejected" &&
    !messages
      .slice(at + 1)
      .some(
        (message) => message?.type === "assistant" || message?.type === "user",
      )
  );
}

function judgeLeg({
  leg,
  executionFile,
  exitCode,
  timedOut,
  limitResets = null,
}) {
  const messages = readMessages(executionFile) ?? [];
  if (limitResets !== null) {
    return { failureClass: "rate-limit", resets: limitResets, messages };
  }
  const result = finalResult(messages);
  if (!timedOut && exitCode === 0 && result && result.is_error === false) {
    return { failureClass: "", resets: null, messages };
  }
  let { failureClass } = classifyExecutionFile(executionFile, {
    timedOut,
    detectCreditStop: leg.leg === "api-key",
    exitCode,
  });
  if (failureClass === "credit-stop") {
    return { failureClass, resets: creditStopResetsAt(messages), messages };
  }
  const { resetsAt } = limitStopFrom(messages);
  if (
    leg.leg !== "api-key" &&
    resetsAt !== null &&
    LIMIT_MASKED_CLASSES.has(failureClass) &&
    rejectionInForce(messages)
  ) {
    failureClass = "rate-limit";
  }
  return {
    failureClass,
    resets: failureClass === "rate-limit" ? resetsAt : null,
    messages,
  };
}

function errorTokens(record) {
  return [
    ["api_error_status", record.api_error_status],
    ["error_type", record.error_type],
    ["error_code", record.error_code],
    ["request_id", record.request_id],
  ]
    .filter(([, value]) => value !== null && value !== undefined)
    .map(([key, value]) => `${key}=${value}`)
    .join(" ");
}

function stopNote(record, reason) {
  const notes =
    record.next === "fallback"
      ? FALLBACK_NOTES
      : record.next === null
        ? LAST_LEG_NOTES
        : {};
  if (Object.hasOwn(notes, reason)) return notes[reason];
  return Object.hasOwn(NEXT_STEPS, record.class)
    ? NEXT_STEPS[record.class]
    : NEXT_STEPS.other;
}

function summaryTable(records, reason = "") {
  const cell = (value) =>
    String(value ?? "")
      .replaceAll("|", "\\|")
      .replaceAll("`", "'");
  const rows = records.map(
    (r) =>
      `| ${r.leg} | ${cell(r.secret)} | ${cell(r.class || "success")} | ${cell(errorTokens(r))} | ${cell(r.num_turns)} | ${cell(r.denials.count)} | ${cell(r.resets)} | ${cell(r.next)} | ${cell(stopNote(r, reason))} |`,
  );
  return [
    "| Leg | Secret | Class | Error | Turns | Denials | Resets | Next | Stop |",
    "|---|---|---|---|---|---|---|---|---|",
    ...rows,
  ].join("\n");
}

function structuredOutputText(config, laneClass, value) {
  if (config.jsonSchema === "" || laneClass !== "") return null;
  return value !== null && typeof value === "object"
    ? JSON.stringify(value)
    : null;
}

module.exports = {
  apiErrorStatus,
  errorTokens,
  finalResult,
  handoffReason,
  judgeLeg,
  legRecord,
  linesToMessages,
  modelNote,
  structuredOutputText,
  summaryTable,
  usageWarning,
};
