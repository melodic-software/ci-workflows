import fs from "node:fs";
import {
  findLatestTrustedStickyComment,
  isTrustedAutomationBotComment,
  listIssueComments,
  upsertIssueComment,
} from "#automation-core/code-hosting";
import { listStickyMarkers } from "#automation-core/presentation";

const NEEDS_HUMAN_LABEL = "needs-human";
const STALE_HOLD_MARKER = "<!-- automation-merge-stale-hold -->";
const SHA_HEX_RE = /^[0-9a-f]{7,40}$/iu;
const HUMAN_HOLD_REASON_RE = /\b(?:Human-hold label present|needs-human)\b/iu;

function readPayloadNeedsHumanState(payloadFile) {
  if (!payloadFile || !fs.existsSync(payloadFile)) return "unknown";
  try {
    const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    const nodes = payload?.pullRequest?.labels?.nodes;
    if (!Array.isArray(nodes)) return "unknown";
    const found = nodes.some(
      (node) =>
        String(node?.name ?? "")
          .trim()
          .toLowerCase() === NEEDS_HUMAN_LABEL,
    );
    return found ? "present" : "absent";
  } catch {
    return "unknown";
  }
}

function shaMatchesHead(token, normalizedHeadSha) {
  return (
    normalizedHeadSha.startsWith(token) || token.startsWith(normalizedHeadSha)
  );
}

function extractSupersededNeedsHumanSha(comments, normalizedHeadSha) {
  if (!Array.isArray(comments) || !SHA_HEX_RE.test(normalizedHeadSha)) {
    return null;
  }
  let latestSupersededSha = null;
  for (const comment of comments) {
    if (
      !isTrustedAutomationBotComment(comment) ||
      typeof comment.body !== "string"
    ) {
      continue;
    }
    const markers = listStickyMarkers(comment.body, "unblock-pull-request");
    for (const marker of markers) {
      if (
        String(marker.meta?.status ?? "")
          .trim()
          .toLowerCase() !== NEEDS_HUMAN_LABEL
      ) {
        continue;
      }
      const token = String(marker.meta?.sha ?? "")
        .trim()
        .toLowerCase();
      if (!SHA_HEX_RE.test(token)) continue;
      if (shaMatchesHead(token, normalizedHeadSha)) {
        return null;
      }
      latestSupersededSha = token;
    }
  }
  return latestSupersededSha;
}

function buildStaleHoldDiagnosticBody({ staleSha, headSha }) {
  const staleShort = staleSha.slice(0, 7);
  const headShort = headSha.slice(0, 7);
  const headTag = headSha.slice(0, 12);
  return [
    STALE_HOLD_MARKER,
    `<!-- automation-merge-stale-hold:v1 label=${NEEDS_HUMAN_LABEL} stale_sha=${staleSha} head_sha=${headTag} -->`,
    `### Merge Queue Dequeued: Stale \`${NEEDS_HUMAN_LABEL}\` Hold (\`${headShort}\`)`,
    "",
    `Removed from the merge queue because the \`${NEEDS_HUMAN_LABEL}\` owner hold label is still present. The latest \`PR Unblock\` \`${NEEDS_HUMAN_LABEL}\` escalation was recorded on superseded commit \`${staleShort}\` (current head is \`${headShort}\`).`,
    "",
    `\`${NEEDS_HUMAN_LABEL}\` is an owner-gated hold and is not auto-cleared by automation; remove \`${NEEDS_HUMAN_LABEL}\` once reviewed to re-enqueue.`,
  ].join("\n");
}

export async function maybePostStaleNeedsHumanDequeueDiagnostic({
  github,
  context,
  core,
  env,
}) {
  const repo = context?.repo;
  const prNumber = Number(env.PR_NUMBER);
  const normalizedHeadSha = String(env.HEAD_SHA ?? "")
    .trim()
    .toLowerCase();
  if (
    !repo?.owner ||
    !repo?.repo ||
    !Number.isInteger(prNumber) ||
    prNumber <= 0 ||
    !SHA_HEX_RE.test(normalizedHeadSha) ||
    typeof github?.rest?.issues?.listComments !== "function"
  ) {
    return;
  }

  const payloadNeedsHumanState = readPayloadNeedsHumanState(env.PAYLOAD_FILE);
  if (payloadNeedsHumanState === "absent") return;
  if (
    payloadNeedsHumanState === "unknown" &&
    !HUMAN_HOLD_REASON_RE.test(String(env.AUTO_MERGE_REASON ?? ""))
  ) {
    return;
  }

  try {
    const comments = await listIssueComments({
      github,
      repo,
      issueNumber: prNumber,
    });
    const staleSha = extractSupersededNeedsHumanSha(
      comments,
      normalizedHeadSha,
    );
    if (!staleSha) return;

    const existing = findLatestTrustedStickyComment({
      comments,
      markers: [STALE_HOLD_MARKER],
    });
    const body = buildStaleHoldDiagnosticBody({
      staleSha,
      headSha: normalizedHeadSha,
    });
    await upsertIssueComment({
      github,
      repo,
      issueNumber: prNumber,
      body,
      existingCommentId: existing?.id ?? null,
    });
    core.info?.(
      `Posted stale '${NEEDS_HUMAN_LABEL}' dequeue diagnostic on #${prNumber} (superseded ${staleSha.slice(0, 7)}, head ${normalizedHeadSha.slice(0, 7)}).`,
    );
  } catch (error) {
    core.warning?.(
      `Could not post stale '${NEEDS_HUMAN_LABEL}' dequeue diagnostic on #${prNumber}: ${error?.message || String(error)}`,
    );
  }
}
