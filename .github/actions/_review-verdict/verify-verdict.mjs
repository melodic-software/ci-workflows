// @ts-check
import { readFileSync } from "node:fs";
import path from "node:path";

import gate from "../automerge-dependabot/gate.cjs";
import { matchesVerifyWorkflow, readVerifyTriggerCheck } from "./dispatch-trigger.mjs";
import { assertExemptRunNotHeld, verifyPassingCommentIfConfigured } from "./exempt-hold-guard.mjs";
import { flattenPages, isPlainObject, isPositiveInt, parseMergeGroupRef } from "./merge-queue.mjs";
import {
  matchesReferencedWorkflow,
  PASS_FILE_MEMBER,
  passFileName,
  passFileRefusal,
  skippedAsDocsOnly,
} from "./pass-file.mjs";
import { readQueuedPulls } from "./queued-pulls.mjs";
import { assertRanFromBaseBranch, mayReview } from "./review-ownership.mjs";
import { isActiveReviewRun, isEventWaitEligible, waitForActiveReviewRun } from "./review-wait.mjs";
import { formatReviewFailure, resolveVerdictCandidate } from "./review-walkback.mjs";
import {
  evaluateExemptBot,
  evaluateVerdictComment,
  extractMergeQueuePrs,
  parseOptions,
  parseTelemetryVerdict,
  validateDimensionVerdict,
} from "./verdict-schema.mjs";
import {
  assertReviewedBase,
  otelArtifactName,
  verifyArtifactTelemetry,
} from "./verdict-telemetry.mjs";

export {
  evaluateExemptBot,
  evaluateVerdictComment,
  extractMergeQueuePrs,
  isActiveReviewRun,
  isEventWaitEligible,
  parseMergeGroupRef,
  parseOptions,
  parseTelemetryVerdict,
  waitForActiveReviewRun,
};

/** @import * as Verdict from "./types.ts" */
/** @import { WorkflowRun, Job } from "../check-trusted-trigger/types.ts" */

const { DEPENDABOT_ID, DEPENDABOT_REVIEW_TITLE, PULL_REQUEST_REVIEW_TITLE } = gate;
const SHA40_RE = /^[0-9a-f]{40}$/u;

/** @type {Verdict.FlattenFieldPages} */
function flattenFieldPages(pages, field) {
  if (isPlainObject(pages) && Array.isArray(pages[field])) return pages[field];
  if (!Array.isArray(pages)) return [];
  return pages.flatMap((page) =>
    isPlainObject(page) && Array.isArray(page[field]) ? page[field] : [],
  );
}

/** @param {Verdict.Gh} gh @param {string} repo @param {WorkflowRun} run */
const listOwnJobs = (gh, repo, run) =>
  flattenFieldPages(
    gh.rest(`repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`, {
      paginate: true,
    }),
    "jobs",
  ).filter((job) => job.run_id === run.id);

/** @param {Verdict.ReviewCheck[]} jobs @param {string} jobName */
const latestJob = (jobs, jobName) =>
  jobs
    .filter((job) => job.name === jobName)
    .sort((a, b) => a.id - b.id)
    .at(-1) ?? null;

/** @type {Verdict.LatestCheck} */
function latestCheckRun(gh, options, run, checkName) {
  const repo = options.repository;
  if (options.passFileOnly) return latestJob(listOwnJobs(gh, repo, run), checkName);
  const encoded = encodeURIComponent(checkName);
  const data = gh.rest(
    `repos/${repo}/check-suites/${run.check_suite_id}/check-runs?check_name=${encoded}&per_page=20`,
  );
  return (
    (data.check_runs ?? [])
      .filter((c) => c.app?.slug === "github-actions" && c.name === checkName)
      .sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
      .at(-1) ?? null
  );
}

