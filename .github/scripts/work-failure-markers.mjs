import { RUN_IMPLEMENT_LABEL } from "#automation-core/work-tracking";

const FAILURE_MARKER_PATTERN = /<!--\s*automation-work-failure\b([^>]*?)-->/giu;
const FAILURE_TOKEN_PATTERN = /\b([a-z][a-z0-9-]*)=([^\s]+)/giu;
export function normalizeFailureClass(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return cleaned || "other";
}

function parseMarker(text) {
  const attrs = {};
  for (const token of text.matchAll(FAILURE_TOKEN_PATTERN)) {
    attrs[token[1].toLowerCase()] = token[2];
  }
  const attemptRaw = Number.parseInt(attrs.attempt || "", 10);
  return {
    failureClass: attrs.class ? normalizeFailureClass(attrs.class) : "",
    attempt: Number.isSafeInteger(attemptRaw) && attemptRaw > 0 ? attemptRaw : 0,
    nextAfter: attrs["next-after"] || "",
  };
}

// Why: adding the build label starts a new series of attempts. An unknown time keeps a failure counted.
export function commentsSinceBuildLabel(comments, labelEvents) {
  const additions = (labelEvents ?? [])
    .filter((event) => event?.label?.name === RUN_IMPLEMENT_LABEL)
    .map((event) => Date.parse(event.createdAt ?? event.created_at))
    .filter((time) => Number.isFinite(time));
  const addedAt = Math.max(Number.NEGATIVE_INFINITY, ...additions);
  return (comments ?? []).filter(
    (comment) => !(Date.parse(comment?.createdAt ?? comment?.created_at) < addedAt),
  );
}

export function parseFailureMarkers(commentBodies) {
  const markers = [];
  for (const body of commentBodies || []) {
    for (const match of String(body || "").matchAll(FAILURE_MARKER_PATTERN)) {
      markers.push(parseMarker(match[1]));
    }
  }
  return markers;
}
