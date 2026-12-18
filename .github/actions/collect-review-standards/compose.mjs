export const DEFAULT_CRITERIA_FILE = "REVIEW.md";
export const DEFAULT_OUTPUT_NAME = "org-review.md";
export const DEFAULT_REPLACE_MARKER = "<!-- review-base: replace -->";
export const DEFAULT_APPEND_SEPARATOR =
  "\n<!-- The repository REVIEW.md follows: its criteria add to the organization criteria above. -->\n\n";

function normalizeCriteriaText(text) {
  if (typeof text !== "string") {
    return "";
  }
  const normalized = text.replace(/^\uFEFF/u, "").replace(/\r\n/gu, "\n");
  return normalized.trim().length === 0 ? "" : normalized;
}

function hasReplaceMarker(text, replaceMarker) {
  const marker = String(replaceMarker || "").trim();
  if (marker.length === 0) {
    return false;
  }
  const firstLine = text.split("\n", 1)[0] ?? "";
  return firstLine.trim() === marker;
}

export function composeReviewCriteria({
  orgText = null,
  repoText = null,
  isSelfRepo = false,
  replaceMarker = DEFAULT_REPLACE_MARKER,
  appendSeparator = DEFAULT_APPEND_SEPARATOR,
} = {}) {
  const orgNormalized = normalizeCriteriaText(orgText);
  const repoNormalized = normalizeCriteriaText(repoText);

  if (orgNormalized.length === 0) {
    if (repoNormalized.length === 0) {
      return { content: "", mode: "none" };
    }
    return { content: repoNormalized, mode: "repo-only" };
  }

  if (
    repoNormalized.length === 0 ||
    isSelfRepo ||
    repoNormalized === orgNormalized ||
    repoNormalized.trimEnd() === orgNormalized.trimEnd()
  ) {
    return { content: orgNormalized, mode: "org" };
  }

  if (hasReplaceMarker(repoNormalized, replaceMarker)) {
    return { content: repoNormalized, mode: "replace" };
  }

  return {
    content: `${orgNormalized.trimEnd()}\n${appendSeparator}${repoNormalized}`,
    mode: "extended",
  };
}