/** @type {Verdict.CreateCheckReader} */
function createCheckReader(gh, options, run) {
  if (!options.passFileOnly) return (checkName) => latestCheckRun(gh, options, run, checkName);
  /** @type {Verdict.ReviewCheck[] | undefined} */
  let jobs;
  return (checkName) => {
    jobs ??= listOwnJobs(gh, options.repository, run);
    return latestJob(jobs, checkName);
  };
}

/** @param {string} actorsFile */
function readTrustedHumans(actorsFile) {
  if (!actorsFile) return [];
  /** @type {Verdict.ActorFile} */
  const doc = JSON.parse(readFileSync(actorsFile, "utf8"));
  return (doc.actors ?? [])
    .filter((a) => a.kind === "human" && isPositiveInt(a.id))
    .map((a) => a.id);
}

/** @param {Pick<Verdict.Exemption, "label">} exemption @param {WorkflowRun} [run] */
function exemptResult(exemption, run) {
  return {
    verdict: "exempt",
    provenance: `exempt:${exemption.label}`,
    runUrl: String(run?.html_url ?? ""),
  };
}

/** @param {WorkflowRun} run */
const describeRun = (run) => `${run.event} run (${run.html_url ?? run.id})`;

/** @param {WorkflowRun} run */
const provenanceOf = ({ event }) =>
  event === "workflow_dispatch" ? "workflow-dispatch" : String(event);

/** @param {WorkflowRun} run @param {string} provenance */
const passResult = (run, provenance) => ({
  verdict: "pass",
  provenance,
  runUrl: String(run.html_url ?? ""),
});

/** @param {Verdict.Gh} gh @param {Verdict.Options} options @param {string} route */
const listAll = (gh, options, route) =>
  flattenPages(gh.rest(`repos/${options.repository}/${route}?per_page=100`, { paginate: true }));

/** @type {Verdict.ListRunArtifacts} */
function listRunArtifacts(gh, options, runId) {
  return flattenFieldPages(
    gh.rest(`repos/${options.repository}/actions/runs/${runId}/artifacts?per_page=100`, {
      paginate: true,
    }),
    "artifacts",
  ).filter((a) => a.workflow_run?.id === runId);
}

/** @param {number} prNumber @param {WorkflowRun} run */
const contextArtifactName = (prNumber, run) =>
  `automation-pr-context-${prNumber}-${run.run_attempt ?? 1}`;

/** @param {Verdict.CommentRequest} params */
function readVerdictComment({ gh, options, prNumber, headSha, verdictCheck, exempt }) {
  const comments = listAll(gh, options, `issues/${prNumber}/comments`);
  return evaluateVerdictComment({
    comments,
    headSha,
    startedAt: verdictCheck.started_at,
    completedAt: verdictCheck.completed_at,
    botLogin: options.verdictBotLogin,
    botId: options.verdictBotId,
    exempt,
    allowCarriedForward: options.allowCarriedForward,
  });
}

/** @param {Verdict.ExemptionRequest} params */
function resolveExemptStatus({ gh, options, prNumber, headSha, prAuthor }) {
  if (options.exempt) {
    return { exempt: true, label: options.exemptLabel };
  }
  const rule = options.exemptBots.find((b) => b.login === prAuthor);
  if (!rule) return { exempt: false, label: "" };
  const pr = gh.rest(`repos/${options.repository}/pulls/${prNumber}`);
  const commits = listAll(gh, options, `pulls/${prNumber}/commits`);
  const files = listAll(gh, options, `pulls/${prNumber}/files`);
  const ok = evaluateExemptBot({
    rule,
    pr,
    commits,
    files,
    headSha,
    repository: options.repository,
  });
  return ok
    ? { exempt: true, label: rule.label ?? `${rule.login} exempt PR` }
    : { exempt: false, label: "" };
}

