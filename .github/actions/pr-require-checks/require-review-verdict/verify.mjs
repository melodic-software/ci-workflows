import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import {
  isActiveReviewRun,
  isEventWaitEligible,
  waitForActiveReviewRun,
} from "./review-wait.mjs";
import {
  formatReviewFailure,
  resolveVerdictCandidate,
} from "./review-walkback.mjs";
import {
  evaluateExemptBot,
  evaluateVerdictComment,
  extractMergeQueuePrs,
  isPlainObject,
  isPositiveInt,
  parseMergeGroupRef,
  parseOptions,
  parseTelemetryVerdict,
} from "./verdict-schema.mjs";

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

const SHA40_RE = /^[0-9a-f]{40}$/u;

const MERGE_QUEUE_QUERY = `query($o: String!, $r: String!, $b: String!) {
  repository(owner: $o, name: $r) {
    mergeQueue(branch: $b) {
      entries(first: 100) {
        totalCount
        nodes {
          position
          pullRequest {
            number
          }
        }
      }
    }
  }
}`;

function createGhClient() {
  return {
    rest(endpoint, { paginate = false } = {}) {
      const args = ["api", endpoint];
      if (paginate) args.push("--paginate", "--slurp");
      const out = execFileSync("gh", args, {
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      });
      return JSON.parse(out);
    },
    queryMergeQueue(vars) {
      const args = ["api", "graphql", "-f", `query=${MERGE_QUEUE_QUERY}`];
      for (const [key, val] of Object.entries(vars)) {
        args.push("-F", `${key}=${val}`);
      }
      const out = execFileSync("gh", args, {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      });
      return JSON.parse(out);
    },
    readArtifactFile(repo, artifactId, memberName) {
      const tmpDir = mkdtempSync(path.join(os.tmpdir(), "verdict-art-"));
      try {
        const zipPath = path.join(tmpDir, "artifact.zip");
        const buf = execFileSync(
          "gh",
          ["api", `repos/${repo}/actions/artifacts/${artifactId}/zip`],
          { maxBuffer: 32 * 1024 * 1024 },
        );
        appendFileSync(zipPath, buf);
        return execFileSync("unzip", ["-p", zipPath, memberName], {
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
        });
      } catch {
        return "";
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    now() {
      return Date.now();
    },
    logNotice(message) {
      process.stderr.write(`${message}\n`);
    },
    createEventSubscription({ resourceUrl, events }) {
      const out = execFileSync(
        "gh",
        [
          "event",
          "subscription",
          "create",
          "--resource",
          resourceUrl,
          "--event",
          events.join(","),
          "--json",
          "id",
          "--jq",
          ".id",
        ],
        {
          encoding: "utf8",
          maxBuffer: 4 * 1024 * 1024,
        },
      );
      return out.trim();
    },
    listenEvent({ subscriptionId, timeoutSeconds }) {
      const bounded = Math.max(1, Math.ceil(timeoutSeconds));
      const res = spawnSync(
        "gh",
        [
          "event",
          "listen",
          "--subscription",
          subscriptionId,
          "--count",
          "1",
          "--timeout",
          `${bounded}s`,
        ],
        {
          encoding: "utf8",
          maxBuffer: 4 * 1024 * 1024,
        },
      );
      if (res.error) throw res.error;
      if (res.status === 0) {
        return { status: "event", output: (res.stdout ?? "").trim() };
      }
      if (res.status === 8) {
        return { status: "timeout", output: "" };
      }
      const detail =
        (res.stderr ?? "").trim() ||
        (res.stdout ?? "").trim() ||
        `exit ${String(res.status)}`;
      throw new Error(`gh event listen failed (${detail})`);
    },
    deleteEventSubscription(subscriptionId) {
      execFileSync("gh", ["event", "subscription", "delete", subscriptionId], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    },
    sleep(seconds) {
      if (seconds > 0) {
        Atomics.wait(
          new Int32Array(new SharedArrayBuffer(4)),
          0,
          0,
          seconds * 1000,
        );
      }
    },
  };
}

function flattenPages(pages) {
  if (!Array.isArray(pages) || pages.length === 0) return [];
  return Array.isArray(pages[0]) ? pages.flat() : pages;
}

function flattenFieldPages(pages, field) {
  if (isPlainObject(pages) && Array.isArray(pages[field])) return pages[field];
  if (!Array.isArray(pages)) return [];
  return pages.flatMap((page) =>
    isPlainObject(page) && Array.isArray(page[field]) ? page[field] : [],
  );
}

function matchesReferencedWorkflow(run, requiredRef) {
  if (!requiredRef) return true;
  const refs = Array.isArray(run.referenced_workflows)
    ? run.referenced_workflows
    : [];
  return refs.some((w) => w.path === requiredRef);
}

function latestCheckRun(gh, repo, suiteId, checkName) {
  const encoded = encodeURIComponent(checkName);
  const data = gh.rest(
    `repos/${repo}/check-suites/${suiteId}/check-runs?check_name=${encoded}&per_page=20`,
  );
  return (
    (data.check_runs ?? [])
      .filter((c) => c.app?.slug === "github-actions" && c.name === checkName)
      .sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
      .at(-1) ?? null
  );
}

function readTrustedHumans(actorsFile) {
  if (!actorsFile) return [];
  const doc = JSON.parse(readFileSync(actorsFile, "utf8"));
  return (doc.actors ?? [])
    .filter((a) => a.kind === "human" && isPositiveInt(a.id))
    .map((a) => a.id);
}

function resolveExemptStatus({ gh, options, prNumber, headSha, prAuthor }) {
  if (options.exempt) {
    return { exempt: true, label: options.exemptLabel };
  }
  const rule = options.exemptBots.find((b) => b.login === prAuthor);
  if (!rule) return { exempt: false, label: "" };
  const pr = gh.rest(`repos/${options.repository}/pulls/${prNumber}`);
  const commits = flattenPages(
    gh.rest(
      `repos/${options.repository}/pulls/${prNumber}/commits?per_page=100`,
      { paginate: true },
    ),
  );
  const files = flattenPages(
    gh.rest(
      `repos/${options.repository}/pulls/${prNumber}/files?per_page=100`,
      {
        paginate: true,
      },
    ),
  );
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

function verifyArtifactTelemetry({ gh, options, run, prNumber, exempt }) {
  const runId = run.id;
  const runAttempt = run.run_attempt ?? 1;
  const artifacts = flattenFieldPages(
    gh.rest(
      `repos/${options.repository}/actions/runs/${runId}/artifacts?per_page=100`,
      { paginate: true },
    ),
    "artifacts",
  ).filter((a) => a.workflow_run?.id === runId);

  const expectedName = `automation-otel-review-${prNumber}-${runId}-${runAttempt}`;
  const suffix = `-${runId}-${runAttempt}`;
  const other = artifacts.some(
    (a) =>
      String(a.name ?? "").startsWith("automation-otel-review-") &&
      String(a.name ?? "").endsWith(suffix) &&
      a.name !== expectedName,
  );
  if (other) {
    throw new Error(
      `review run ${run.html_url ?? runId} holds the review record of another pull request`,
    );
  }
  const otelArtifact = artifacts
    .filter((a) => a.name === expectedName && !a.expired)
    .sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
    .at(-1);
  if (!otelArtifact) return { status: "missing", baseRef: "" };

  const telemetryJsonl = gh.readArtifactFile(
    options.repository,
    otelArtifact.id,
    "telemetry.jsonl",
  );
  const rollupJsonl = gh.readArtifactFile(
    options.repository,
    otelArtifact.id,
    "rollup.jsonl",
  );
  const parsed = parseTelemetryVerdict({
    telemetryJsonl,
    rollupJsonl,
    runId,
    runAttempt,
    prNumber,
    repository: options.repository,
    exempt,
  });
  return {
    status: parsed.valid ? "valid" : "invalid",
    baseRef: parsed.baseRef,
  };
}

function assertPassingCheckRun(check, runUrl, label) {
  if (check?.status !== "completed" || check?.conclusion !== "success") {
    throw new Error(`workflow_dispatch run (${runUrl}) lacks passing ${label}`);
  }
}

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
  const attempt = run.run_attempt ?? 1;
  const ctxName = `automation-pr-context-${prNumber}-${attempt}`;
  const ctxArt = artifacts.find((a) => a.name === ctxName && !a.expired);
  if (ctxArt) {
    const rawCtx = gh.readArtifactFile(
      options.repository,
      ctxArt.id,
      "partition-summary.json",
    );
    const ctxDoc = rawCtx ? JSON.parse(rawCtx) : null;
    if (
      !isPlainObject(ctxDoc) ||
      ctxDoc.pr_number !== prNumber ||
      ctxDoc.head_sha !== headSha
    ) {
      throw new Error(
        `workflow_dispatch run (${run.html_url ?? run.id}) context artifact does not match PR #${prNumber} @ ${headSha}`,
      );
    }
    const tel = verifyArtifactTelemetry({ gh, options, run, prNumber, exempt });
    if (tel.status === "valid") {
      return {
        verdict: "pass",
        provenance: "workflow-dispatch",
        runUrl: String(run.html_url ?? ""),
      };
    }
  }
  const comments = flattenPages(
    gh.rest(
      `repos/${options.repository}/issues/${prNumber}/comments?per_page=100`,
      { paginate: true },
    ),
  );
  const commentEval = evaluateVerdictComment({
    comments,
    headSha,
    startedAt: verdictCheck.started_at,
    completedAt: verdictCheck.completed_at,
    botLogin: options.verdictBotLogin,
    botId: options.verdictBotId,
    exempt,
    allowCarriedForward: options.allowCarriedForward,
  });
  if (commentEval.status !== "valid") {
    throw new Error(
      `workflow_dispatch run (${run.html_url ?? run.id}) verdict comment status: ${commentEval.status}`,
    );
  }
  return {
    verdict: "pass",
    provenance: commentEval.provenance,
    runUrl: String(run.html_url ?? ""),
  };
}

function verifyDispatchCandidate({
  gh,
  options,
  run,
  humans,
  prNumber,
  headSha,
  exempt,
}) {
  const attempt = run.run_attempt ?? 1;
  const artifacts = flattenFieldPages(
    gh.rest(
      `repos/${options.repository}/actions/runs/${run.id}/artifacts?per_page=100`,
      { paginate: true },
    ),
    "artifacts",
  ).filter((a) => a.workflow_run?.id === run.id);
  const otelName = `automation-otel-review-${prNumber}-${run.id}-${attempt}`;
  const ctxName = `automation-pr-context-${prNumber}-${attempt}`;
  if (!artifacts.some((a) => a.name === otelName || a.name === ctxName)) {
    return null;
  }
  const runUrl = run.html_url ?? run.id;
  if (run.status !== "completed" || run.conclusion !== "success") {
    throw new Error(`workflow_dispatch run (${runUrl}) did not succeed`);
  }
  if (humans.length > 0) {
    const actorOk =
      run.actor?.type === "User" &&
      run.triggering_actor?.type === "User" &&
      humans.includes(run.actor.id) &&
      humans.includes(run.triggering_actor.id);
    if (!actorOk) {
      throw new Error(
        `workflow_dispatch run (${runUrl}) was triggered by an untrusted actor`,
      );
    }
  }
  const vt = latestCheckRun(
    gh,
    options.repository,
    run.check_suite_id,
    options.verifyTriggerCheckName,
  );
  assertPassingCheckRun(vt, runUrl, "Verify Trigger check");
  const verdictCheck = latestCheckRun(
    gh,
    options.repository,
    run.check_suite_id,
    options.verdictCheckName,
  );
  assertPassingCheckRun(verdictCheck, runUrl, "verdict check");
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

function tryWorkflowDispatchVerdict(params) {
  const { gh, options, prNumber, headSha, minId, exempt } = params;
  const wfName = path.basename(options.reviewWorkflow);
  const branch = options.baseRef || "main";
  const pages = gh.rest(
    `repos/${options.repository}/actions/workflows/${wfName}/runs?event=workflow_dispatch&branch=${encodeURIComponent(branch)}&per_page=100`,
    { paginate: true },
  );
  const runs = flattenFieldPages(pages, "workflow_runs")
    .filter(
      (r) =>
        r.path === options.reviewWorkflow &&
        r.event === "workflow_dispatch" &&
        r.head_branch === branch &&
        r.head_repository?.full_name === options.repository &&
        isPositiveInt(r.id) &&
        r.id > minId &&
        matchesReferencedWorkflow(r, options.referencedReviewWorkflow) &&
        matchesReferencedWorkflow(r, options.referencedVerifyWorkflow),
    )
    .sort((a, b) => b.id - a.id);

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

function findReviewRunSnapshot({ gh, options, prNumber, headSha, exempt }) {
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
        (r.event === "pull_request" || r.event === "pull_request_target") &&
        ((r.pull_requests ?? []).length === 0 ||
          (r.pull_requests ?? []).some((p) => p.number === prNumber)) &&
        matchesReferencedWorkflow(r, options.referencedReviewWorkflow),
    )
    .sort((a, b) => (a.id ?? 0) - (b.id ?? 0));

  const nonSkipped = matched.filter((r) => r.conclusion !== "skipped");
  const completed = exempt
    ? nonSkipped.filter((r) => r.status === "completed").at(-1)
    : null;
  const latest = completed ?? nonSkipped.at(-1) ?? matched.at(-1) ?? null;
  return { latest, nonSkipped };
}

function verifyPassingCommentIfConfigured({
  gh,
  options,
  prNumber,
  headSha,
  verdictCheck,
  runUrl,
  exempt,
}) {
  if (!options.verdictBotLogin || !isPositiveInt(options.verdictBotId)) {
    return "fresh";
  }
  const comments = flattenPages(
    gh.rest(
      `repos/${options.repository}/issues/${prNumber}/comments?per_page=100`,
      { paginate: true },
    ),
  );
  const commentEval = evaluateVerdictComment({
    comments,
    headSha,
    startedAt: verdictCheck.started_at,
    completedAt: verdictCheck.completed_at,
    botLogin: options.verdictBotLogin,
    botId: options.verdictBotId,
    exempt,
    allowCarriedForward: options.allowCarriedForward,
  });
  if (commentEval.status !== "valid") {
    throw new Error(
      `review run (${runUrl}) sticky verdict comment invalid: ${commentEval.status}`,
    );
  }
  return commentEval.provenance;
}

function evaluateVerdictRun({
  gh,
  options,
  run,
  verdictCheck,
  prNumber,
  headSha,
  exemption,
}) {
  if (
    verdictCheck.status !== "completed" ||
    verdictCheck.conclusion !== "success"
  ) {
    return null;
  }
  const runUrl = String(run.html_url ?? run.id);
  const tel = verifyArtifactTelemetry({
    gh,
    options,
    run,
    prNumber,
    exempt: exemption.exempt,
  });
  if (tel.status === "missing" && exemption.exempt) {
    return {
      verdict: "exempt",
      provenance: `exempt:${exemption.label}`,
      runUrl: String(run.html_url ?? ""),
    };
  }
  if (tel.status !== "valid") {
    throw new Error(
      `review run (${runUrl}) telemetry artifact status: ${tel.status}`,
    );
  }
  if (options.baseRef && tel.baseRef !== options.baseRef) {
    throw new Error(
      `review run (${runUrl}) reviewed base '${tel.baseRef || "missing"}' instead of '${options.baseRef}'`,
    );
  }
  const provenance = verifyPassingCommentIfConfigured({
    gh,
    options,
    prNumber,
    headSha,
    verdictCheck,
    runUrl,
    exempt: exemption.exempt,
  });
  return {
    verdict: "pass",
    provenance,
    runUrl: String(run.html_url ?? ""),
  };
}

function isExemptWithoutVerdict(exemption, resolved, latest) {
  return (
    exemption.exempt &&
    resolved.kind === "verdictless" &&
    !resolved.sawCancelled &&
    latest.conclusion === "success"
  );
}

function evaluateMatchedRun({
  gh,
  options,
  latest,
  nonSkipped,
  prNumber,
  headSha,
  exemption,
}) {
  if (
    exemption.exempt &&
    (latest.conclusion === "skipped" || latest.status !== "completed")
  ) {
    return {
      verdict: "exempt",
      provenance: `exempt:${exemption.label}`,
      runUrl: String(latest.html_url ?? ""),
    };
  }
  const resolved = resolveVerdictCandidate({
    latestCheckRun: (suiteId) =>
      latestCheckRun(gh, options.repository, suiteId, options.verdictCheckName),
    latest,
    nonSkipped,
  });
  if (resolved.kind === "verdict") {
    const res = evaluateVerdictRun({
      gh,
      options,
      run: resolved.run,
      verdictCheck: resolved.verdictCheck,
      prNumber,
      headSha,
      exemption,
    });
    if (res) return res;
  }
  if (isExemptWithoutVerdict(exemption, resolved, latest)) {
    return {
      verdict: "exempt",
      provenance: `exempt:${exemption.label}`,
      runUrl: String(latest.html_url ?? ""),
    };
  }
  const dispatchResult = tryWorkflowDispatchVerdict({
    gh,
    options,
    prNumber,
    headSha,
    minId: resolved.blockingPrId,
    exempt: exemption.exempt,
  });
  if (dispatchResult) return dispatchResult;
  throw new Error(
    formatReviewFailure({
      headSha,
      verdictCheckName: options.verdictCheckName,
      resolved,
    }),
  );
}

function settleAndEvaluateRun({
  gh,
  options,
  eventName,
  snapshot,
  prNumber,
  headSha,
  exemption,
}) {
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
    throw new Error(
      `${headSha}: no passing trusted review run found for PR #${prNumber}`,
    );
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

function assertSinglePrInputs({ prNumber, headRepo, headSha, repository }) {
  if (!isPositiveInt(prNumber)) {
    throw new Error(
      `pull request number '${prNumber}' is not a positive integer`,
    );
  }
  if (headRepo !== repository) {
    throw new Error(
      `head repository '${headRepo}' does not match '${repository}' (fork PR)`,
    );
  }
  if (!SHA40_RE.test(headSha)) {
    throw new Error(`head SHA '${headSha}' is not a 40-hex commit SHA`);
  }
}

export function verifySinglePr(params) {
  const { gh, options, eventName, prNumber, headSha, headRepo, prAuthor } =
    params;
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
    eventName === "pull_request" && !exemption.exempt
      ? Math.max(1, options.pollAttempts)
      : 1;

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
    if (exemption.exempt) {
      return {
        verdict: "exempt",
        provenance: `exempt:${exemption.label}`,
        runUrl: "",
      };
    }
    const dispatchResult = tryWorkflowDispatchVerdict({
      gh,
      options,
      prNumber,
      headSha,
      minId: 0,
      exempt: false,
    });
    if (dispatchResult) return dispatchResult;
    if (attempt < attempts) gh.sleep(options.pollIntervalSeconds);
  }
  throw new Error(
    `${headSha}: no passing trusted review run found for PR #${prNumber}`,
  );
}

function verifyMergeGroupEntries({
  gh,
  options,
  eventName,
  parsedRef,
  queueEntries,
}) {
  let ownResult = null;
  for (const entry of queueEntries) {
    const prMeta = gh.rest(
      `repos/${options.repository}/pulls/${entry.prNumber}`,
    );
    const prOptions = {
      ...options,
      baseRef: options.baseRef || parsedRef.branch,
    };
    try {
      const result = verifySinglePr({
        gh,
        options: prOptions,
        eventName,
        prNumber: entry.prNumber,
        headSha: String(prMeta.head?.sha ?? ""),
        headRepo: String(prMeta.head?.repo?.full_name ?? ""),
        prAuthor: String(prMeta.user?.login ?? ""),
      });
      if (entry.prNumber === parsedRef.ownPr) ownResult = result;
    } catch (err) {
      if (entry.prNumber !== parsedRef.ownPr) {
        throw new Error(
          `merge-queue position ${entry.position} (upstream PR #${entry.prNumber}, ahead of #${parsedRef.ownPr}) failed review verdict check: ${err.message}`,
        );
      }
      throw err;
    }
  }
  return ownResult;
}

export function verifyReviewVerdict({
  gh,
  eventName,
  prNumber,
  headSha,
  options,
}) {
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
  const parsedRef = parseMergeGroupRef(options.githubRef);
  if (!parsedRef) {
    throw new Error(
      `cannot read pull request number from merge-group ref '${options.githubRef}'`,
    );
  }
  const [owner, repo] = options.repository.split("/");
  const queueRaw = gh.queryMergeQueue({
    o: owner,
    r: repo,
    b: parsedRef.branch,
  });
  const queueEntries = extractMergeQueuePrs(queueRaw, parsedRef.ownPr);
  if (!queueEntries) {
    throw new Error(
      `could not validate merge queue of '${parsedRef.branch}' for #${parsedRef.ownPr}`,
    );
  }
  return verifyMergeGroupEntries({
    gh,
    options,
    eventName,
    parsedRef,
    queueEntries,
  });
}

function writeOutputs(result, outputPath) {
  if (!outputPath) return;
  appendFileSync(
    outputPath,
    `verdict=${result.verdict}\nprovenance=${result.provenance}\nrun-url=${result.runUrl}\n`,
  );
}

export function main(env = process.env, gh = createGhClient()) {
  try {
    const options = parseOptions(env.OPTIONS_JSON ?? "{}", env);
    const result = verifyReviewVerdict({
      gh,
      eventName: env.EVENT_NAME ?? env.GITHUB_EVENT_NAME ?? "pull_request",
      prNumber: env.PR_NUMBER ?? "",
      headSha: env.HEAD_SHA ?? "",
      options,
    });
    writeOutputs(result, env.GITHUB_OUTPUT ?? "");
    process.stdout.write(
      `Verified review verdict: ${result.verdict} (${result.provenance})\n`,
    );
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`::error::${msg}\n`);
    return 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exit(main());
}
