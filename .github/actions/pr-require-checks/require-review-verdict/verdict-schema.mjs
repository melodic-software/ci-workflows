const VERDICT_MARKER = "<!-- automation-review-pull-request -->";
const VERDICT_V1_RE =
  /^<!-- automation-review-pull-request:v1 ([^\r\n]+) -->$/u;
const VERDICT_TOKEN_RE = /^[A-Za-z0-9_-]+=[^ \t\r\n<>]+$/u;
const CARRIED_FORWARD_RE = /^carried-forward:[0-9a-f]{12}$/u;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u;
const MERGE_GROUP_REF_RE =
  /^(?:refs\/heads\/)?gh-readonly-queue\/(.+)\/pr-([0-9]+)-[0-9a-f]{40}$/u;

const DETERMINISTIC_SKIP_PROVENANCES = new Set([
  "automation-off-deterministic",
  "degraded-deterministic",
]);

const ALLOWED_OPTION_KEYS = new Set([
  "allow-carried-forward",
  "base-ref",
  "changed-files",
  "event-listen-slice-seconds",
  "exempt",
  "exempt-bots",
  "exempt-label",
  "fallback-poll-interval-seconds",
  "github-ref",
  "head-repo",
  "poll-attempts",
  "poll-interval-seconds",
  "pr-author",
  "referenced-review-workflow",
  "referenced-verify-workflow",
  "repository",
  "review-workflow",
  "trusted-actors-file",
  "verdict-bot-id",
  "verdict-bot-login",
  "verdict-check-name",
  "verify-trigger-check-name",
  "wait-budget-seconds",
]);

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isPositiveInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function normalizeBranch(branch) {
  return String(branch ?? "").replace(/^refs\/heads\//u, "");
}

function parseNonNegativeInt(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`expected non-negative integer, got '${value}'`);
  }
  return num;
}

function parseRawOptionsObject(optionsJson) {
  let parsed = {};
  if (optionsJson?.trim()) {
    try {
      parsed = JSON.parse(optionsJson);
    } catch {
      throw new Error(
        "require-review-verdict: options-json must be valid JSON",
      );
    }
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      "require-review-verdict: options-json must be a JSON object",
    );
  }
  const unknown = Object.keys(parsed).filter(
    (k) => !ALLOWED_OPTION_KEYS.has(k),
  );
  if (unknown.length > 0) {
    throw new Error(
      `require-review-verdict: unsupported options-json key(s): ${unknown.join(", ")}`,
    );
  }
  return parsed;
}

function resolveRepository(parsed, env) {
  const repository = String(parsed.repository ?? env.GITHUB_REPOSITORY ?? "");
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u.test(repository)) {
    throw new Error(
      `require-review-verdict: invalid repository '${repository}'`,
    );
  }
  return repository;
}

function parseWaitOptions(parsed, env) {
  return {
    pollAttempts: parseNonNegativeInt(parsed["poll-attempts"], 1),
    pollIntervalSeconds: parseNonNegativeInt(
      parsed["poll-interval-seconds"],
      5,
    ),
    waitBudgetSeconds: parseNonNegativeInt(
      parsed["wait-budget-seconds"] ?? env.REVIEW_WAIT_BUDGET_SECONDS,
      240,
    ),
    fallbackPollIntervalSeconds: parseNonNegativeInt(
      parsed["fallback-poll-interval-seconds"] ??
        env.REVIEW_WAIT_FALLBACK_POLL_SECONDS,
      15,
    ),
    eventListenSliceSeconds: parseNonNegativeInt(
      parsed["event-listen-slice-seconds"] ??
        env.REVIEW_WAIT_LISTEN_SLICE_SECONDS,
      60,
    ),
  };
}

function parseReviewWorkflowOptions(parsed) {
  return {
    reviewWorkflow: String(
      parsed["review-workflow"] ??
        ".github/workflows/on-pull-request-review.yml",
    ),
    referencedReviewWorkflow: String(
      parsed["referenced-review-workflow"] ?? "",
    ),
    referencedVerifyWorkflow: String(
      parsed["referenced-verify-workflow"] ?? "",
    ),
    verdictCheckName: String(
      parsed["verdict-check-name"] ??
        "Review Pull Request / Publish Pipeline Verdict",
    ),
    verifyTriggerCheckName: String(
      parsed["verify-trigger-check-name"] ?? "Verify Trigger / Verify Trigger",
    ),
    verdictBotLogin: String(parsed["verdict-bot-login"] ?? ""),
    verdictBotId: parseNonNegativeInt(parsed["verdict-bot-id"], 0),
    trustedActorsFile: String(parsed["trusted-actors-file"] ?? ""),
  };
}