/** @param {Verdict.PassFileRequest} params */
function readPassFileVerdict({
  gh,
  options,
  run,
  artifacts = listRunArtifacts(gh, options, run.id),
  prNumber,
  headSha,
  provenance,
}) {
  const name = passFileName(prNumber, run);
  const artifact = artifacts.find((a) => a.name === name && !a.expired);
  const refusal = artifact
    ? passFileRefusal(gh.readArtifactFile(options.repository, artifact.id, PASS_FILE_MEMBER), {
        repository: options.repository,
        run,
        prNumber,
        headSha,
        baseRef: options.baseRef,
        isDependabot: options.isDependabot,
      })
    : "it has no review file";
  if (refusal) {
    throw new Error(`review run (${run.html_url ?? run.id}): ${refusal}`);
  }
  return passResult(run, provenance);
}

/** @type {Verdict.AssertPassingCheck} */
function assertPassingCheckRun(check, run, label) {
  if (check?.status !== "completed" || check?.conclusion !== "success") {
    throw new Error(`${describeRun(run)} lacks passing ${label}`);
  }
}

/** @param {Verdict.DispatchRecord} params */
function readDispatchRecord({ gh, options, run, artifacts, prNumber, headSha, name, member }) {
  const artifact = artifacts.find((a) => a.name === name && !a.expired);
  if (!artifact) return null;
  const text = gh.readArtifactFile(options.repository, artifact.id, member);
  /** @type {Verdict.ReviewFile | null} */
  const doc = text ? JSON.parse(text) : null;
  if (!isPlainObject(doc) || doc.pr_number !== prNumber || doc.head_sha !== headSha) {
    throw new Error(
      `${describeRun(run)} context artifact does not match PR #${prNumber} @ ${headSha}`,
    );
  }
  return doc;
}

/** @param {Verdict.ReviewFile} state @param {Verdict.ReviewRequirements} params */
function assertBothReviews(state, { options, run, exempt }) {
  /** @type {[string, Verdict.Stage | undefined][]} */
  const stages = [
    ["code review", state.code_review],
    ["security review", state.security_review],
  ];
  for (const [name, stage] of stages) {
    const { ok } = validateDimensionVerdict({
      verdict: stage?.verdict,
      provenance: stage?.provenance,
      findings: String(stage?.findings_count),
      exempt,
      allowCarriedForward: options.allowCarriedForward,
    });
    if (ok || (stage === state.security_review && skippedAsDocsOnly(stage))) {
      continue;
    }
    throw new Error(
      `${describeRun(run)} is not a full review: its ${name} is '${String(stage?.verdict ?? "missing")}'`,
    );
  }
}

/** @param {Verdict.DispatchEvidence} params */
function verifyDispatchRunEvidence({
  gh,
  options,
  run,
  artifacts,
  verdictCheck,
  prNumber,
  headSha,
  exempt,
}) {
  const runUrl = run.html_url ?? run.id;
  /** @param {string} name @param {string} member */
  const read = (name, member) =>
    readDispatchRecord({
      gh,
      options,
      run,
      artifacts,
      prNumber,
      headSha,
      name,
      member,
    });
  const reviewed = read(passFileName(prNumber, run), PASS_FILE_MEMBER);
  if (reviewed) assertBothReviews(reviewed, { options, run, exempt });
  const record = reviewed ?? read(contextArtifactName(prNumber, run), "partition-summary.json");
  if (!record && options.baseRef) {
    throw new Error(`${describeRun(run)}: its record has expired, so start a new review`);
  }
  const telemetry = record
    ? verifyArtifactTelemetry({ gh, options, run, artifacts, prNumber, exempt })
    : null;
  const hasTelemetry = telemetry?.status === "valid";
  assertReviewedBase(
    options,
    runUrl,
    String((hasTelemetry ? telemetry.baseRef : record?.base_ref) ?? ""),
  );
  if (reviewed && hasTelemetry) return passResult(run, provenanceOf(run));
  const commentEval = readVerdictComment({
    gh,
    options,
    prNumber,
    headSha,
    verdictCheck,
    exempt,
  });
  if (commentEval.status !== "valid") {
    throw new Error(`${describeRun(run)} verdict comment status: ${commentEval.status}`);
  }
  return passResult(run, hasTelemetry ? provenanceOf(run) : commentEval.provenance);
}

