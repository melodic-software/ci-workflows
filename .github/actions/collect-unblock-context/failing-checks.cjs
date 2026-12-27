"use strict";

const JOB_URL_RE = /\/job\/(\d+)(?:[/?#]|$)/u;
const MAX_ENRICHED_CHECKS = 5;
const MAX_LOG_BYTES = 65536;
const MIN_ANNOTATION_CHARS_TO_SKIP_LOG = 200;

const ANNOTATIONS_PER_PAGE = 25;

function decodeLogPayload(data) {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return "";
}

async function readAnnotations({ github, repo, core, check, numericId, isActionsCheck }) {
  let annotations = [];
  if (numericId && github.rest.checks?.listAnnotations) {
    try {
      const annRes = await github.rest.checks.listAnnotations({
        ...repo,
        check_run_id: numericId,
        per_page: ANNOTATIONS_PER_PAGE,
      });
      annotations = (Array.isArray(annRes.data) ? annRes.data : []).filter(
        (ann) => !isActionsCheck || ann?.annotation_level !== "notice",
      );
    } catch (err) {
      core.info(`Check annotations fetch skipped for ${check.name}: ${err.message || err}`);
    }
  }

  return annotations;
}

async function readFailureLog({ github, repo, core, check, annotations, jobId, isActionsCheck }) {
  let rawLog = "";
  const failureChars = annotations
    .filter((ann) => ann?.annotation_level === "failure")
    .reduce((sum, ann) => sum + String(ann.message || "").length, 0);
  if (
    isActionsCheck &&
    failureChars < MIN_ANNOTATION_CHARS_TO_SKIP_LOG &&
    jobId &&
    github.rest.actions?.downloadJobLogsForWorkflowRun
  ) {
    try {
      const logRes = await github.rest.actions.downloadJobLogsForWorkflowRun({
        ...repo,
        job_id: jobId,
      });
      rawLog = decodeLogPayload(logRes.data).slice(-MAX_LOG_BYTES);
    } catch (err) {
      core.info(`Job log fetch skipped for ${check.name} (job ${jobId}): ${err.message || err}`);
    }
  }

  return rawLog;
}

function identifyCheck(check) {
  const urlMatch = JOB_URL_RE.exec(String(check.details_url || ""));
  const numericId =
    Number.isSafeInteger(Number(check.id)) && Number(check.id) > 0 ? Number(check.id) : null;
  const jobId = urlMatch ? Number.parseInt(urlMatch[1], 10) : numericId;
  const isActionsCheck = String(check.app?.slug || "").toLowerCase() === "github-actions";

  return numericId || (isActionsCheck && jobId) ? { numericId, jobId, isActionsCheck } : null;
}

function summarizeCheck({ check, outputSummary, rawLog, annotations, source }) {
  const excerpt =
    outputSummary ||
    String(check.output?.title || "").trim() ||
    (!rawLog && check._fallbackExcerpt) ||
    "";

  return {
    name: check.name || "check",
    conclusion: check.conclusion || "failure",
    excerpt,
    ...(source ? { source } : {}),
    ...(annotations.length > 0 ? { annotations } : {}),
    ...(rawLog ? { rawLog } : {}),
  };
}

async function enrichFailingChecks({ rawFailed, github, repo, core, source }) {
  let enrichedCount = 0;
  const failingChecks = [];
  for (const check of rawFailed) {
    const outputSummary = String(check.output?.summary || "").trim();
    const identity =
      !outputSummary && enrichedCount < MAX_ENRICHED_CHECKS ? identifyCheck(check) : null;
    let annotations = [];
    let rawLog = "";
    if (identity) {
      enrichedCount += 1;
      const request = { github, repo, core, check, ...identity };
      annotations = await readAnnotations(request);
      rawLog = await readFailureLog({ ...request, annotations });
    }
    failingChecks.push(summarizeCheck({ check, outputSummary, rawLog, annotations, source }));
  }
  return failingChecks;
}

module.exports = { decodeLogPayload, enrichFailingChecks };
