import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { invalidJsonMessage } from "#automation-core/config/json-syntax";

import { mergeActionOptions } from "../../scripts/merge-action-options.mts";
import {
  COMPARE_ROUTE,
  isPrivateRepository,
  isRelevantFileForLanguage,
  isTrueFlag,
  LANGUAGE_FILES,
  MAX_COMPARE_FILES,
  resolvePullRequestScan,
} from "./pull-request.mjs";

const SCAN_SETUP_REPOSITORY = "melodic-software/ci-workflows";
const SCAN_SETUP_PATHS = Object.freeze([
  ".github/codeql",
  ".github/workflows/maintenance-scan-codeql.yml",
]);

export const ALLOWED_LANGUAGES = Object.freeze(Object.keys(LANGUAGE_FILES));

const ALLOWED_LANGUAGE_SET = new Set(ALLOWED_LANGUAGES);
const AUTOBUILD_LANGUAGES = new Set(["go"]);
const REPOSITORY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const FORBIDDEN_BRANCH_CHARS = new Set(["~", "^", ":", "?", "*", "[", "\\"]);
const CATEGORY_LANGUAGE_RE = /(?:^|\/)language:([a-z0-9-]+)(?:$|\/)/iu;
const CODE_SECURITY_UNAVAILABLE_RE =
  /advanced security (?:must be enabled|is (?:not enabled|disabled|unavailable))|code (?:scanning|security) (?:is (?:not enabled|disabled|unavailable)|must be enabled)/iu;
const MS_PER_DAY = 86_400_000;
const MAX_COMMIT_TO_MERGE_MS = MS_PER_DAY;
const REQUEST_TIMEOUT_MS = 30_000;
const ANALYSES_ROUTE = "repos/{repo}/{x}/{x}";
const COMMITS_ROUTE = "repos/{repo}/commits";
const CONTENTS_ROUTE = "repos/{repo}/contents/{x}";
const AUTOMATION_CONFIG_PATHS = Object.freeze(["automation.json", ".github/automation.json"]);
const CHECKS_LANGUAGE_TO_CODEQL = new Map([
  ["dotnet", "csharp"],
  ["go", "go"],
  ["python", "python"],
  ["javascript", "javascript-typescript"],
  ["typescript", "javascript-typescript"],
]);

const DEFAULT_MIN_RATE_LIMIT_REMAINING = 400;
const DEFAULT_MAX_AGE_DAYS = 7;
const DEFAULT_BRANCH = "main";

const RESOLVE_OPTION_SPECS = [
  {
    key: "min-rate-limit-remaining",
    envVar: "MIN_RATE_LIMIT_REMAINING",
    defaultValue: "",
  },
  { key: "max-age-days", envVar: "MAX_AGE_DAYS", defaultValue: "" },
  { key: "force", envVar: "FORCE", defaultValue: "false" },
  {
    key: "default-branch",
    envVar: "DEFAULT_BRANCH",
    defaultValue: DEFAULT_BRANCH,
  },
  { key: "event-name", envVar: "EVENT_NAME", defaultValue: "" },
  { key: "base-sha", envVar: "BASE_SHA", defaultValue: "" },
  {
    key: "repository-visibility",
    envVar: "REPOSITORY_VISIBILITY",
    defaultValue: "",
  },
  { key: "is-private", envVar: "IS_PRIVATE", defaultValue: "" },
  { key: "is-fork", envVar: "IS_FORK", defaultValue: "" },
];

const KNOWN_RATE_LIMIT_RESOURCES = new Map([
  ["core", "core"],
  ["search", "search"],
  ["graphql", "graphql"],
  ["integration_manifest", "integration_manifest"],
  ["source_import", "source_import"],
  ["code_scanning_upload", "code_scanning_upload"],
  ["code_scanning_autofix", "code_scanning_autofix"],
  ["actions_runner_registration", "actions_runner_registration"],
  ["scim", "scim"],
  ["dependency_snapshots", "dependency_snapshots"],
  ["dependency_sbom", "dependency_sbom"],
  ["audit_log", "audit_log"],
  ["audit_log_streaming", "audit_log_streaming"],
  ["code_search", "code_search"],
]);