/** @type {Verdict.RunOrder} */
function startedAfter(run, other) {
  const own = Date.parse(run.run_started_at ?? "");
  const others = Date.parse(other.run_started_at ?? "");
  return own === others || Number.isNaN(own) || Number.isNaN(others)
    ? run.id > other.id
    : own > others;
}

/** @param {Verdict.Options} options @returns {Verdict.RunOrder} */
const runOrder = ({ startsAfterChecks }) =>
  startsAfterChecks ? startedAfter : (a, b) => (a.id ?? 0) > (b.id ?? 0);

/** @param {Verdict.DispatchActor} params */
function assertStartedByTrustedPerson({ options, run, humans, readCheck }) {
  if (options.trustedActorsFile || options.passFileOnly) {
    const actorOk =
      run.actor?.type === "User" &&
      run.triggering_actor?.type === "User" &&
      humans.includes(run.actor.id) &&
      humans.includes(run.triggering_actor.id);
    if (!actorOk) {
      throw new Error(`${describeRun(run)} was triggered by an untrusted actor`);
    }
  }
  const trigger = readVerifyTriggerCheck(readCheck, options);
  assertPassingCheckRun(trigger, run, "Verify Trigger check");
}

/** @param {Verdict.DispatchCandidate} params */
function verifyDispatchCandidate({ gh, options, run, humans, prNumber, headSha, exempt }) {
  const artifacts = listRunArtifacts(gh, options, run.id);
  const ownNames = [
    otelArtifactName(prNumber, run.id, run.run_attempt ?? 1),
    contextArtifactName(prNumber, run),
    passFileName(prNumber, run),
  ];
  const own = options.startsAfterChecks
    ? mayReview({ run, artifacts, prNumber, exempt })
    : artifacts.some((a) => ownNames.includes(a.name));
  if (!own) return null;
  if (run.status !== "completed" || run.conclusion !== "success") {
    throw new Error(
      `${describeRun(run)} did not succeed (status=${run.status}, conclusion=${run.conclusion})`,
    );
  }
  const readCheck = createCheckReader(gh, options, run);
  if (run.event === "workflow_dispatch") {
    assertStartedByTrustedPerson({ options, run, humans, readCheck });
    if (!options.passFileOnly) assertRanFromBaseBranch({ gh, options, run });
  }
  const verdictCheck = readCheck(options.verdictCheckName);
  assertPassingCheckRun(verdictCheck, run, "verdict check");
  if (options.passFileOnly) {
    return readPassFileVerdict({
      gh,
      options,
      run,
      artifacts,
      prNumber,
      headSha,
      provenance: provenanceOf(run),
    });
  }
  return verifyDispatchRunEvidence({
    gh,
    options,
    run,
    artifacts,
    verdictCheck,
    prNumber,
    headSha,
    exempt,
  });
}

/** @param {Verdict.Options} options @param {WorkflowRun} run @param {string} headSha */
function reviewsAfterChecks({ isDependabot }, run, headSha) {
  if (run.display_title === DEPENDABOT_REVIEW_TITLE + headSha) {
    return isDependabot !== false && run.actor?.id === DEPENDABOT_ID;
  }
  return !isDependabot && run.display_title === PULL_REQUEST_REVIEW_TITLE + headSha;
}