export function parseOptions(optionsJson, env = process.env) {
  const parsed = parseRawOptionsObject(optionsJson);
  const repository = resolveRepository(parsed, env);
  const exemptBots = parsed["exempt-bots"] ?? [];
  if (!Array.isArray(exemptBots)) {
    throw new Error("require-review-verdict: exempt-bots must be an array");
  }
  return {
    repository,
    githubRef: String(parsed["github-ref"] ?? env.GITHUB_REF ?? ""),
    headRepo: String(parsed["head-repo"] ?? repository),
    baseRef: normalizeBranch(parsed["base-ref"] ?? ""),
    prAuthor: String(parsed["pr-author"] ?? ""),
    changedFiles: parseNonNegativeInt(parsed["changed-files"], -1),
    exempt: Boolean(parsed.exempt),
    exemptLabel: String(parsed["exempt-label"] ?? "caller-exempt"),
    exemptBots,
    allowCarriedForward: Boolean(parsed["allow-carried-forward"] ?? true),
    ...parseReviewWorkflowOptions(parsed),
    ...parseWaitOptions(parsed, env),
  };
}

export function parseMergeGroupRef(ref) {
  const match = MERGE_GROUP_REF_RE.exec(String(ref ?? ""));
  if (!match) return null;
  return { branch: match[1], ownPr: Number(match[2]) };
}

function isValidQueueNode(node) {
  return (
    isPlainObject(node) &&
    isPositiveInt(node.position) &&
    isPlainObject(node.pullRequest) &&
    isPositiveInt(node.pullRequest.number)
  );
}

export function extractMergeQueuePrs(queuePayload, ownPr) {
  if (!isPlainObject(queuePayload) || (queuePayload.errors?.length ?? 0) > 0) {
    return null;
  }
  const entries = queuePayload.data?.repository?.mergeQueue?.entries;
  if (!isPlainObject(entries) || !Array.isArray(entries.nodes)) return null;
  if (
    !Number.isInteger(entries.totalCount) ||
    entries.totalCount < 0 ||
    entries.totalCount !== entries.nodes.length ||
    !entries.nodes.every(isValidQueueNode)
  ) {
    return null;
  }
  const ownMatches = entries.nodes.filter(
    (n) => n.pullRequest.number === ownPr,
  );
  if (ownMatches.length !== 1) return null;
  const ownPos = ownMatches[0].position;
  return entries.nodes
    .filter((n) => n.position <= ownPos)
    .sort(
      (a, b) =>
        a.position - b.position || a.pullRequest.number - b.pullRequest.number,
    )
    .map((n) => ({
      position: n.position,
      prNumber: n.pullRequest.number,
      ownPos,
    }));
}

function validateDimensionVerdict({
  verdict,
  provenance,
  findings,
  exempt,
  allowCarriedForward,
}) {
  if (exempt) return { ok: true, carriedForward: "" };
  const prov = provenance ?? "";
  if (prov.startsWith("carried-forward:")) {
    const validCarry =
      allowCarriedForward &&
      verdict === "pass" &&
      CARRIED_FORWARD_RE.test(prov) &&
      (findings === undefined || findings === "0");
    return validCarry
      ? { ok: true, carriedForward: prov }
      : { ok: false, carriedForward: "" };
  }
  if (verdict === "pass") return { ok: true, carriedForward: "" };
  if (verdict === "skip" && DETERMINISTIC_SKIP_PROVENANCES.has(prov)) {
    return { ok: true, carriedForward: "" };
  }
  return { ok: false, carriedForward: "" };
}

export function parseVerdictComment(body) {
  const lines = String(body ?? "")
    .split("\n")
    .map((line) => line.replace(/\r$/u, ""));
  if (lines[0] !== VERDICT_MARKER) return null;
  const match = VERDICT_V1_RE.exec(lines[1] ?? "");
  if (!match) return { error: "tampered" };
  const tokens = match[1]
    .trim()
    .split(/[ \t]+/u)
    .filter(Boolean);
  if (tokens.length === 0) return { error: "tampered" };
  const meta = {};
  for (const token of tokens) {
    if (!VERDICT_TOKEN_RE.test(token)) return { error: "tampered" };
    const eq = token.indexOf("=");
    const key = token.slice(0, eq);
    if (Object.hasOwn(meta, key)) return { error: "tampered" };
    meta[key] = token.slice(eq + 1);
  }
  return { meta };
}