export function parseLanguages(raw) {
  let parsed;
  try {
    parsed = JSON.parse(String(raw ?? ""));
  } catch {
    throw new Error(
      'languages must be a valid JSON array, such as ["actions"]. Fix: correct it in the calling workflow',
    );
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("languages must be a non-empty JSON array");
  }
  const unique = [];
  const seen = new Set();
  for (const entry of parsed) {
    if (typeof entry !== "string" || !ALLOWED_LANGUAGE_SET.has(entry)) {
      throw new Error(
        `unsupported CodeQL language ${JSON.stringify(entry)}; allowed: ${ALLOWED_LANGUAGES.join(", ")}`,
      );
    }
    if (!seen.has(entry)) {
      seen.add(entry);
      unique.push(entry);
    }
  }
  return unique;
}

export function buildMatrix(languages) {
  return {
    include: languages.map((language) => ({
      language,
      build_mode: AUTOBUILD_LANGUAGES.has(language) ? "autobuild" : "none",
    })),
  };
}

export function deriveCodeqlLanguages(checksLanguages) {
  const derived = new Set(["actions"]);
  if (Array.isArray(checksLanguages)) {
    for (const entry of checksLanguages) {
      if (typeof entry !== "string") continue;
      const mapped = CHECKS_LANGUAGE_TO_CODEQL.get(entry);
      if (mapped) derived.add(mapped);
    }
  }
  return [...derived].sort((left, right) => left.localeCompare(right));
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readRawConfigText(response) {
  if (typeof response.text === "function") {
    return String(await response.text());
  }
  if (typeof response.json === "function") {
    return JSON.stringify(await response.json());
  }
  return "";
}

async function githubGet({ url, accept, route, token, fetchImpl, budgetDir, budgetTokenName }) {
  const response = await fetchImpl(url, {
    method: "GET",
    headers: {
      Accept: accept,
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  recordApiBudgetReading({
    dir: budgetDir,
    tokenName: budgetTokenName,
    status: response.status,
    headers: response.headers,
    route,
  });
  return response;
}

async function fetchAutomationConfig({
  baseUrl,
  repository,
  encodedBranch,
  token,
  fetchImpl,
  budgetDir,
  budgetTokenName,
}) {
  for (const configPath of AUTOMATION_CONFIG_PATHS) {
    const url = `${baseUrl}/repos/${repository}/contents/${configPath}?ref=${encodedBranch}`;
    const response = await githubGet({
      url,
      accept: "application/vnd.github.raw+json",
      route: CONTENTS_ROUTE,
      token,
      fetchImpl,
      budgetDir,
      budgetTokenName,
    });

    if (response.status === 404) {
      continue;
    }
    if (!response.ok) {
      throw new Error(
        `GET /repos/${repository}/contents/${configPath} failed with HTTP ${response.status}`,
      );
    }
    const rawText = await readRawConfigText(response);
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error(`${configPath} on the default branch: ${invalidJsonMessage(rawText)}`);
    }
    if (!isPlainObject(parsed)) {
      throw new Error(`${configPath} must contain a JSON object`);
    }
    return parsed;
  }
  return null;
}

function parseConfigMinRateLimit(value) {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(
      `checks.codeql.minRateLimitRemaining must be a non-negative integer, got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

function parseConfigMaxAgeDays(value) {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(
      `checks.codeql.maxAgeDays must be a positive number, got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

function resolveLanguagesFromChecks(checks, codeql) {
  if (codeql.languages !== undefined) {
    if (!Array.isArray(codeql.languages)) {
      throw new Error("checks.codeql.languages must be a JSON array");
    }
    if (codeql.languages.length > 0) {
      return parseLanguages(JSON.stringify(codeql.languages));
    }
  }
  if (checks.languages === undefined) {
    return ["actions"];
  }
  if (!Array.isArray(checks.languages)) {
    throw new Error("checks.languages must be a JSON array");
  }
  return deriveCodeqlLanguages(checks.languages);
}

function resolveFromAutomationConfig(config) {
  if (config === null) {
    return {
      languages: ["actions"],
      minRateLimitRemaining: undefined,
      maxAgeDays: undefined,
    };
  }
  if (config.checks !== undefined && !isPlainObject(config.checks)) {
    throw new Error("automation.json checks must be a JSON object");
  }
  const checks = config.checks ?? {};
  if (checks.codeql !== undefined && !isPlainObject(checks.codeql)) {
    throw new Error("automation.json checks.codeql must be a JSON object");
  }
  const codeql = checks.codeql ?? {};
  return {
    languages: resolveLanguagesFromChecks(checks, codeql),
    minRateLimitRemaining: parseConfigMinRateLimit(codeql.minRateLimitRemaining),
    maxAgeDays: parseConfigMaxAgeDays(codeql.maxAgeDays),
  };
}

export function extractAnalysisLanguage(analysis) {
  const category = String(analysis?.category ?? "").trim();
  if (!category) return null;
  const match = CATEGORY_LANGUAGE_RE.exec(category);
  return match ? match[1].toLowerCase() : null;
}

function readHeader(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") {
    return String(headers.get(name) ?? "").trim();
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return String(value ?? "").trim();
    }
  }
  return "";
}

function parseNumericHeader(headers, name) {
  const raw = readHeader(headers, name);
  if (!/^\d+$/u.test(raw)) return null;
  return Number.parseInt(raw, 10);
}

function formatNumericHeader(headers, name) {
  const parsed = parseNumericHeader(headers, name);
  return parsed !== null && Number.isSafeInteger(parsed) && parsed >= 0 ? String(parsed) : "na";
}

function formatResourceHeader(headers) {
  const raw = readHeader(headers, "x-ratelimit-resource");
  return KNOWN_RATE_LIMIT_RESOURCES.get(raw) ?? "na";
}

export function recordApiBudgetReading({
  dir,
  tokenName,
  status,
  headers,
  route = ANALYSES_ROUTE,
}) {
  if (!dir || !/^[a-z][a-z0-9-]{0,39}$/u.test(tokenName ?? "")) return;
  const parsedStatus = Number.parseInt(String(status), 10);
  const safeStatus =
    Number.isSafeInteger(parsedStatus) && parsedStatus >= 0 ? String(parsedStatus) : "0";
  const fields = [
    safeStatus,
    formatNumericHeader(headers, "x-ratelimit-limit"),
    formatNumericHeader(headers, "x-ratelimit-remaining"),
    formatNumericHeader(headers, "x-ratelimit-used"),
    formatNumericHeader(headers, "x-ratelimit-reset"),
    formatResourceHeader(headers),
    route,
  ];
  try {
    mkdirSync(path.join(dir, "api-budget"), { recursive: true });
    appendFileSync(path.join(dir, "api-budget", tokenName), `${fields.join(" ")}\n`, "utf8");
  } catch {}
}

function parseNonNegativeInt(raw, label, fallback) {
  const text = String(raw ?? "").trim();
  if (text === "") return fallback;
  if (!/^\d+$/u.test(text)) {
    throw new Error(`${label} must be a non-negative integer, got ${JSON.stringify(raw)}`);
  }
  return Number.parseInt(text, 10);
}

function parsePositiveNumber(raw, label, fallback) {
  const text = String(raw ?? "").trim();
  if (text === "") return fallback;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive number, got ${JSON.stringify(raw)}`);
  }
  return value;
}

function latestAnalysesByLanguage(analyses) {
  const latest = new Map();
  for (const analysis of analyses) {
    const language = extractAnalysisLanguage(analysis);
    if (!language || analysis.error) continue;
    const createdAtMs = Date.parse(String(analysis?.created_at ?? ""));
    if (!Number.isFinite(createdAtMs)) continue;
    const prior = latest.get(language);
    if (!prior || createdAtMs > prior.createdAtMs) {
      latest.set(language, {
        commitSha: String(analysis?.commit_sha ?? ""),
        createdAtMs,
      });
    }
  }
  return latest;
}

function createJsonReader(request) {
  const pending = new Map();
  const read = async (route, apiPath) => {
    const response = await request(route, apiPath);
    if (!response.ok) {
      throw new Error(`GET ${apiPath} failed with HTTP ${response.status}`);
    }
    return response.json();
  };
  return (route, apiPath) => {
    if (!pending.has(apiPath)) pending.set(apiPath, read(route, apiPath));
    return pending.get(apiPath);
  };
}

async function readChangedFiles(getJson, repository, base, head) {
  const { status, files } = await getJson(
    COMPARE_ROUTE,
    `/repos/${repository}/compare/${base}...${head}?per_page=1`,
  );
  if (status !== "ahead" || files.length >= MAX_COMPARE_FILES) {
    throw new Error(`no complete file list from ${base} to ${head}`);
  }
  return files.flatMap((file) => [file.filename, file.previous_filename ?? ""]);
}

async function readScanSetupChangeMs(getJson) {
  const dates = await Promise.all(
    SCAN_SETUP_PATHS.map(async (setupPath) => {
      const [latest] = await getJson(
        COMMITS_ROUTE,
        `/repos/${SCAN_SETUP_REPOSITORY}/commits?path=${encodeURIComponent(setupPath)}&per_page=1`,
      );
      return Date.parse(latest.commit.committer.date);
    }),
  );
  return Math.max(...dates);
}

async function resolveScanReason({
  language,
  entry,
  repository,
  headSha,
  maxAgeMs,
  nowMs,
  getJson,
}) {
  if (!entry) return "no-prior-analysis";
  if (nowMs - entry.createdAtMs >= maxAgeMs) return "stale-analysis";
  try {
    if (entry.commitSha !== headSha) {
      const files = await readChangedFiles(getJson, repository, entry.commitSha, headSha);
      if (files.some((file) => isRelevantFileForLanguage(language, file))) return "new-commits";
    }
    const setupChangeMs = await readScanSetupChangeMs(getJson);
    return setupChangeMs < entry.createdAtMs - MAX_COMMIT_TO_MERGE_MS ? null : "scan-setup-changed";
  } catch (error) {
    process.stdout.write(`Scanning ${language}: ${error.message}\n`);
    return "unknown-changes";
  }
}

function hasForbiddenBranchChars(branch) {
  for (const ch of branch) {
    const code = ch.codePointAt(0);
    if (code <= 0x20 || code === 0x7f || FORBIDDEN_BRANCH_CHARS.has(ch)) {
      return true;
    }
  }
  return /\s/u.test(branch);
}

function hasInvalidBranchSegment(branch) {
  for (const segment of branch.split("/")) {
    if (!segment || segment.startsWith(".") || segment.endsWith(".") || segment.endsWith(".lock")) {
      return true;
    }
  }
  return false;
}

function normalizeDefaultBranch(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return DEFAULT_BRANCH;
  const branch = trimmed.startsWith("refs/heads/") ? trimmed.slice("refs/heads/".length) : trimmed;
  const invalid = !branch || branch === "@" || branch.includes("..") || branch.includes("@{");
  if (invalid || hasForbiddenBranchChars(branch) || hasInvalidBranchSegment(branch)) {
    throw new Error(`default-branch is invalid: ${JSON.stringify(raw)}`);
  }
  return branch;
}

function extractMessageFromPayload(payload) {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    return String(payload.message ?? "").trim();
  }
  return "";
}

function parseMessageText(text) {
  if (!text) return "";
  try {
    return extractMessageFromPayload(JSON.parse(text));
  } catch {
    return text;
  }
}

async function readResponseMessage(response) {
  try {
    if (typeof response.text === "function") {
      return parseMessageText(String(await response.text()).trim());
    }
    if (typeof response.json === "function") {
      return extractMessageFromPayload(await response.json());
    }
  } catch {}
  return "";
}

function isCodeSecurityUnavailable(status, message) {
  return (status === 403 || status === 404) && CODE_SECURITY_UNAVAILABLE_RE.test(message);
}

function classifyNonOkResponse(status, message, repository) {
  if (isCodeSecurityUnavailable(status, message)) {
    return { shouldRun: false, skipReason: "code-security-unavailable" };
  }
  if (status === 404) {
    return { shouldRun: true, skipReason: "no-prior-analysis" };
  }
  throw new Error(`GET /repos/${repository}/code-scanning/analyses failed with HTTP ${status}`);
}

function normalizeApiBaseUrl(rawUrl) {
  let baseUrl = String(rawUrl);
  while (baseUrl.endsWith("/")) {
    baseUrl = baseUrl.slice(0, -1);
  }
  return baseUrl;
}

function encodeBranchPath(branch) {
  return branch
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

async function resolveScanInputs({
  rawLanguages,
  token,
  baseUrl,
  repository,
  encodedBranch,
  fetchImpl,
  budgetDir,
  budgetTokenName,
}) {
  const trimmedLanguages = String(rawLanguages ?? "").trim();
  const needsConfigResolution =
    trimmedLanguages === "" || trimmedLanguages.toLowerCase() === "auto";
  if (!needsConfigResolution) {
    return {
      languages: parseLanguages(trimmedLanguages),
      minRateLimitRemaining: undefined,
      maxAgeDays: undefined,
    };
  }
  if (!String(token ?? "").trim()) {
    throw new Error("token is required");
  }
  const config = await fetchAutomationConfig({
    baseUrl,
    repository,
    encodedBranch,
    token,
    fetchImpl,
    budgetDir,
    budgetTokenName,
  });
  return resolveFromAutomationConfig(config);
}

function evaluateRateLimitBudget(headers, minRemaining) {
  const rateLimitLimit = parseNumericHeader(headers, "x-ratelimit-limit");
  const rateLimitRemaining = parseNumericHeader(headers, "x-ratelimit-remaining");
  const effectiveFloor =
    rateLimitLimit !== null && rateLimitLimit > 0
      ? Math.min(minRemaining, Math.floor(rateLimitLimit * 0.5))
      : minRemaining;
  return {
    rateLimitRemaining,
    belowBudget: rateLimitRemaining !== null && rateLimitRemaining < effectiveFloor,
  };
}

function earlySkipDecision({ repositoryVisibility, isPrivate, eventName, isFork }) {
  if (isPrivateRepository(repositoryVisibility, isPrivate)) {
    return {
      shouldRun: false,
      skipReason: "private-repository",
      matrix: buildMatrix([]),
      rateLimitRemaining: null,
    };
  }
  if (eventName === "pull_request" && isTrueFlag(isFork)) {
    return {
      shouldRun: false,
      skipReason: "fork-pull-request",
      matrix: buildMatrix([]),
      rateLimitRemaining: null,
    };
  }
  return null;
}

async function resolveDefaultBranchScan({
  repository,
  encodedBranch,
  normalizedHeadSha,
  languages,
  matrix,
  minRemaining,
  maxAgeDays,
  now,
  request,
}) {
  const response = await request(
    ANALYSES_ROUTE,
    `/repos/${repository}/code-scanning/analyses?ref=refs/heads/${encodedBranch}&per_page=100`,
  );

  const { rateLimitRemaining, belowBudget } = evaluateRateLimitBudget(
    response.headers,
    minRemaining,
  );
  if (belowBudget) {
    return {
      shouldRun: false,
      skipReason: "rate-limit-budget",
      matrix,
      rateLimitRemaining,
    };
  }

  if (!response.ok) {
    const message = await readResponseMessage(response);
    const decision = classifyNonOkResponse(response.status, message, repository);
    return { ...decision, matrix, rateLimitRemaining };
  }

  const payload = await response.json();
  if (!Array.isArray(payload)) {
    throw new Error("code-scanning analyses response must be a JSON array");
  }

  const latest = latestAnalysesByLanguage(payload);
  const getJson = createJsonReader(request);
  const nowMs = now();
  const reasons = await Promise.all(
    languages.map((language) =>
      resolveScanReason({
        language,
        entry: latest.get(language),
        repository,
        headSha: normalizedHeadSha,
        maxAgeMs: maxAgeDays * MS_PER_DAY,
        nowMs,
        getJson,
      }),
    ),
  );
  const selected = languages.filter((_, index) => reasons[index]);
  if (selected.length === 0) {
    return {
      shouldRun: false,
      skipReason: "unchanged-within-freshness-window",
      matrix,
      rateLimitRemaining,
    };
  }
  return {
    shouldRun: true,
    skipReason: [...new Set(reasons.filter(Boolean))].join(","),
    matrix: buildMatrix(selected),
    rateLimitRemaining,
  };
}

export async function resolveCodeqlScan(options) {
  const {
    token,
    repository,
    headSha,
    languages: rawLanguages = "",
    minRateLimitRemaining: rawMinRemaining = "",
    maxAgeDays: rawMaxAgeDays = "",
    force: rawForce = "false",
    defaultBranch: rawDefaultBranch = DEFAULT_BRANCH,
    eventName: rawEventName = "",
    baseSha: rawBaseSha = "",
    repositoryVisibility: rawRepositoryVisibility = "",
    isPrivate: rawIsPrivate = "",
    isFork: rawIsFork = "",
    apiBaseUrl = "https://api.github.com",
    fetchImpl = fetch,
    now = () => Date.now(),
    budgetDir = "",
    budgetTokenName = "github-token",
  } = options;

  if (!REPOSITORY_RE.test(String(repository ?? ""))) {
    throw new Error("repository must be in owner/name form");
  }
  const normalizedHeadSha = String(headSha ?? "").trim();
  if (!normalizedHeadSha) {
    throw new Error("head-sha is required");
  }
  const defaultBranch = normalizeDefaultBranch(rawDefaultBranch);
  const eventName = String(rawEventName ?? "")
    .trim()
    .toLowerCase();
  const earlySkip = earlySkipDecision({
    repositoryVisibility: rawRepositoryVisibility,
    isPrivate: rawIsPrivate,
    eventName,
    isFork: rawIsFork,
  });
  if (earlySkip !== null) {
    return earlySkip;
  }

  const force = isTrueFlag(rawForce);
  const baseUrl = normalizeApiBaseUrl(apiBaseUrl);
  const encodedBranch = encodeBranchPath(defaultBranch);
  const resolved = await resolveScanInputs({
    rawLanguages,
    token,
    baseUrl,
    repository,
    encodedBranch,
    fetchImpl,
    budgetDir,
    budgetTokenName,
  });
  const languages = resolved.languages;
  const minRemaining = parseNonNegativeInt(
    rawMinRemaining,
    "min-rate-limit-remaining",
    resolved.minRateLimitRemaining ?? DEFAULT_MIN_RATE_LIMIT_REMAINING,
  );
  const maxAgeDays = parsePositiveNumber(
    rawMaxAgeDays,
    "max-age-days",
    resolved.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS,
  );
  const matrix = buildMatrix(languages);

  if (force) {
    return {
      shouldRun: true,
      skipReason: "forced",
      matrix,
      rateLimitRemaining: null,
    };
  }

  if (!String(token ?? "").trim()) {
    throw new Error("token is required");
  }

  const request = (route, apiPath) =>
    githubGet({
      url: `${baseUrl}${apiPath}`,
      accept: "application/vnd.github+json",
      route,
      token,
      fetchImpl,
      budgetDir,
      budgetTokenName,
    });
  if (eventName === "pull_request") {
    return resolvePullRequestScan({
      languages,
      repository,
      baseSha: rawBaseSha,
      headSha: normalizedHeadSha,
      minRemaining,
      request,
      evaluateRateLimitBudget,
      buildMatrix,
      readResponseMessage,
      isCodeSecurityUnavailable,
    });
  }
  return resolveDefaultBranchScan({
    repository,
    encodedBranch,
    normalizedHeadSha,
    languages,
    matrix,
    minRemaining,
    maxAgeDays,
    now,
    request,
  });
}

export async function main(rawEnv = process.env) {
  const env = mergeActionOptions({
    env: rawEnv,
    specs: RESOLVE_OPTION_SPECS,
    forbiddenKeys: ["token"],
  });
  const result = await resolveCodeqlScan({
    token: env.GITHUB_TOKEN,
    repository: env.REPOSITORY,
    headSha: env.HEAD_SHA,
    languages: env.LANGUAGES,
    minRateLimitRemaining: env.MIN_RATE_LIMIT_REMAINING,
    maxAgeDays: env.MAX_AGE_DAYS,
    force: env.FORCE,
    defaultBranch: env.DEFAULT_BRANCH,
    eventName: env.EVENT_NAME,
    baseSha: env.BASE_SHA,
    repositoryVisibility: env.REPOSITORY_VISIBILITY,
    isPrivate: env.IS_PRIVATE,
    isFork: env.IS_FORK,
    apiBaseUrl: env.GITHUB_API_URL || "https://api.github.com",
    budgetDir: env.RUNNER_TEMP || "",
    budgetTokenName: env.API_BUDGET_TOKEN || "github-token",
  });

  const matrixJson = JSON.stringify(result.matrix);
  const shouldRun = result.shouldRun ? "true" : "false";
  if (env.GITHUB_OUTPUT) {
    appendFileSync(
      env.GITHUB_OUTPUT,
      `should-run=${shouldRun}\nskip-reason=${result.skipReason}\nmatrix=${matrixJson}\n`,
      "utf8",
    );
  }
  const summaryLine = `resolve-codeql-scan: should-run=${shouldRun} skip-reason=${result.skipReason} remaining=${result.rateLimitRemaining ?? "na"} languages=${result.matrix.include.map((item) => item.language).join(",")}`;
  process.stdout.write(`${summaryLine}\n`);
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${summaryLine}\n`, "utf8");
  }
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    process.stdout.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
