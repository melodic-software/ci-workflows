// @ts-check
/** @import { Context, Gh, Log, Snapshot } from "./types.ts" */
/** @typedef {Snapshot["latest"]} Latest */
/** @typedef {{ gh: Gh, log: Log, subscriptionId: string }} Subscription */
/** @typedef {{ gh: Gh, now: () => number, deadlineMs: number, findLatest: () => Latest }} Wait */

const ACTIVE_REVIEW_STATUSES = new Set([
  "queued",
  "in_progress",
  "waiting",
  "pending",
  "requested",
]);

const REVIEW_WAIT_EVENTS = Object.freeze([
  "com.github.pull_request.check_suite.status.changed.v1",
  "com.github.pull_request.comment.created.v1",
  "com.github.pull_request.head.changed.v1",
]);

const MAX_EVENT_WAKES = 100;

/** @param {Latest} run */
export function isActiveReviewRun(run) {
  return Boolean(run && ACTIVE_REVIEW_STATUSES.has(String(run.status ?? "")));
}

/** @param {{ eventName: string, exempt: boolean, waitBudgetSeconds: number, run: Latest }} params */
export function isEventWaitEligible({ eventName, exempt, waitBudgetSeconds, run }) {
  return eventName === "pull_request" && !exempt && waitBudgetSeconds > 0 && isActiveReviewRun(run);
}

/** @param {unknown} err */
function formatError(err) {
  if (!err) return "unknown error";
  const output = typeof err === "object" && "stderr" in err ? err.stderr : undefined;
  const stderr =
    typeof output === "string"
      ? output.trim()
      : Buffer.isBuffer(output)
        ? output.toString("utf8").trim()
        : "";
  const base = err instanceof Error ? err.message : String(err);
  return stderr && !base.includes(stderr) ? `${base}: ${stderr}` : base;
}

/** @param {Gh} gh @param {string | null} subscriptionId @param {Log} log */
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

/** @param {Pick<Subscription, "gh" | "log"> & { resourceUrl: string }} params */
function openEventSubscription({ gh, resourceUrl, log }) {
  if (typeof gh.createEventSubscription !== "function" || typeof gh.listenEvent !== "function") {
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

/** @param {Subscription & { sliceSec: number }} params */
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

/** @param {Subscription & Wait & Context} params */
function listenUntilSettled({ gh, now, log, subscriptionId, options, deadlineMs, findLatest }) {
  let latest = findLatest();

  for (let wakes = 0; wakes < MAX_EVENT_WAKES && isActiveReviewRun(latest); wakes += 1) {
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

/** @param {Wait & { intervalSeconds: number }} params */
function pollUntilSettled({ gh, now, deadlineMs, intervalSeconds, findLatest }) {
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

/** @param {Context & { prNumber: number, initialRun: Latest, findLatest: Wait["findLatest"] }} params */
export function waitForActiveReviewRun({ gh, options, prNumber, initialRun, findLatest }) {
  const now = typeof gh.now === "function" ? () => gh.now() : () => Date.now();
  /** @type {Log} */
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
        now,
        log,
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