/** @param {Verdict.DispatchReview} params */
function tryWorkflowDispatchVerdict(params) {
  const { gh, options, prNumber, headSha, isNewer, exempt } = params;
  const isAfter = runOrder(options);
  const wfName = path.basename(options.reviewWorkflow);
  const branch = options.baseRef || "main";
  const since = options.reviewedSince
    ? `&created=${encodeURIComponent(`>=${options.reviewedSince}`)}`
    : "";
  /** @param {string} event @param {string} [filter] */
  const listRuns = (event, filter = "") =>
    flattenFieldPages(
      gh.rest(
        `repos/${options.repository}/actions/workflows/${wfName}/runs?event=${event}${filter}&branch=${encodeURIComponent(branch)}${since}&per_page=100`,
        { paginate: true },
      ),
      "workflow_runs",
    ).filter((run) => run.event === event);
  const actor = options.isDependabot ? "&actor=dependabot%5Bbot%5D" : "";
  const startedByChecks = options.startsAfterChecks ? listRuns("workflow_run", actor) : [];
  const runs = [...listRuns("workflow_dispatch"), ...startedByChecks]
    .filter(
      (r) =>
        r.path === options.reviewWorkflow &&
        r.head_branch === branch &&
        r.head_repository?.full_name === options.repository &&
        isPositiveInt(r.id) &&
        isNewer(r) &&
        matchesReferencedWorkflow(r, options.referencedReviewWorkflow) &&
        (r.event === "workflow_run"
          ? reviewsAfterChecks(options, r, headSha)
          : matchesVerifyWorkflow(r, options, matchesReferencedWorkflow)),
    )
    .sort((a, b) => (isAfter(a, b) ? -1 : 1));

  const humans = readTrustedHumans(options.trustedActorsFile);
  for (const run of runs) {
    const res = verifyDispatchCandidate({
      gh,
      options,
      run,
      humans,
      prNumber,
      headSha,
      exempt,
    });
    if (res) return res;
  }
  return null;
}

/** @param {Verdict.SnapshotRequest} params */
function findReviewRunSnapshot({ gh, options, prNumber, headSha, exempt }) {
  const isAfter = runOrder(options);
  const wfName = path.basename(options.reviewWorkflow);
  const runsPayload = gh.rest(
    `repos/${options.repository}/actions/workflows/${wfName}/runs?head_sha=${headSha}&per_page=100`,
  );
  const matched = (runsPayload.workflow_runs ?? [])
    .filter(
      (r) =>
        r.path === options.reviewWorkflow &&
        r.head_sha === headSha &&
        r.head_repository?.full_name === options.repository &&
        (options.headRef === undefined || r.head_branch === options.headRef) &&
        (r.event === "pull_request" || r.event === "pull_request_target") &&
        ((r.pull_requests ?? []).length === 0 ||
          (r.pull_requests ?? []).some((p) => p.number === prNumber)) &&
        matchesReferencedWorkflow(r, options.referencedReviewWorkflow),
    )
    .sort((a, b) => (isAfter(a, b) ? 1 : -1));

  const nonSkipped = matched.filter((r) => r.conclusion !== "skipped");
  if (options.startsAfterChecks) {
    const reviews = exempt
      ? nonSkipped.filter((run) =>
          mayReview({ run, artifacts: listRunArtifacts(gh, options, run.id), prNumber, exempt }),
        )
      : nonSkipped;
    return { latest: reviews.at(-1) ?? null, nonSkipped: reviews };
  }
  const completed = exempt ? nonSkipped.filter((r) => r.status === "completed").at(-1) : null;
  const latest = completed ?? nonSkipped.at(-1) ?? matched.at(-1) ?? null;
  return { latest, nonSkipped };
}

/** @param {Verdict.VerdictRun} params */
function evaluateVerdictRun({ gh, options, run, verdictCheck, prNumber, headSha, exemption }) {
  if (verdictCheck.status !== "completed" || verdictCheck.conclusion !== "success") {
    return null;
  }
  if (options.passFileOnly) {
    return readPassFileVerdict({
      gh,
      options,
      run,
      prNumber,
      headSha,
      provenance: run.event,
    });
  }
  const runUrl = String(run.html_url ?? run.id);
  const tel = verifyArtifactTelemetry({
    gh,
    options,
    run,
    artifacts: listRunArtifacts(gh, options, run.id),
    prNumber,
    exempt: exemption.exempt,
  });
  if (tel.status === "missing" && exemption.exempt) {
    assertExemptRunNotHeld({
      listRunArtifacts,
      readVerdictComment,
      gh,
      options,
      run,
      prNumber,
      headSha,
      verdictCheck,
      runUrl,
    });
    return exemptResult(exemption, run);
  }
  if (tel.status !== "valid") {
    throw new Error(`review run (${runUrl}) telemetry artifact status: ${tel.status}`);
  }
  assertReviewedBase(options, runUrl, tel.baseRef);
  const provenance = verifyPassingCommentIfConfigured({
    readVerdictComment,
    gh,
    options,
    prNumber,
    headSha,
    verdictCheck,
    runUrl,
    exempt: exemption.exempt,
  });
  return passResult(run, provenance);
}