function findLatestTrustedComment(comments, botLogin, botId) {
  return comments
    .filter(
      (c) =>
        isPlainObject(c) &&
        c.user?.type === "Bot" &&
        c.user?.login === botLogin &&
        c.user?.id === botId &&
        String(c.body ?? "")
          .split("\n")[0]
          ?.replace(/\r$/u, "") === VERDICT_MARKER,
    )
    .sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
    .at(-1);
}

function validateCommentTimestamp(updatedAt, startedAt, completedAt) {
  if (!startedAt || !completedAt) return "ok";
  if (
    !ISO_UTC_RE.test(startedAt) ||
    !ISO_UTC_RE.test(completedAt) ||
    !ISO_UTC_RE.test(updatedAt)
  ) {
    return "tampered";
  }
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(completedAt);
  const updatedMs = Date.parse(updatedAt);
  if (endMs < startMs || updatedMs > endMs + 5000) return "tampered";
  if (updatedMs < startMs - 5000) return "stale";
  return "ok";
}

export function evaluateVerdictComment(params) {
  const {
    comments,
    headSha,
    startedAt,
    completedAt,
    botLogin,
    botId,
    exempt,
    allowCarriedForward = true,
  } = params;
  if (!Array.isArray(comments)) return { status: "unreadable" };
  if (!botLogin || !isPositiveInt(botId)) return { status: "missing" };
  const latest = findLatestTrustedComment(comments, botLogin, botId);
  if (!latest) return { status: "missing" };

  const parsed = parseVerdictComment(latest.body);
  if (!parsed || parsed.error) return { status: "tampered" };
  const { meta } = parsed;
  if (meta.sha !== headSha) return { status: "wrong_sha" };
  if (meta.outcome !== "pass") return { status: "not_pass" };

  const codeCheck = validateDimensionVerdict({
    verdict: meta.code,
    provenance: meta.code_provenance,
    findings: meta.code_findings,
    exempt,
    allowCarriedForward,
  });
  const secCheck = validateDimensionVerdict({
    verdict: meta.security,
    provenance: meta.security_provenance,
    findings: meta.security_findings,
    exempt,
    allowCarriedForward,
  });
  if (!codeCheck.ok || !secCheck.ok) return { status: "not_pass" };

  const timeStatus = validateCommentTimestamp(
    String(latest.updated_at ?? ""),
    startedAt,
    completedAt,
  );
  if (timeStatus !== "ok") return { status: timeStatus };

  const provenance =
    secCheck.carriedForward || codeCheck.carriedForward || "fresh";
  return { status: "valid", provenance, meta };
}

function matchesFileRules(files, fileRules) {
  if (!Array.isArray(fileRules) || fileRules.length === 0) return false;
  return files.every((file) =>
    fileRules.some((rule) => {
      const statuses = rule.statuses;
      if (
        Array.isArray(statuses) &&
        statuses.length > 0 &&
        !statuses.includes(file.status)
      ) {
        return false;
      }
      return (rule.filePatterns ?? []).some((pat) =>
        new RegExp(pat, "u").test(String(file.filename ?? "")),
      );
    }),
  );
}

function matchesCommitRule(commit, rule, allowedCommitters, requireVerified) {
  const authorOk =
    commit.author?.id === rule.userId && commit.author?.login === rule.login;
  const committerOk = allowedCommitters.has(commit.committer?.id);
  const sigOk =
    !requireVerified ||
    (Boolean(commit.commit?.verification?.verified) &&
      commit.commit?.verification?.reason === "valid");
  return authorOk && committerOk && sigOk;
}

function matchesPrEnvelope({ rule, pr, commits, headSha, repository }) {
  if (pr.user?.login !== rule.login || pr.user?.id !== rule.userId) {
    return false;
  }
  const headRef = String(pr.head?.ref ?? "");
  if (rule.branchExact && headRef !== rule.branchExact) return false;
  if (rule.branchPrefix && !headRef.startsWith(rule.branchPrefix)) return false;
  if (pr.head?.sha !== headSha || pr.head?.repo?.full_name !== repository) {
    return false;
  }
  return (
    isPositiveInt(pr.commits) &&
    commits.length === pr.commits &&
    commits.at(-1)?.sha === headSha
  );
}

