/**
 * Pure fail-closed verdict reducer for `factory-pr-pipeline`.
 * Validates per-shard structured verdicts (`head_sha`, `coverage_mode`, `files_reviewed`)
 * without `Read`-transcript regexes and never reports green when a review leg failed/exhausted.
 * Zero Node builtins, zero I/O.
 */

const CODE_VERDICT_PRIORITY = Object.freeze({
  fail: 4,
  "changes-requested": 3,
  escalate: 2,
  pass: 1,
});

const SECURITY_VERDICT_PRIORITY = Object.freeze({
  fail: 3,
  escalate: 2,
  pass: 1,
});

/**
 * Normalize a repository-relative path for set comparison.
 * @param {string} p
 * @returns {string}
 */
export function normalizeReviewedPath(p) {
  return String(p ?? "")
    .trim()
    .replace(/^\.\//u, "")
    .replaceAll("\\", "/");
}

/**
 * Validate a single shard's structured review JSON against its manifest contract.
 * @param {{
 *   readonly lane: "code-review" | "security-review";
 *   readonly shard: { readonly shardId: string; readonly requiredFilesReviewed?: readonly string[] };
 *   readonly entry: { readonly leg?: string; readonly data?: any } | null | undefined;
 *   readonly headSha: string;
 *   readonly expectedCoverageMode: "full" | "sharded" | "risk-prioritized";
 * }} params
 */
export function validateShardReviewOutput({
  lane,
  shard,
  entry,
  headSha,
  expectedCoverageMode,
}) {
  const shardLabel = `${lane} ${shard.shardId}`;
  if (!entry?.data || typeof entry.data !== "object") {
    return {
      ok: false,
      verdict: "fail",
      reason: `${shardLabel}: missing structured verdict artifact (credential legs failed or exhausted)`,
      findings: [],
    };
  }

  const data = entry.data;
  if (data.head_sha !== headSha) {
    return {
      ok: false,
      verdict: "fail",
      reason: `${shardLabel}: head_sha mismatch (${String(data.head_sha)} != ${headSha})`,
      findings: [],
    };
  }

  if (data.coverage_mode !== expectedCoverageMode) {
    return {
      ok: false,
      verdict: "fail",
      reason: `${shardLabel}: coverage_mode mismatch (${String(data.coverage_mode)} != ${expectedCoverageMode})`,
      findings: [],
    };
  }

  const reviewedList = Array.isArray(data.files_reviewed)
    ? data.files_reviewed.map(normalizeReviewedPath).filter(Boolean)
    : [];
  const reviewedSet = new Set(reviewedList);
  const required = (shard.requiredFilesReviewed ?? [])
    .map(normalizeReviewedPath)
    .filter(Boolean);
  const missing = required.filter((f) => !reviewedSet.has(f));
  if (missing.length > 0) {
    return {
      ok: false,
      verdict: "fail",
      reason: `${shardLabel}: files_reviewed omitted ${missing.length} required file(s) (${missing.slice(0, 3).join(", ")})`,
      findings: [],
    };
  }

  const allowed =
    lane === "code-review" ? CODE_VERDICT_PRIORITY : SECURITY_VERDICT_PRIORITY;
  const verdict = String(data.verdict ?? "");
  if (!Object.hasOwn(allowed, verdict) || verdict === "fail") {
    if (lane === "security-review" && verdict === "fail") {
      return {
        ok: true,
        verdict: "fail",
        reason: `${shardLabel}: security review reported fail`,
        findings: Array.isArray(data.findings) ? data.findings : [],
      };
    }
    return {
      ok: false,
      verdict: "fail",
      reason: `${shardLabel}: unexpected verdict '${verdict}'`,
      findings: [],
    };
  }

  return {
    ok: true,
    verdict,
    reason: "",
    findings: Array.isArray(data.findings) ? data.findings : [],
  };
}

/**
 * Reduce all shard and stage outputs into a fail-closed pipeline verdict.
 * @param {{
 *   readonly headSha: string;
 *   readonly ctxResult: string;
 *   readonly stage: string;
 *   readonly runCodeReview: boolean;
 *   readonly runSecurityReview: boolean;
 *   readonly runSpecVerify: boolean;
 *   readonly specEnabled: boolean;
 *   readonly specSkip: boolean;
 *   readonly shards: readonly { readonly id: string; readonly shardId: string; readonly requiredFilesReviewed?: readonly string[] }[];
 *   readonly expectedCoverageMode: "full" | "sharded" | "risk-prioritized";
 *   readonly codeVerdictsByShard?: Readonly<Record<string, { readonly leg?: string; readonly data?: any } | null>>;
 *   readonly securityVerdictsByShard?: Readonly<Record<string, { readonly leg?: string; readonly data?: any } | null>>;
 *   readonly specResult?: string;
 *   readonly specArtifactData?: any;
 *   readonly dependabotTier?: string;
 * }} params
 */
export function reducePrPipelineVerdicts({
  headSha,
  ctxResult,
  stage,
  runCodeReview,
  runSecurityReview,
  runSpecVerify,
  specEnabled,
  specSkip,
  shards,
  expectedCoverageMode,
  codeVerdictsByShard = {},
  securityVerdictsByShard = {},
  specResult = "skipped",
  specArtifactData = null,
  dependabotTier = "not-dependabot",
}) {
  /** @type {string[]} */
  const failureReasons = [];
  /** @type {string[]} */
  const holdReasons = [];
  let codeVerdict = "skip";
  let securityVerdict = "skip";
  let specStatus = "skip";
  let verifyHold = false;
  /** @type {any[]} */
  const codeFindings = [];
  /** @type {any[]} */
  const securityFindings = [];

  if (ctxResult !== "success") {
    verifyHold = true;
    specStatus = "hold";
    failureReasons.push(`resolve-pr-context ended with '${ctxResult}'`);
  } else {
    if (runCodeReview) {
      if (shards.length === 0) {
        codeVerdict = "fail";
        failureReasons.push(
          "code-review: no shards present in partition summary",
        );
      } else {
        let worstPriority = 0;
        for (const shard of shards) {
          const entry =
            codeVerdictsByShard[shard.shardId] ??
            codeVerdictsByShard[shard.id] ??
            null;
          const res = validateShardReviewOutput({
            lane: "code-review",
            shard,
            entry,
            headSha,
            expectedCoverageMode,
          });
          if (res.reason) failureReasons.push(res.reason);
          codeFindings.push(...res.findings);
          const p =
            CODE_VERDICT_PRIORITY[
              /** @type {keyof typeof CODE_VERDICT_PRIORITY} */ (res.verdict)
            ] ?? CODE_VERDICT_PRIORITY.fail;
          if (p > worstPriority) {
            worstPriority = p;
            codeVerdict = res.verdict;
          }
        }
        if (codeVerdict === "changes-requested") {
          failureReasons.push(
            `code-review requested changes (${codeFindings.length} finding(s))`,
          );
        }
      }
    }

    if (runSecurityReview) {
      if (shards.length === 0) {
        securityVerdict = "fail";
        failureReasons.push(
          "security-review: no shards present in partition summary",
        );
      } else {
        let worstPriority = 0;
        for (const shard of shards) {
          const entry =
            securityVerdictsByShard[shard.shardId] ??
            securityVerdictsByShard[shard.id] ??
            null;
          const res = validateShardReviewOutput({
            lane: "security-review",
            shard,
            entry,
            headSha,
            expectedCoverageMode,
          });
          if (res.reason) failureReasons.push(res.reason);
          securityFindings.push(...res.findings);
          const p =
            SECURITY_VERDICT_PRIORITY[
              /** @type {keyof typeof SECURITY_VERDICT_PRIORITY} */ (
                res.verdict
              )
            ] ?? SECURITY_VERDICT_PRIORITY.fail;
          if (p > worstPriority) {
            worstPriority = p;
            securityVerdict = res.verdict;
          }
        }
      }
    }

    const specRequested = stage === "all" || stage === "spec-verify";
    if (specRequested && specEnabled) {
      if (specSkip && !runSpecVerify) {
        specStatus = "skip";
        verifyHold = false;
      } else {
        verifyHold = true;
        specStatus = "hold";
        if (
          specResult === "success" &&
          specArtifactData &&
          specArtifactData.head_sha === headSha
        ) {
          const criteria = Array.isArray(specArtifactData.criteria_checked)
            ? specArtifactData.criteria_checked
            : [];
          const allPassed =
            criteria.length > 0 &&
            criteria.every(
              (/** @type {any} */ c) =>
                c.status === "pass" &&
                c.exit_code === 0 &&
                typeof c.proof_command === "string" &&
                c.proof_command.trim() !== "",
            );
          if (allPassed && specArtifactData.verdict === "pass") {
            specStatus = "pass";
            verifyHold = false;
          } else if (
            specArtifactData.verdict === "fail" ||
            criteria.some((/** @type {any} */ c) => c.status === "fail")
          ) {
            specStatus = "fail";
            verifyHold = true;
            failureReasons.push("spec-verify failed criteria check");
          }
        }
      }
    }
  }

  const isDependabotAutoSkip =
    dependabotTier === "auto" && !runCodeReview && !runSecurityReview;
  if (expectedCoverageMode === "risk-prioritized" && !isDependabotAutoSkip) {
    verifyHold = true;
    holdReasons.push(
      "risk-prioritized coverage mode inspected bulk files via stat/sampled hunks",
    );
  }

  const hasFail =
    ctxResult !== "success" ||
    codeVerdict === "changes-requested" ||
    codeVerdict === "fail" ||
    securityVerdict === "fail" ||
    specStatus === "fail";
  const hasHold =
    verifyHold || codeVerdict === "escalate" || securityVerdict === "escalate";
  const pipelineOutcome = hasFail ? "fail" : hasHold ? "hold" : "pass";

  /**
   * @param {"security" | "code"} lane
   * @param {any} finding
   */
  const summarizeFinding = (lane, finding) => ({
    lane,
    severity: String(finding?.severity ?? "info"),
    path: String(finding?.path ?? ""),
    line: Number.isFinite(finding?.line) ? finding.line : 0,
    message: String(finding?.message ?? "").slice(0, 280),
    action: String(finding?.remediation ?? finding?.suggestion ?? "").slice(
      0,
      200,
    ),
  });
  /** @type {Record<string, number>} */
  const sevRank = { error: 0, warning: 1, info: 2 };
  const findingsSummary = [
    ...securityFindings.map((f) => summarizeFinding("security", f)),
    ...codeFindings.map((f) => summarizeFinding("code", f)),
  ]
    .sort((a, b) => {
      const sDiff = (sevRank[a.severity] ?? 3) - (sevRank[b.severity] ?? 3);
      if (sDiff !== 0) return sDiff;
      return a.lane === b.lane ? 0 : a.lane === "security" ? -1 : 1;
    })
    .slice(0, 25);

  return {
    codeVerdict,
    securityVerdict,
    specStatus,
    verifyHold,
    pipelineOutcome,
    shouldSetFailed: pipelineOutcome === "fail",
    failureReasons,
    holdReasons,
    codeFindingsCount: codeFindings.length,
    securityFindingsCount: securityFindings.length,
    findingsSummary,
    shardsEvaluated: shards.length,
  };
}