/** @type {Verdict.IsExemptWithoutVerdict} */
function isExemptWithoutVerdict(exemption, resolved, latest) {
  return (
    exemption.exempt &&
    resolved.kind === "verdictless" &&
    !resolved.sawCancelled &&
    latest.conclusion === "success"
  );
}

export const PUBLISH_VERDICT_STEP = "Publish PR verdict";

/** @param {Job} step */
function stepNeverRan(step) {
  return step.status === "queued" || step.conclusion === "skipped";
}

/** @param {Verdict.Artifact[]} artifacts */
function hasReviewOrVerdictArtifact(artifacts) {
  return artifacts.some((a) => {
    const name = String(a.name ?? "");
    return (
      name.startsWith("automation-review-state-") ||
      name.startsWith("automation-otel-review-") ||
      name.startsWith("automation-structured-output-")
    );
  });
}

/** @param {Verdict.OutcomeQuery} params */
function hasPublishedOutcome({ gh, options, run, verdictCheck }) {
  if (hasReviewOrVerdictArtifact(listRunArtifacts(gh, options, run.id))) {
    return true;
  }
  if (verdictCheck?.conclusion !== "cancelled") {
    return false;
  }
  const job = options.passFileOnly
    ? verdictCheck
    : listOwnJobs(gh, options.repository, run).find(
        (candidate) =>
          candidate.id === verdictCheck.id && candidate.name === options.verdictCheckName,
      );
  if (!job || !Array.isArray(job.steps)) return true;
  if (job.steps.length > 0) {
    const publishStep = job.steps.find((step) => step.name === PUBLISH_VERDICT_STEP);
    if (!publishStep || !stepNeverRan(publishStep)) return true;
  }
  return false;
}

/** @param {Verdict.MatchedRun} params */
function evaluateMatchedRun({ gh, options, latest, nonSkipped, prNumber, headSha, exemption }) {
  if (
    !options.startsAfterChecks &&
    exemption.exempt &&
    (latest.conclusion === "skipped" || latest.status !== "completed")
  ) {
    return exemptResult(exemption, latest);
  }
  const resolved = resolveVerdictCandidate({
    latestCheckRun: (run) => latestCheckRun(gh, options, run, options.verdictCheckName),
    hasPublishedOutcome: (run, verdictCheck) =>
      hasPublishedOutcome({ gh, options, run, verdictCheck }),
    latest,
    nonSkipped,
    isAfter: runOrder(options),
  });
  const evaluateOwn = () =>
    resolved.kind === "verdict"
      ? evaluateVerdictRun({
          gh,
          options,
          run: resolved.run,
          verdictCheck: resolved.verdictCheck,
          prNumber,
          headSha,
          exemption,
        })
      : null;
  /** @param {Verdict.Newer} isNewer */
  const evaluateByHand = (isNewer) =>
    tryWorkflowDispatchVerdict({
      gh,
      options,
      prNumber,
      headSha,
      isNewer,
      exempt: exemption.exempt,
    });
  const evaluateOwnOrNewerHand = () => {
    try {
      return evaluateOwn();
    } catch (ownError) {
      const blockingId = Math.max(
        Number(resolved.blockingPrId ?? 0),
        Number(resolved.run?.id ?? 0),
      );
      const hand = evaluateByHand((run) => run.id > blockingId);
      if (hand) return hand;
      throw ownError;
    }
  };
  const evaluateAfterChecks = () => {
    const newer = evaluateByHand(
      (run) => resolved.kind === "verdictless" || startedAfter(run, resolved.run),
    );
    const own = newer ?? evaluateOwn();
    if (newer || !own || !options.defaultBranchRunsOnly) return own;
    const older = evaluateByHand(() => true);
    if (older || exemption.exempt) return older ?? own;
    throw new Error(`${headSha}: only a run that its own branch defines reports a passed review`);
  };
  const result = options.startsAfterChecks
    ? evaluateAfterChecks()
    : (evaluateOwnOrNewerHand() ??
      (isExemptWithoutVerdict(exemption, resolved, latest)
        ? exemptResult(exemption, latest)
        : evaluateByHand((run) => run.id > resolved.blockingPrId)));
  if (result) return result;
  throw new Error(
    formatReviewFailure({
      headSha,
      verdictCheckName: options.verdictCheckName,
      resolved,
    }),
  );
}