export function evaluateExemptBot({
  rule,
  pr,
  commits,
  files,
  headSha,
  repository,
}) {
  if (
    !isPlainObject(rule) ||
    !isPlainObject(pr) ||
    !Array.isArray(commits) ||
    !Array.isArray(files)
  ) {
    return false;
  }
  if (!matchesPrEnvelope({ rule, pr, commits, headSha, repository })) {
    return false;
  }
  const allowedCommitters = new Set(rule.allowedCommitterIds ?? [rule.userId]);
  const requireVerified = Boolean(rule.requireVerifiedCommits ?? true);
  if (
    !commits.every((c) =>
      matchesCommitRule(c, rule, allowedCommitters, requireVerified),
    )
  ) {
    return false;
  }
  if (!isPositiveInt(pr.changed_files) || files.length !== pr.changed_files) {
    return false;
  }
  const headRef = String(pr.head?.ref ?? "");
  const fileRules = rule.branchFileRules?.[headRef] ?? rule.fileRules;
  return matchesFileRules(files, fileRules);
}

function parseJsonLines(text) {
  return String(text ?? "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function spanAttributeValues(attrs, key) {
  return attrs
    .filter((a) => a.key === key)
    .map((a) => String(a.value?.stringValue ?? ""));
}

function matchesStageRecord(rec, expected) {
  const dm = rec.dispatchMetadata ?? {};
  const workIdOk =
    rec.workItemRef === null ||
    rec.workItemRef === undefined ||
    String(rec.workItemRef.id ?? "") === expected.pr;
  return (
    rec.schemaVersion === 1 &&
    rec.eventType === "stage.completed" &&
    rec.stage === "review" &&
    rec.status === "completed" &&
    rec.repository === expected.repository &&
    workIdOk &&
    String(rec.runRef?.id ?? "") === expected.runId &&
    String(rec.runRef?.attempt ?? "") === expected.runAttempt &&
    dm.capability === "pull-request-review" &&
    dm.outcome === "success" &&
    dm.entityKind === "pr" &&
    String(dm.entityId ?? "") === expected.pr &&
    String(dm.runId ?? "") === expected.runId &&
    String(dm.runAttempt ?? "") === expected.runAttempt
  );
}

function matchesSpanRecord(rec, expected) {
  const span = rec.resourceSpans?.[0]?.scopeSpans?.[0]?.spans?.[0];
  if (!isPlainObject(span) || span.status?.code !== 1) return false;
  const attrs = Array.isArray(span.attributes) ? span.attributes : [];
  const has = (k, v) => spanAttributeValues(attrs, k).includes(v);
  const optMatch = (k, v) => {
    const vals = spanAttributeValues(attrs, k);
    return vals.length === 0 || (vals.length === 1 && vals[0] === v);
  };
  return (
    has("automation.stage", "review") &&
    has("automation.capability", "pull-request-review") &&
    has("automation.status", "pass") &&
    has("cicd.pipeline.run.id", expected.runId) &&
    optMatch("automation.entity.kind", "pr") &&
    optMatch("automation.entity.id", expected.pr) &&
    optMatch("automation.repository", expected.repository)
  );
}

function validateRollupJsonl(rollupJsonl, exempt) {
  if (!rollupJsonl.trim()) return true;
  let rollups;
  try {
    rollups = parseJsonLines(rollupJsonl);
  } catch {
    return false;
  }
  return rollups.some(
    (r) =>
      isPlainObject(r) &&
      typeof r.runsTotal === "number" &&
      (exempt || r.runsTotal >= 2) &&
      r.passCount === r.runsTotal &&
      r.failCount === 0 &&
      r.skipCount === 0 &&
      r.holdCount === 0,
  );
}

export function parseTelemetryVerdict(params) {
  const {
    telemetryJsonl,
    rollupJsonl = "",
    runId,
    runAttempt,
    prNumber,
    repository,
    exempt = false,
  } = params;
  let records;
  try {
    records = parseJsonLines(telemetryJsonl);
  } catch {
    return { valid: false, baseRef: "" };
  }
  const expected = {
    runId: String(runId),
    runAttempt: String(runAttempt),
    pr: String(prNumber),
    repository,
  };
  const stageRecords = records.filter((r) => matchesStageRecord(r, expected));
  if (
    stageRecords.length === 0 ||
    !records.some((r) => matchesSpanRecord(r, expected)) ||
    !validateRollupJsonl(rollupJsonl, exempt)
  ) {
    return { valid: false, baseRef: "" };
  }
  const bases = stageRecords.map((r) =>
    String(r.dispatchMetadata?.baseRef ?? ""),
  );
  if (bases.some((b) => !b)) return { valid: true, baseRef: "" };
  const uniqueBases = [...new Set(bases)];
  return {
    valid: true,
    baseRef: uniqueBases.length === 1 ? uniqueBases[0] : "~several",
  };
}
