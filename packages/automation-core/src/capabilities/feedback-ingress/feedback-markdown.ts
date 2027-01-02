import { renderIssueBody, sanitizeInlineText } from "#shared/presentation/index.ts";
import type { IssueTextNames } from "#shared/text-rules/index.ts";

import {
  FEEDBACK_MARKER_PREFIX,
  FEEDBACK_UNTRUSTED_DATA_BANNER,
  type SanitizedFeedbackRecord,
} from "./feedback-contract.ts";

function computeSafeTildeFence(text: string): string {
  let maxRun = 3;
  for (const match of text.matchAll(/~+/gu)) {
    if (match[0].length > maxRun) {
      maxRun = match[0].length;
    }
  }
  return "~".repeat(maxRun + 1);
}

function sanitizeMarkerValue(value: string): string {
  return sanitizeInlineText(value)
    .replaceAll("-->", "")
    .replaceAll(/[\s`<>]/gu, "")
    .slice(0, 80);
}

const EMAIL_LIKE_RE = /[^\s@`]+@[^\s@`]+\.[^\s@`]+/gu;

function sanitizeCodeToken(value: string): string {
  return sanitizeInlineText(value).replaceAll("`", "'");
}

function sanitizePublicActor(actor: string): string {
  return sanitizeCodeToken(actor).replaceAll(EMAIL_LIKE_RE, "[redacted-actor]");
}

/** How the text of the entry with this id begins. */
export function feedbackMarkerStart(id: string): string {
  return `${FEEDBACK_MARKER_PREFIX} id=${sanitizeMarkerValue(id) || "unknown"} `;
}

function feedbackMarker(record: SanitizedFeedbackRecord): string {
  return `${feedbackMarkerStart(record.id)}category=${record.category} auth=${record.authMethod} -->`;
}

export function renderFeedbackIssueBody(
  record: SanitizedFeedbackRecord,
  issueRules: IssueTextNames,
): string {
  const body = renderIssueBody(
    {
      summary: "This reviewer feedback has a decision.",
      motivation: "Without a decision, a reported problem or idea can get lost.",
      text: renderFeedbackContent(record),
    },
    issueRules,
  );
  return `${feedbackMarker(record)}\n\n${body}\n`;
}

export function renderUntrustedFeedbackMarkdown(record: SanitizedFeedbackRecord): string {
  return `${feedbackMarker(record)}\n${renderFeedbackContent(record)}\n`;
}

function renderFeedbackContent(record: SanitizedFeedbackRecord): string {
  const safeActor = sanitizePublicActor(record.actor);
  const safePath = sanitizeCodeToken(record.pagePath);
  const safeViewport = sanitizeCodeToken(record.viewport);
  const fence = computeSafeTildeFence(record.message);
  const lines = [
    "> [!CAUTION]",
    `> ${FEEDBACK_UNTRUSTED_DATA_BANNER}`,
    "",
    "### Reviewer Feedback",
    "",
    `- **Category:** \`${record.category}\``,
    `- **Submitted By:** \`${safeActor}\` (\`${record.authMethod}\`)`,
    `- **Page Path:** \`${safePath}\``,
  ];
  if (record.decision !== null) {
    lines.push(`- **Decision:** \`${record.decision}\``);
  }
  if (safeViewport !== "") {
    lines.push(`- **Viewport:** \`${safeViewport}\``);
  }
  if (record.redactionCount > 0) {
    lines.push(`- **Sanitizer Redactions:** \`${record.redactionCount}\``);
  }
  lines.push("", "#### Untrusted Feedback Payload", "", `${fence}text`, record.message, fence);

  if (record.pins.length > 0) {
    const pinLines = record.pins.map((pin, idx) => {
      const pctX = (pin.x * 100).toFixed(1);
      const pctY = (pin.y * 100).toFixed(1);
      return `${idx + 1}. (${pctX}%, ${pctY}%) - ${pin.note || "(no note)"}`;
    });
    const pinBody = pinLines.join("\n");
    const pinFence = computeSafeTildeFence(pinBody);
    lines.push("", "#### Untrusted Coordinate Pins", "", `${pinFence}text`, pinBody, pinFence);
  }

  if (record.attachments.length > 0) {
    lines.push("", "#### Attachments (Stored Out-of-Band)", "");
    for (const att of record.attachments) {
      const urlPart = att.url ? `, url: \`${sanitizeCodeToken(att.url)}\`` : "";
      lines.push(
        `- \`${sanitizeCodeToken(att.filename)}\` (\`${att.mimeType}\`, ${att.sizeBytes} bytes, store: \`${sanitizeCodeToken(att.storage)}\`, key: \`${sanitizeCodeToken(att.key)}\`, sha256: \`${att.sha256.slice(0, 12)}\`${urlPart})`,
      );
    }
  }
  return lines.join("\n");
}