/** @param {Verdict.PendingReview} params */
function settleAndEvaluateRun({ gh, options, eventName, snapshot, prNumber, headSha, exemption }) {
  let currentSnapshot = snapshot;
  const settled = isEventWaitEligible({
    eventName,
    exempt: exemption.exempt,
    waitBudgetSeconds: options.waitBudgetSeconds,
    run: snapshot.latest,
  })
    ? waitForActiveReviewRun({
        gh,
        options,
        prNumber,
        initialRun: snapshot.latest,
        findLatest: () => {
          currentSnapshot = findReviewRunSnapshot({
            gh,
            options,
            prNumber,
            headSha,
            exempt: exemption.exempt,
          });
          return currentSnapshot.latest;
        },
      })
    : snapshot.latest;
  if (!settled) {
    throw new Error(`${headSha}: no passing trusted review run found for PR #${prNumber}`);
  }
  return evaluateMatchedRun({
    gh,
    options,
    latest: settled,
    nonSkipped: currentSnapshot.nonSkipped,
    prNumber,
    headSha,
    exemption,
  });
}

/** @param {Verdict.PullInputs} params */
function assertSinglePrInputs({ prNumber, headRepo, headSha, repository }) {
  if (!isPositiveInt(prNumber)) {
    throw new Error(`pull request number '${prNumber}' is not a positive integer`);
  }
  if (headRepo !== repository) {
    throw new Error(`head repository '${headRepo}' does not match '${repository}' (fork PR)`);
  }
  if (!SHA40_RE.test(headSha)) {
    throw new Error(`head SHA '${headSha}' is not a 40-hex commit SHA`);
  }
}

/** @param {Verdict.PullReview} params */
export function verifySinglePr(params) {
  const { gh, options, eventName, prNumber, headSha, headRepo, prAuthor } = params;
  assertSinglePrInputs({
    prNumber,
    headRepo,
    headSha,
    repository: options.repository,
  });

  const exemption = resolveExemptStatus({
    gh,
    options,
    prNumber,
    headSha,
    prAuthor,
  });
  const attempts =
    eventName === "pull_request" && !exemption.exempt ? Math.max(1, options.pollAttempts) : 1;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const snapshot = findReviewRunSnapshot({
      gh,
      options,
      prNumber,
      headSha,
      exempt: exemption.exempt,
    });
    if (snapshot.latest) {
      return settleAndEvaluateRun({
        gh,
        options,
        eventName,
        snapshot,
        prNumber,
        headSha,
        exemption,
      });
    }
    if (exemption.exempt && !options.startsAfterChecks) {
      return exemptResult(exemption);
    }
    const dispatchResult = tryWorkflowDispatchVerdict({
      gh,
      options,
      prNumber,
      headSha,
      isNewer: () => true,
      exempt: exemption.exempt,
    });
    if (dispatchResult) return dispatchResult;
    if (exemption.exempt) return exemptResult(exemption);
    if (attempt < attempts) gh.sleep(options.pollIntervalSeconds);
  }
  throw new Error(`${headSha}: no passing trusted review run found for PR #${prNumber}`);
}

