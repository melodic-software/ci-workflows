const ACTIVE_REVIEW_STATUSES = new Set([
  "queued",
  "in_progress",
  "waiting",
  "pending",
  "requested",
]);

export const REVIEW_WAIT_EVENTS = Object.freeze([
  "com.github.pull_request.check_suite.status.changed.v1",
  "com.github.pull_request.comment.created.v1",
  "com.github.pull_request.head.changed.v1",
]);

const MAX_EVENT_WAKES = 100;

export function isActiveReviewRun(run) {
  return Boolean(run && ACTIVE_REVIEW_STATUSES.has(String(run.status ?? "")));
}

export function isEventWaitEligible({
  eventName,
  exempt,
  waitBudgetSeconds,
  run,
}) {
  return (
    eventName === "pull_request" &&
    !exempt &&
    waitBudgetSeconds > 0 &&
    isActiveReviewRun(run)
  );
}

function formatError(err) {
  if (!err) return "unknown error";
  const stderr =
    typeof err.stderr === "string"
      ? err.stderr.trim()
      : Buffer.isBuffer(err.stderr)
        ? err.stderr.toString("utf8").trim()
        : "";
  const base = err instanceof Error ? err.message : String(err);
  return stderr && !base.includes(stderr) ? `${base}: ${stderr}` : base;
}

function cleanupSubscription(gh, subscriptionId, log) {
  if (!subscriptionId || typeof gh.deleteEventSubscription !== "function") {
    return;
  }
  try {
    gh.deleteEventSubscription(subscriptionId);
  } catch (err) {
    log(
      `require-review-verdict: failed to delete event subscription ${subscriptionId}: ${formatError(err)}`,
    );
  }
}

function openEventSubscription({ gh, resourceUrl, log }) {
  if (
    typeof gh.createEventSubscription !== "function" ||
    typeof gh.listenEvent !== "function"
  ) {
    return null;
  }
  try {
    const created = gh.createEventSubscription({
      resourceUrl,
      events: REVIEW_WAIT_EVENTS,
    });
    const subscriptionId = String(created ?? "").trim();
    if (!subscriptionId) {
      log(
        "require-review-verdict: event subscription creation returned empty id; falling back to bounded polling.",
      );
      return null;
    }
    return subscriptionId;
  } catch (err) {
    log(
      `require-review-verdict: event subscription unavailable (${formatError(err)}); falling back to bounded polling.`,
    );
    return null;
  }
}

function listenOnce({ gh, subscriptionId, sliceSec, log }) {
  try {
    const res = gh.listenEvent({ subscriptionId, timeoutSeconds: sliceSec });
    if (res?.status === "error") {
      log(
        `require-review-verdict: gh event listen returned error (${res.error ?? "unknown"}); falling back to bounded polling.`,
      );
      return { fallback: true, timedOut: false };
    }
    return { fallback: false, timedOut: res?.status === "timeout" };
  } catch (err) {
    log(
      `require-review-verdict: gh event listen failed (${formatError(err)}); falling back to bounded polling.`,
    );
    return { fallback: true, timedOut: false };
  }
}

function listenUntilSettled({
  gh,
  subscriptionId,
  options,
  deadlineMs,
  findLatest,
}) {
  const now = typeof gh.now === "function" ? () => gh.now() : () => Date.now();
  const log =
    typeof gh.logNotice === "function"
      ? (msg) => gh.logNotice(msg)
      : (msg) => process.stderr.write(`${msg}\n`);
  let latest = findLatest();

  for (
    let wakes = 0;
    wakes < MAX_EVENT_WAKES && isActiveReviewRun(latest);
    wakes += 1
  ) {
    const remainingSec = Math.ceil((deadlineMs - now()) / 1000);
    if (remainingSec <= 0) break;
    const sliceSec =
      options.eventListenSliceSeconds > 0
        ? Math.min(remainingSec, options.eventListenSliceSeconds)
        : remainingSec;
    const beforeMs = now();
    const outcome = listenOnce({ gh, subscriptionId, sliceSec, log });
    if (outcome.fallback) {
      return { latest, fallback: true };
    }
    latest = findLatest();
    if (outcome.timedOut && now() <= beforeMs) break;
  }
  return { latest, fallback: false };
}

function pollUntilSettled({
  gh,
  now,
  deadlineMs,
  intervalSeconds,
  findLatest,
}) {
  let latest = findLatest();
  const safeInterval = Math.max(1, intervalSeconds);
  while (isActiveReviewRun(latest)) {
    const remainingSec = Math.ceil((deadlineMs - now()) / 1000);
    if (remainingSec <= 0) break;
    const sleepSec = Math.min(safeInterval, remainingSec);
    const beforeMs = now();
    gh.sleep(sleepSec);
    latest = findLatest();
    if (now() <= beforeMs) break;
  }
  return latest;
}

export function waitForActiveReviewRun({
  gh,
  options,
  prNumber,
  initialRun,
  findLatest,
}) {
  const now = typeof gh.now === "function" ? () => gh.now() : () => Date.now();
  const log =
    typeof gh.logNotice === "function"
      ? (msg) => gh.logNotice(msg)
      : (msg) => process.stderr.write(`${msg}\n`);
  const deadlineMs = now() + options.waitBudgetSeconds * 1000;
  const resourceUrl = `https://github.com/${options.repository}/pull/${prNumber}`;
  let subscriptionId = openEventSubscription({ gh, resourceUrl, log });
  let latest = initialRun;
  let needsPolling = !subscriptionId;

  try {
    if (subscriptionId) {
      const listened = listenUntilSettled({
        gh,
        subscriptionId,
        options,
        deadlineMs,
        findLatest,
      });
      latest = listened.latest;
      needsPolling = listened.fallback;
    }

    if (needsPolling && isActiveReviewRun(latest)) {
      cleanupSubscription(gh, subscriptionId, log);
      subscriptionId = null;
      latest = pollUntilSettled({
        gh,
        now,
        deadlineMs,
        intervalSeconds: options.fallbackPollIntervalSeconds,
        findLatest,
      });
    }
    return latest;
  } finally {
    cleanupSubscription(gh, subscriptionId, log);
  }
}
