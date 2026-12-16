const VALID_PRIOS = new Set(["critical", "high", "medium", "low"]);
const FAILURE_MARKER_PATTERN = /<!--\s*automation-work-failure\b([^>]*?)-->/giu;
const FAILURE_TOKEN_PATTERN = /\b([a-z][a-z0-9-]*)=([^\s]+)/giu;
const FAILURE_MAX_ATTEMPTS = 2;
/** Stands in for the failure records of an issue whose comments were not all read. */
export const UNREAD_COMMENTS = { failureClass: "unread-comments", attempt: 0 };
const TRUSTED_FAILURE_MARKER_BOTS = new Set([
  "github-actions",
  "melodic-automation-lanes",
]);

export function readIssueField(item, fieldName) {
  return String(
    (item?.issueFieldValues?.nodes || []).find(
      (f) =>
        String(f?.field?.name || "")
          .trim()
          .toLowerCase() === fieldName,
    )?.name || "",
  )
    .trim()
    .toLowerCase();
}

export function readIssuePriority(item, labels) {
  const labelVal = labels
    .find((l) => /^priority:\s*/iu.test(l))
    ?.replace(/^priority:\s*/iu, "")
    .trim()
    .toLowerCase();
  if (labelVal && VALID_PRIOS.has(labelVal)) return labelVal;
  const fieldVal = readIssueField(item, "priority");
  return VALID_PRIOS.has(fieldVal) ? fieldVal : "none";
}

export function readIssueSize(item, labels) {
  const fieldVal = readIssueField(item, "size");
  if (fieldVal) return fieldVal;
  const labelVal = labels
    .find((l) => /^size:\s*/iu.test(l))
    ?.replace(/^size:\s*/iu, "")
    .trim()
    .toLowerCase();
  return labelVal || "";
}

function isTrustedFailureMarkerComment(node) {
  if (!node || typeof node !== "object") return false;
  const actor =
    node.author && typeof node.author === "object"
      ? { login: node.author.login, type: node.author.__typename }
      : node.user && typeof node.user === "object"
        ? { login: node.user.login, type: node.user.type }
        : null;
  if (actor?.type !== "Bot") return false;
  const baseLogin = String(actor.login || "")
    .trim()
    .replace(/\[bot\]$/iu, "")
    .toLowerCase();
  return TRUSTED_FAILURE_MARKER_BOTS.has(baseLogin);
}

export function parseLatestFailureMarker(commentNodes) {
  const markers = [];
  for (const node of commentNodes || []) {
    if (!isTrustedFailureMarkerComment(node)) continue;
    const body = String(node.body || "");
    FAILURE_MARKER_PATTERN.lastIndex = 0;
    for (const match of body.matchAll(FAILURE_MARKER_PATTERN)) {
      const attrs = {};
      for (const token of (match[1] || "").matchAll(FAILURE_TOKEN_PATTERN)) {
        attrs[token[1].toLowerCase()] = token[2];
      }
      const attemptRaw = Number.parseInt(attrs.attempt || "", 10);
      markers.push({
        failureClass: String(attrs.class || "")
          .trim()
          .toLowerCase(),
        attempt:
          Number.isSafeInteger(attemptRaw) && attemptRaw > 0 ? attemptRaw : 0,
        nextAfter: String(attrs["next-after"] || "").trim(),
      });
    }
  }
  if (markers.length === 0) return null;

  let sawMaxTurns = false;
  let maxAttempt = 0;
  let latestNonRateLimit = null;
  let bestNextAfter = "";
  let bestNextAfterMs = Number.NEGATIVE_INFINITY;
  let bestNextAfterClass = "";

  for (let i = markers.length - 1; i >= 0; i -= 1) {
    const marker = markers[i];
    if (marker.failureClass === "max-turns") sawMaxTurns = true;
    if (marker.attempt > maxAttempt) maxAttempt = marker.attempt;
    if (!latestNonRateLimit && marker.failureClass !== "rate-limit") {
      latestNonRateLimit = marker;
    }
    if (marker.nextAfter) {
      const parsedMs = Date.parse(marker.nextAfter);
      if (Number.isFinite(parsedMs) && parsedMs > bestNextAfterMs) {
        bestNextAfterMs = parsedMs;
        bestNextAfter = marker.nextAfter;
        bestNextAfterClass = marker.failureClass;
      }
    }
  }

  const newest = markers[markers.length - 1];
  const failureClass = sawMaxTurns
    ? "max-turns"
    : maxAttempt >= FAILURE_MAX_ATTEMPTS
      ? latestNonRateLimit?.failureClass || newest.failureClass
      : bestNextAfterClass ||
        latestNonRateLimit?.failureClass ||
        newest.failureClass;

  return { failureClass, attempt: maxAttempt, nextAfter: bestNextAfter };
}

export function getCandidateSkipReason({ size, latestFailure, nowMs }) {
  if (size === "large") {
    return "Size is 'large' (excluded from automatic slot allocation; split into smaller work items)";
  }
  if (!latestFailure) return "";
  if (latestFailure === UNREAD_COMMENTS) {
    return "not all of its comments could be read";
  }
  if (latestFailure.failureClass === "max-turns") {
    return "latest work-failure marker has class=max-turns (exceeded maxTurns cap)";
  }
  if (latestFailure.attempt >= FAILURE_MAX_ATTEMPTS) {
    return `latest work-failure marker reached attempt=${latestFailure.attempt} (circuit breaker open)`;
  }
  if (latestFailure.nextAfter) {
    const nextAfterMs = Date.parse(latestFailure.nextAfter);
    if (Number.isFinite(nextAfterMs) && nextAfterMs > nowMs) {
      return `in failure cooldown until ${latestFailure.nextAfter} (class=${latestFailure.failureClass || "unknown"})`;
    }
  }
  return "";
}