/**
 * `exemptions` maps the head commit of a pull request that needs no review to the reason.
 * @param {Verdict.MergeGroupReview} params
 */
export function verifyMergeGroupEntries({
  gh,
  options,
  eventName,
  parsedRef,
  queueEntries,
  exemptions = new Map(),
}) {
  const prOptions = { ...options, baseRef: options.baseRef || parsedRef.branch };
  let ownResult = null;
  for (const entry of queueEntries) {
    const prMeta = gh.rest(`repos/${options.repository}/pulls/${entry.prNumber}`);
    const headSha = String(prMeta.head?.sha ?? "");
    const exemptLabel = exemptions.get(headSha);
    try {
      const result = verifySinglePr({
        gh,
        options: {
          ...prOptions,
          ...(exemptLabel && { exempt: true, exemptLabel }),
          ...(options.startsAfterChecks && { reviewedSince: prMeta.created_at }),
        },
        eventName,
        prNumber: entry.prNumber,
        headSha,
        headRepo: String(prMeta.head?.repo?.full_name ?? ""),
        prAuthor: String(prMeta.user?.login ?? ""),
      });
      if (entry.prNumber === parsedRef.ownPr) ownResult = result;
    } catch (err) {
      if (entry.prNumber !== parsedRef.ownPr) {
        throw new Error(
          `merge-queue position ${entry.position} (upstream PR #${entry.prNumber}, ahead of #${parsedRef.ownPr}) failed review verdict check: ${/** @type {Error} */ (err).message}`,
        );
      }
      throw err;
    }
  }
  return ownResult;
}

/** @param {Verdict.VerdictRequest} params */
export function verifyReviewVerdict({ gh, eventName, prNumber, headSha, options }) {
  if (eventName !== "merge_group") {
    return verifySinglePr({
      gh,
      options,
      eventName,
      prNumber: Number(prNumber),
      headSha,
      headRepo: options.headRepo,
      prAuthor: options.prAuthor,
    });
  }
  const queued = readQueuedPulls({ gh, options });
  return "left" in queued
    ? queued.left
    : verifyMergeGroupEntries({ gh, options, eventName, ...queued });
}

/** @type {Verdict.MarkFailure} */
const markFailure =
  (read) =>
  (...args) => {
    try {
      return read(...args);
    } catch (error) {
      throw Object.assign(/** @type {object} */ (error), { readFailure: true });
    }
  };

/** @param {Verdict.Gh} gh */
const markReadFailures = (gh) => ({
  ...gh,
  rest: markFailure(gh.rest),
  readArtifactFile: markFailure(gh.fetchArtifactFile),
});

/**
 * Return why this commit has no proven review, or an empty string. The proof is the review file of
 * the newest run that reviewed the commit against the default branch. A failed read throws. With
 * `isDependabot`, only passes without a finding count.
 * @param {Verdict.Proof} params
 */
export function proveReviewed({ gh, repository, pull, baseRef, trustedActorsFile, isDependabot }) {
  const options = parseOptions(
    JSON.stringify({
      repository,
      "base-ref": baseRef,
      "trusted-actors-file": trustedActorsFile,
      "review-event": "workflow_run",
    }),
    {},
  );
  try {
    verifySinglePr({
      gh: markReadFailures(gh),
      options: {
        ...options,
        headRef: pull.headRef,
        reviewedSince: pull.createdAt,
        passFileOnly: true,
        isDependabot,
      },
      eventName: "merge",
      prNumber: pull.number,
      headSha: pull.headSha,
      headRepo: pull.headRepo,
      prAuthor: "",
    });
    return "";
  } catch (cause) {
    const error = /** @type {Error & { readFailure?: boolean }} */ (cause);
    if (error.readFailure) throw error;
    return error.message;
  }
}
