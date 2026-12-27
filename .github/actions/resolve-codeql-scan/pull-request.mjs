// CodeQL reads only certain files for each language:
// https://codeql.github.com/docs/codeql-overview/supported-languages-and-frameworks/
export const LANGUAGE_FILES = Object.freeze({
  actions: /^\.github\/workflows\/[^/]+\.ya?ml$|(?:^|\/)action\.ya?ml$/iu,
  csharp: /\.(?:cs|cshtml|razor|xaml|csproj|slnx?|props|targets|config|json)$/iu,
  go: /\.go$|(?:^|\/)go\.(?:mod|sum|work)$/iu,
  "javascript-typescript":
    /\.(?:[cm]?[jt]sx?|es6?|vue|x?html?|hbs|ejs|njk|json|ya?ml|raml|xml)$|(?:^|\/)[^./]+$/iu,
  python: /\.py$/iu,
});

export const SCAN_SETUP_FILE = /codeql/iu;
export const MAX_COMPARE_FILES = 300;
export const COMPARE_ROUTE = "repos/{repo}/compare/{x}";

const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/iu;

export function isTrueFlag(value) {
  return (
    String(value ?? "")
      .trim()
      .toLowerCase() === "true"
  );
}

export function isPrivateRepository(visibility, isPrivate) {
  const normalized = String(visibility ?? "")
    .trim()
    .toLowerCase();
  if (normalized === "private" || normalized === "internal") return true;
  if (normalized === "public") return false;
  return isTrueFlag(isPrivate);
}

export function isRelevantFileForLanguage(language, file) {
  return SCAN_SETUP_FILE.test(file) || LANGUAGE_FILES[language].test(file);
}

export function selectChangedLanguages(languages, files) {
  return languages.filter((language) =>
    files.some((file) => isRelevantFileForLanguage(language, file)),
  );
}

function validatePullRequestShas(baseSha, headSha) {
  const normalizedBaseSha = String(baseSha ?? "").trim();
  if (!normalizedBaseSha) {
    throw new Error("base-sha is required for pull_request scans");
  }
  if (!COMMIT_SHA_RE.test(normalizedBaseSha)) {
    throw new Error(`base-sha is invalid: ${JSON.stringify(baseSha)}`);
  }
  if (!COMMIT_SHA_RE.test(headSha)) {
    throw new Error(`head-sha is invalid: ${JSON.stringify(headSha)}`);
  }
  return normalizedBaseSha;
}

async function classifyCompareFailure({
  response,
  comparePath,
  languages,
  rateLimitRemaining,
  buildMatrix,
  readResponseMessage,
  isCodeSecurityUnavailable,
}) {
  const message = await readResponseMessage(response);
  if (isCodeSecurityUnavailable(response.status, message)) {
    return {
      shouldRun: false,
      skipReason: "code-security-unavailable",
      matrix: buildMatrix(languages),
      rateLimitRemaining,
    };
  }
  if (response.status === 404 || response.status === 422) {
    return {
      shouldRun: true,
      skipReason: "unknown-changes",
      matrix: buildMatrix(languages),
      rateLimitRemaining,
    };
  }
  throw new Error(`GET ${comparePath} failed with HTTP ${response.status}`);
}

function evaluateComparePayload({ payload, languages, rateLimitRemaining, buildMatrix }) {
  const status = payload?.status;
  const files = payload?.files;
  const emptyFiles = !Array.isArray(files) || files.length === 0;

  if ((status === "identical" || status === "behind") && emptyFiles) {
    return {
      shouldRun: false,
      skipReason: "no-changed-codeql-files",
      matrix: buildMatrix([]),
      rateLimitRemaining,
    };
  }

  const completeDiff =
    (status === "ahead" || status === "diverged") &&
    Array.isArray(files) &&
    files.length < MAX_COMPARE_FILES;
  if (!completeDiff) {
    return {
      shouldRun: true,
      skipReason: "unknown-changes",
      matrix: buildMatrix(languages),
      rateLimitRemaining,
    };
  }

  const changedFiles = files.flatMap((file) => [
    file?.filename ?? "",
    file?.previous_filename ?? "",
  ]);
  const selected = selectChangedLanguages(languages, changedFiles);
  if (selected.length === 0) {
    return {
      shouldRun: false,
      skipReason: "no-changed-codeql-files",
      matrix: buildMatrix([]),
      rateLimitRemaining,
    };
  }
  return {
    shouldRun: true,
    skipReason: "pr-changed-files",
    matrix: buildMatrix(selected),
    rateLimitRemaining,
  };
}

export async function resolvePullRequestScan({
  languages,
  repository,
  baseSha,
  headSha,
  minRemaining,
  request,
  evaluateRateLimitBudget,
  buildMatrix,
  readResponseMessage,
  isCodeSecurityUnavailable,
}) {
  const normalizedBaseSha = validatePullRequestShas(baseSha, headSha);
  const comparePath = `/repos/${repository}/compare/${normalizedBaseSha}...${headSha}?per_page=1`;
  const response = await request(COMPARE_ROUTE, comparePath);
  const { rateLimitRemaining, belowBudget } = evaluateRateLimitBudget(
    response.headers,
    minRemaining,
  );
  if (belowBudget) {
    return {
      shouldRun: false,
      skipReason: "rate-limit-budget",
      matrix: buildMatrix(languages),
      rateLimitRemaining,
    };
  }
  if (!response.ok) {
    return classifyCompareFailure({
      response,
      comparePath,
      languages,
      rateLimitRemaining,
      buildMatrix,
      readResponseMessage,
      isCodeSecurityUnavailable,
    });
  }
  const payload = await response.json();
  return evaluateComparePayload({ payload, languages, rateLimitRemaining, buildMatrix });
}
